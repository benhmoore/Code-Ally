# Plugin guide

A plugin adds slash commands, skills, hooks and MCP servers to Code Ally. It is a
folder that a marketplace lists. The format is the one Claude Code uses, so most
of its plugins can be installed as they are.

[examples/plugins](../examples/plugins) is a marketplace with one small plugin.

## Install and manage plugins

```
/marketplace add examples/plugins            # a folder
/marketplace add github:owner/repository     # or a repository on GitHub
/marketplace install release-notes
/marketplace update release-notes
/marketplace disable release-notes
/marketplace remove release-notes            # a plugin, or a marketplace
```

`/marketplace` alone opens a list that does the same. Every change counts at
once: the commands, skills, hooks and servers of a plugin appear when it is
installed or enabled and are gone when it is disabled or removed. Updating
replaces them. If a part of a plugin cannot be used, Ally says which and why, and
the rest works.

Installed plugins are kept in `~/.ally/plugins` and are shared by all profiles. A
plugin can run its own programs on your computer, so Ally asks before it installs
or updates one.

## Files

```
my-marketplace/
├── .claude-plugin/marketplace.json     # Lists the plugins
└── my-plugin/
    ├── .claude-plugin/plugin.json      # Name, version and description
    ├── commands/<name>.md              # Slash commands
    ├── skills/<name>/SKILL.md          # Skills
    ├── hooks/hooks.json                # Hooks
    └── .mcp.json                       # MCP servers
```

Only the two files in `.claude-plugin` are required.

`marketplace.json`; `source` is the folder of the plugin, seen from the
marketplace:

```json
{
  "name": "my-marketplace",
  "description": "What is in it",
  "owner": { "name": "Your name" },
  "plugins": [
    {
      "name": "my-plugin",
      "source": "./my-plugin",
      "description": "What it is for",
      "version": "1.0.0"
    }
  ]
}
```

`plugin.json`:

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "description": "What it is for"
}
```

`/marketplace update` installs a plugin again when its version has changed, so
raise the version with every release.

## Commands

`commands/release-notes.md` is the command `/release-notes`. Its text is sent to
the model as your message. The conversation shows the command you typed.

```markdown
---
description: Write release notes for a range of commits
allowed-tools: Bash(git log:*), Read
---

Write release notes for these commits: $ARGUMENTS
```

- `description` appears in completion and in `/help`.
- `$ARGUMENTS` is what was typed after the command.
- `allowed-tools` names what the command may use without asking, as a list or with
  commas between the names. `Bash(git log:*)` allows shell commands that start with
  `git log`, and not a chain of several commands. This lasts for the turn that the
  command starts. It does not keep Ally from using other tools, which ask as usual.
  Sensitive commands, protected files and anything outside the project always ask.

A command cannot take the name of a built-in command or of a command from another
plugin.

## MCP servers

`.mcp.json` names the servers, on their own or under `mcpServers`:

```json
{
  "mcpServers": {
    "tracker": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/server.mjs"],
      "env": { "TRACKER_TOKEN": "${TRACKER_TOKEN}" }
    }
  }
}
```

`${CLAUDE_PLUGIN_ROOT}` is the folder where the plugin is installed. Any other
`${NAME}` is an environment variable. A server with a `url` is reached over HTTP.
The tools of a plugin's server ask before each call. A server name that is
already in use is left out.

## Skills

A skill is a folder of instructions loaded on demand. Put each one at
`skills/<name>/SKILL.md` in the plugin.

```markdown
---
description: What this skill is for, and when to load it
---

The instructions the model follows once loaded.
```

`description` is required; the model reads it to decide whether to load the
skill. `name` is optional and defaults to the directory name, so a skill is
addressed as `<name>` regardless. Give `name` only to override the directory,
and keep it kebab-case.

## Hooks

A hook is an external command Ally runs at a fixed point in a session. It is
policy, not consent: a block is decided before any permission prompt and never
asks the user. The wire format matches Claude Code, so a hook script written
for either host runs unmodified under the other.

### Events

| Event | Fires | Payload fields | Effect of a block |
|---|---|---|---|
| `SessionStart` | after plugins, skills and MCP servers load, before the first turn | `source` | logged only |
| `UserPromptSubmit` | root agent, before the model sees the message | `prompt` | the reason is the answer, no model call |
| `PreToolUse` | every tool call except `structured-output`, before the form and permission steps | `tool_name`, `tool_input` | tool never runs, reason returned to the model |
| `PostToolUse` | after the tool returns | `tool_name`, `tool_input`, `tool_response` | cannot undo the call; the reason is appended to the result |
| `Stop` | root agent, at the end of a turn | `stop_hook_active` | logged only |
| `SessionEnd` | at exit, with a two second budget | `reason` | ignored |

Sub-agents fire no session-level events. Their tool calls go through the same
orchestrator, so `PreToolUse` and `PostToolUse` cover them.

`structured-output` is exempt from `PreToolUse` because it is the answer
channel a `--json-schema` run is required to call: a blanket block hook would
leave the turn retrying a call it can never complete.

### Config sources

Merged per event in this order, with nothing overriding anything. A block from
any source blocks.

1. The `hooks` key of the profile `config.json`.
2. `hooks/hooks.json` in each enabled plugin.
3. The `hooks` key of the file passed to `--settings <file>`.

A malformed group is dropped with a warning. A `--settings` file that is
missing or invalid fails the run, since the caller asked for that policy by
name.

### `hooks/hooks.json`

```json
{
  "PreToolUse": [
    {
      "matcher": "bash",
      "hooks": [
        {
          "type": "command",
          "command": "${CLAUDE_PLUGIN_ROOT}/hooks/block-remote-writes.sh",
          "timeout": 5
        }
      ]
    }
  ]
}
```

A plugin hooks file may nest its events under a top-level `hooks` key, which is
the shape Claude Code plugins use, or give the event map directly. Both load, so
one file serves either host.

`matcher` is a case-insensitive regex over the tool name, which is normalized
first, so `Bash` and `bash` both match `bash` and `Edit` matches `apply-patch`.
A missing matcher, or `*`, matches every call. `timeout` is in seconds and
defaults to 60; an overrunning hook is killed with its process group and
treated as a non-blocking failure. The verdict is the hook's own exit, so a
hook that leaves a child running is not charged its timeout. `${CLAUDE_PLUGIN_ROOT}` and `${ENV_VAR}` are
substituted in every command.

### Payload and exit codes

The payload is one JSON object on the hook's stdin: `session_id`, `cwd`,
`hook_event_name`, and the per-event fields above. The environment adds
`CLAUDE_PROJECT_DIR` and `ALLY_PROJECT_DIR`, plus `CLAUDE_PLUGIN_ROOT` for a
plugin hook.

| Exit code | Meaning |
|---|---|
| 0 | proceed; stdout is parsed as JSON when it is JSON |
| 2 | block; stderr is the reason |
| other | non-blocking failure, logged and ignored |

Hooks within one event run concurrently and any block wins. On exit 0 the
recognized stdout keys are:

```json
{
  "systemMessage": "shown to the user",
  "continue": false,
  "stopReason": "why the run stopped",
  "decision": "block",
  "reason": "why",
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "additionalContext": "added to the prompt or the tool result",
    "permissionDecision": "deny",
    "permissionDecisionReason": "why",
    "updatedInput": { "command": "git status" }
  }
}
```

`permissionDecision: "deny"`, `decision: "block"` and `continue: false` all
block. `updatedInput` replaces the tool arguments before execution. For
`SessionStart` and `UserPromptSubmit`, plain non-JSON stdout is taken as
`additionalContext`; `SessionStart` context is rendered into the system prompt
as one **Session context:** block.

A `SessionStart` hook runs before the terminal UI exists, so its
`systemMessage` is rendered with the startup header rather than as a
conversation event, dimmed and below the plugin and MCP counts. It shows only
on the header, so a session that already has messages does not repeat it. In a
headless run it goes to stderr, which keeps stdout carrying only wire events.

## Finding out what went wrong

- `/marketplace status` lists the installed plugins and the state of their servers.
- `ally --debug` prints what was left out at startup and why.
- A marketplace added from a folder is read from that folder, but an installed
  plugin is a copy. Raise the version and use `/marketplace update` to try a change.
