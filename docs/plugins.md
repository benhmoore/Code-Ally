# Plugin Development Guide

Create custom tools for Code Ally.

## Quick Start

### Create a Tool

**1. Create plugin directory:**
```bash
mkdir -p ~/.ally/profiles/default/plugins/my-plugin
cd ~/.ally/profiles/default/plugins/my-plugin
```

**2. Create manifest (`plugin.json`):**
```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "description": "My custom plugin",
  "runtime": "python3",
  "activationMode": "tagged",
  "tools": [{
    "name": "my-tool",
    "description": "Does something useful",
    "command": "python3",
    "args": ["tool.py"],
    "schema": {
      "type": "object",
      "properties": {
        "input": { "type": "string", "description": "Input value" }
      },
      "required": ["input"]
    }
  }]
}
```

**3. Create tool (`tool.py`):**
```python
#!/usr/bin/env python3
import json
import sys

def main():
    request = json.loads(sys.stdin.read())
    result = f"Processed: {request.get('input', '')}"
    print(json.dumps({'success': True, 'result': result}))

if __name__ == '__main__':
    main()
```

**4. Use it:**
```bash
ally
+my-plugin              # Activate plugin
"Use my-tool with input 'test'"
```

## Tools

### Communication Protocol

Tools receive JSON via stdin and write JSON to stdout.

**Request (stdin):**
```json
{"param1": "value1", "param2": 42}
```

**Success response (stdout):**
```json
{"success": true, "result": "your result"}
```

**Error response (stdout):**
```json
{"success": false, "error": "Error description", "error_type": "validation_error"}
```

Error types: `validation_error`, `user_error`, `system_error`, `permission_error`

### Tool Schema

Define parameters with JSON Schema:
```json
{
  "schema": {
    "type": "object",
    "properties": {
      "file_path": { "type": "string", "description": "Path to file" },
      "limit": { "type": "number", "description": "Max results" },
      "recursive": { "type": "boolean", "description": "Search recursively" },
      "patterns": {
        "type": "array",
        "items": { "type": "string" },
        "description": "Patterns to match"
      }
    },
    "required": ["file_path"]
  }
}
```

### Multiple Tools

One plugin can provide multiple tools:
```json
{
  "tools": [
    {"name": "search", "command": "python3", "args": ["tool.py", "search"]},
    {"name": "index", "command": "python3", "args": ["tool.py", "index"]}
  ]
}
```

```python
import sys
command = sys.argv[1] if len(sys.argv) > 1 else 'search'
if command == 'search':
    result = do_search(request)
elif command == 'index':
    result = do_index(request)
```

### Node.js Tools

```json
{
  "runtime": "node",
  "tools": [{
    "name": "my-tool",
    "command": "npx",
    "args": ["tsx", "tool.ts"]
  }]
}
```

```typescript
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

  const result = { success: true, result: `Processed: ${request.input}` };
  console.log(JSON.stringify(result));
}
main();
```

---

## Configuration

### Dependencies

**Python (`requirements.txt`):**
```json
{
  "runtime": "python3",
  "dependencies": {"file": "requirements.txt"}
}
```

**Node.js (`package.json`):**
```json
{
  "runtime": "node",
  "dependencies": {"file": "package.json"}
}
```

Dependencies install to `~/.ally/plugin-envs/[plugin-name]/` on first load.

### Plugin Configuration

Prompt users for config values:
```json
{
  "config": {
    "type": "object",
    "properties": {
      "api_key": {
        "type": "string",
        "description": "API key",
        "secret": true
      },
      "endpoint": {
        "type": "string",
        "default": "https://api.example.com"
      }
    },
    "required": ["api_key"]
  }
}
```

Access in tool via environment:
```python
api_key = os.environ.get('PLUGIN_CONFIG_API_KEY')
```

Use `/marketplace` to manage installed plugins.

### Activation Modes

**Always:** Tools always available
```json
{"activationMode": "always"}
```

**Tagged:** User activates with `+plugin-name`
```json
{"activationMode": "tagged"}
```

---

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

---

## Testing & Debugging

### Manual Testing

```bash
# Python
echo '{"input": "test"}' | python3 tool.py

# Node.js
echo '{"input": "test"}' | npx tsx tool.ts
```

### Debug Mode

```bash
ally --debug
```

### Plugin Commands

```bash
/marketplace list     # Browse plugin sources
/marketplace status   # Check installed plugins
```

### Common Issues

**Plugin not loading:**
- Validate JSON: `cat plugin.json | jq`
- Check required fields

**Tool not executing:**
- Test manually: `echo '{}' | python3 tool.py`
- Check runtime: `which python3`

**Dependencies failing:**
- Force reinstall: `rm -rf ~/.ally/plugin-envs/my-plugin/`
- Restart ally

---

## Best Practices

### Tools

- Use clear, descriptive names (kebab-case: `my-tool`, `data-processor`)
- Write concise descriptions (LLM sees them)
- Validate parameters thoroughly
- Return structured results
- Keep outputs under 10KB

### Security

- Validate all parameters
- Sanitize file paths
- Use `"requiresConfirmation": true` for destructive operations
- Mark sensitive config fields as `"secret": true`

### Naming Convention

All tool names must be kebab-case:
- Valid: `my-tool`, `data-processor`, `api-client`
- Invalid: `my_tool`, `myTool`, `My-Tool`

---

## Examples

See `examples/plugins/` for complete working examples:

- **example-py/** - Python string reverser
- **example-node/** - Node.js string reverser
- **math-expert-plugin/** - A collection of math tools

### Complete Plugin Example

**plugin.json:**
```json
{
  "name": "database-tools",
  "version": "1.0.0",
  "description": "Database tools",
  "runtime": "python3",
  "activationMode": "tagged",
  "dependencies": {"file": "requirements.txt"},

  "tools": [{
    "name": "query-db",
    "description": "Execute SQL query",
    "command": "python3",
    "args": ["query.py"],
    "schema": {
      "type": "object",
      "properties": {
        "query": {"type": "string", "description": "SQL query"}
      },
      "required": ["query"]
    }
  }]
}
```
