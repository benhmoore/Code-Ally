# Headless Protocol

Run Code Ally unattended and read its output as JSON.

## Flags

| Flag | Values | Default | Meaning |
|---|---|---|---|
| `--once <message>` | text | - | Run one turn and exit. Optional with stream-json input. |
| `--output-format` | `text`, `json`, `stream-json` | `text` | What stdout carries. |
| `--input-format` | `text`, `stream-json` | `text` | Where turns come from. |
| `--session-id <id>` | safe file name | - | Create this run's session under a caller-chosen id. |
| `--resume <id>` | session id | - | Go on with a session. |
| `--no-session` | - | - | Save nothing. |
| `--json-schema <schema>` | inline JSON or `@path` | - | Schema the final answer must satisfy. Needs a json output format and a headless run. |

`--session-id` is `--session <name>` with a caller-chosen name: same code path,
plus a check that the id is a single safe file name of letters, digits, dot,
dash and underscore. It is the id reported as `session_id` on every event.

`text` writes the final response to stdout, then `[Session: <name>]` when the run
used a session.

A run needs a model. If none is saved, set one with `ally --init` in a
terminal or pass `--model`.

## Wire events

In `json` and `stream-json` modes stdout carries nothing but wire events, one
JSON object per line. Diagnostics go to stderr and the logger. `json` writes
the terminal `result` object only; `stream-json` writes every event below.

```jsonc
{"type":"system","subtype":"init","session_id":"run-1","model":"qwen3","tools":["bash"],"cwd":"/work"}
{"type":"assistant","session_id":"run-1","message":{"role":"assistant","content":[{"type":"text","text":"..."}]}}
{"type":"tool_use","session_id":"run-1","id":"call-1","name":"bash","input":{"command":"ls"}}
{"type":"tool_result","session_id":"run-1","tool_use_id":"call-1","is_error":false,"content":"src"}
{"type":"control_response","session_id":"run-1","response":{"subtype":"success","request_id":"req-1"}}
{"type":"result","subtype":"success","session_id":"run-1","result":"...","outcome":{"kind":"completed","summary":"..."},"duration_ms":1200,"num_turns":1,"is_error":false}
```

Every turn ends with exactly one `result`.

- `tools` on the init event lists what this run can call, so a tool withheld
  by `--disallowed-tools` is absent from it.
- A `tool_result` can include Bash's `return_code` and a `warning` when an
  earlier step failed before a successful exit. A successful
  write or patch can also carry a `file_check` with the first new error or
  the reason checking was skipped. The edit itself still succeeded. Absence
  of a finding does not establish that a check ran.
- `subtype` is `success` for a completed outcome, `error_during_execution` for
  a turn stopped by an interrupt, and `error` otherwise.
- `outcome` says how the run ended, as in [Exit codes](#exit-codes).
- A completed `outcome` retains the submitted `summary`, optional `evidence`,
  and optional `remainingRisks`. These describe the agent's claim, not an
  independent certification that the work is correct.
- `structured_output` carries the payload the turn that emitted this result
  recorded, and is absent from a turn that recorded none.
- `is_error` is true whenever `subtype` is not `success`.

## Structured output

`--json-schema <schema>` takes an object schema, inline or as `@path`. It
requires `--output-format json` or `stream-json` and a headless run, so
`--once` or `--input-format stream-json`; the sink that receives the payload
belongs to the headless session. A schema that is malformed, unreadable, not
an object schema, or given to an interactive run is a startup error.

The schema becomes the parameters of a `structured-output` tool registered for
that run only. The root agent must call it before its turn can end, so the
final answer is a validated tool call rather than prose to parse. The payload
appears as `structured_output` on the `result` event.

Validation is exact: `enum`, nested objects with `required`, array `items`,
`integer` against `number`, and `additionalProperties: false`. A rejected call
returns a `validation_error` naming the JSON path, and the model retries.

```bash
ally --once "review the open findings" --output-format json --json-schema @verdict.json
```

## Stdin protocol

With `--input-format stream-json` the process reads line-delimited JSON from
stdin. `--once` is then optional; when given it is the first turn.

Send a user message:

```json
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"list the files"}]}}
```

A plain string `content` is also accepted. A message that arrives while a turn
is running is delivered as an interjection into that turn; one that arrives
while the session is idle starts a new turn.

Once the agent has finished, the session saves and publishes that turn's result.
Messages received during this finalization are queued as subsequent turns, in
arrival order. Closing stdin drains this queue before the process exits. An
interrupt received during finalization is acknowledged but does not change the
finished turn's outcome.

Interrupt the running turn:

```json
{"type":"control_request","request_id":"req-1","request":{"subtype":"interrupt"}}
```

The session answers with a `control_response` carrying the same `request_id`.
The interrupted turn still emits its own `result`, with subtype
`error_during_execution`.

A message sent right after an interrupt lands one of two ways, decided by
whether the turn has finished unwinding: as an interjection continuing that
turn, giving one `result` that carries both the `error_during_execution`
subtype and the final answer, or as a fresh turn, giving a bare
`error_during_execution` result followed by a `success` one. Both are correct.
Read the answer off `structured_output` or `result`, never off the subtype
alone.

A line that is not valid JSON, or not one of these two shapes, is reported on
stderr and the session keeps reading. The process exits when stdin closes and
the current turn has ended.

## Exit codes

From the run outcome, the same mapping every automatic run uses.

| Outcome | Code |
|---|---|
| `completed` | 0 |
| `failed` | 1 |
| `blocked` | 2 |
| `cancelled` | 130 |

With stream-json input the exit code comes from the last turn.

A command line that cannot be used, such as an unknown option, a
session that does not exist, or a missing model, prints one line to stderr and
exits with 2 before anything is sent. `ally` without a terminal and without
`--once` or stream-json input does the same.

## Example

```bash
ally --once "summarize src/cli.ts" --output-format stream-json --session-id review-1
```

```bash
printf '%s\n' '{"type":"user","message":{"role":"user","content":"hello"}}' | ally --input-format stream-json --output-format stream-json
```
