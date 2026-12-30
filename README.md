# Code Ally <sup style="color: #ffc800;">( ^)></sup>

<p align="center">
  <img src="docs/hero.png" alt="Code Ally terminal interface" width="700">
</p>

Terminal-based AI coding assistant that runs in your CLI. Built with TypeScript, React, and Ink. Heavily inspired by [Claude Code](https://github.com/anthropics/claude-code).

Code Ally gives you an AI that lives where you work—your terminal. It reads your code, runs your commands, and remembers your conversation across sessions. When the built-in tools aren't enough, connect an MCP server or add a skill. Delegate independent tasks in parallel.

## Feature Spotlight

- **Parallel tasks** — Delegate implementation or read-only investigation
- **Agent skills** — Reusable workflows that load on-demand (open standard)
- **Todo list** — Ally can keep a todo list as it works to stay on track
- **Change tracking** — Full undo support for file modifications
- **Session persistence** — Resume conversations across restarts
- **Hooks** — Run your own commands at session and tool boundaries to enforce policy
- **Headless mode** — Drive Ally over a JSON protocol and read typed results back

## Model validation

Code Ally targets small and mid-sized models with native tool calling and at least
32k context. The recorded Qwen3.8 27B campaign covers coding, tool recovery,
steering, asynchronous delegation, and durable checkpoint continuation. These
bounded fixtures measure harness behavior; they do not rank general model quality.

See [model evaluation](docs/model-evaluation.md) for reproducible commands,
comparison controls, recorded findings, and limitations. Local evaluations can
use a remote Ollama host so inference stays off the laptop.

## Installation

```bash
npm install
npm run build
npm link  # Makes 'ally' command available globally
```

Requires Node.js 22 or newer.

## Usage

```bash
ally                        # Start interactive session
ally --model llama3.2       # Use specific model
ally --once "explain this"  # Single message mode
ally --resume               # Resume previous session
ally --init                 # Initial setup
```

### Reading a conversation

Ally uses the terminal's alternate screen. Exiting restores your shell and its scrollback.
Resize the window at any point, including while editing a draft or reviewing an approval.

| Key | Action |
| --- | --- |
| `pgup/pgdn` | Browse the conversation. An open dialog or completion menu uses these keys for its own contents. |
| `ctrl+o` | Show or hide tool output, grouped reads, loaded tools and file diffs. |
| `ctrl+f` | Find messages and tool results in the loaded conversation. |
| `enter` | While finding, go to the next match, newest first. |
| `shift+enter` | While finding, go back to the previous match. |
| `esc` | Return to the latest output with your draft intact. Sending a message also returns; typing does not. |

| Mouse | Action |
| --- | --- |
| Click | Open a tool group, then click a row to preview its output. Click again to close it. Use `ctrl+o` for full details. |
| Wheel | Browse the conversation, also while a dialog is open. The prompt stays in place. |
| Drag | Select conversation text and copy it when you let go. Hold the pointer at the top edge or below the conversation to keep scrolling. |
| Double-click / triple-click | Select and copy a word or path, or a whole line even if it wraps. |

### Writing a prompt

| Key | Action |
| --- | --- |
| `enter` | Send the message. While Ally works, it steers the current turn. On an empty prompt, send the messages an interrupt paused. |
| `ctrl+enter` | Move running commands to the background and send the message. |
| `alt+enter` | Queue the message as a follow-up for when the turn ends. |
| `alt+↑` | Take back the last queued message to edit or discard it. |
| `↑↓` | Browse earlier prompts. From an empty prompt, Up selects queued messages first. Down opens the list of agents. |
| `tab` | Complete a command, path or argument. |
| `shift+tab` | Change the permission mode. |
| `ctrl+b` | Move running commands to the background. |
| `esc` | Stop the current turn. Queued messages stay and wait for you. In the conversation of an agent, go back to main and let it work. |
| `esc esc` | Go back to an earlier message while Ally is idle, like `/rewind`. |
| `ctrl+c` | Cancel the selected queued message or clear the draft, then stop the current turn or the agent in view, then exit on a second press. In a menu it goes back one step. |

`shift+enter` adds a line in a terminal that supports the kitty keyboard protocol, such as iTerm2,
Ghostty, kitty or WezTerm. `ctrl+j`, or `\` before `enter`, adds one in any terminal.

From an empty prompt, press `↑` to preview the newest queued message. Move with `↑↓`, press
`ctrl+c` to cancel just that message, `enter` to take it back for editing, or `esc` to leave it queued.

`esc` pauses the messages you queued. They stay above the prompt until you press `enter` on an empty
prompt, or until your next message is answered. `alt+↑` takes the last one back. Taking a message
back removes it from the queue. Use `alt+enter` to put the edited draft at the end, keeping a paused
queue paused. Only prompts that start their turn or steer active work enter prompt history.
Send or remove paused messages before using `/resume`, `/clear` or `/rewind`.

While suggestions are open, `enter` sends what you typed if it is already a valid path or a shell
command, and accepts the suggestion you moved to with the arrows. The hint below the list says which.

Drop an image to attach it as `[Image #1]`. Delete the marker to remove the image. PNG, JPEG, GIF,
WebP and SVG work. An image is read when you drop it, so a macOS screenshot thumbnail can be dropped
before it is saved. A message with images or `@` paths sent while Ally is working is queued as a follow-up.

iTerm2 (3.7.10 or later), kitty and Ghostty show previews of attached images above
the prompt and in your message, and of images Ally reads or tools return below the
tool row. An image appears once per turn. Each row shows up to four previews and
each turn up to twelve from tools; the rest are counted. Other terminals, and tmux,
show the same text as before. The prompt preview needs at least 20 terminal rows.
Use `/config set show_image_previews=false` to turn previews off.

Successful edits show the filename and line counts when a preview is available.
Open tool details to inspect the diff. Large changes may exceed the preview limit.
Ally groups routine lookups, shows retries and confirmations in the status area,
and keeps failures and approval requests visible. Internal tool receipts and image
observations stay out of chat.

The live view holds up to 500 messages (4 MiB) and 500 completed calls. These limits apply to browsing and search.

Copied text leaves out code block frames and indentation added for display, and joins lines
that only the terminal width broke. Over SSH, or without a clipboard program (`wl-copy`, `xclip`
or `xsel` on Linux), Ally asks the terminal to copy using OSC 52, which some terminals only
allow after you enable it.

Outside the conversation, such as in the prompt, dialogs and running tools, use your terminal's own
selection by holding a modifier while dragging: Option in iTerm2, Fn in Terminal, Shift in most
others. In VS Code on macOS, enable `terminal.integrated.macOptionClickForcesSelection` first.
`/config set mouse_support=off` leaves the mouse to the terminal, but the wheel may then scroll
its history over the prompt; use `pgup` and `pgdn` instead. `mouse_support=dialogs` reports the
mouse only in dialogs and focused fleet lists.

### Editing text

| Key | Action |
| --- | --- |
| `home/end` | Go to the start or end of the line. |
| `alt+←/alt+→` | Go back or forward one word. |
| `delete` | Delete the character after the cursor. |
| `ctrl+w` | Cut the word before the cursor. |
| `alt+d` | Cut the word after the cursor. |
| `ctrl+u/ctrl+k` | Cut to the start or end of the line. |
| `ctrl+y` | Put back what was cut last. |
| `ctrl+z/alt+z` | Undo or redo, also after the text was cleared. |

`ctrl+a` and `ctrl+e` work like `home` and `end`. Text fields in dialogs and forms take the same keys. `ctrl+u` and `ctrl+w`
also clear or shorten the filter of a list and the text to find.

### Lists and dialogs

| Key | Action |
| --- | --- |
| `↑↓` | Move in a list, or scroll text that has none. |
| `pgup/pgdn` | Page through a list, or through text longer than the window. |
| `home/end` | Go to the first or last entry, or to the top or bottom of text. |
| `enter` | Do what the hint says for the selected entry. |
| `tab/shift+tab` | Go to the next or previous field, or the next waiting request. |
| `esc` | Go back one step. From the first step it closes a menu, and denies or cancels what an agent asks. |

### Color and motion

Ally asks the terminal for its background color and follows it. If it cannot tell, it draws no filled
areas. Choose with `/config set theme=light` or `theme=dark`. `NO_COLOR=1` turns colors off, and
`FORCE_COLOR` turns them on where Ally would not use them. Nothing on screen is shown by color alone.

Set `ALLY_REDUCED_MOTION=1` to keep activity indicators still. Status changes, elapsed time,
retry countdowns and completed work remain visible. Screen reader mode uses reduced motion automatically.

## Commands

Type `/` to browse commands for the active conversation. Use the arrow keys to
select a suggestion. Tab completes it without running it. Enter runs a complete
command or fills in a command that needs more input. A command that deletes
something asks first, with Cancel chosen. A command that does not exist is not
sent to the model: Ally says so and names the closest one. A path such as
`/tmp/x.log` is an ordinary message.

Open a manager with the bare command, or enter a subcommand directly. In a
manager, Esc goes back one level. Text longer than the window says which rows are
in view and which keys scroll it, and the mouse wheel scrolls what is under it.
Type to filter a long list: in `/config` that finds single settings, and in
`/help` single keys.

`/help <command>` shows every form of a command. The most used ones are:

### Conversation

| Command | Description |
|---------|-------------|
| `/resume [session]` | Continue a saved session |
| `/rename <title>` | Rename this session |
| `/rewind` | Go back to an earlier message |
| `/undo` | Undo file changes |
| `/compact [instructions]` | Summarize the conversation to free context |
| `/clear` | Clear the conversation |
| `/exit` | Exit Ally |

### Models and settings

| Command | Description |
|---------|-------------|
| `/config` | See and change settings |
| `/config setup` | Set up a model server, key and model |
| `/config set <setting=value>` | Change a setting |
| `/connections [add]` | Manage model servers and their backups |
| `/model [primary\|background\|vision] [model]` | Choose the primary, background or vision model. Takes `--connection <name>`, `--effort <level>` and `--reset` |
| `/model effort [level\|default]` | Set the reasoning effort of the primary model |
| `/instructions` | Read and edit your own instructions, which apply to every project |
| `/usage` | Compare estimated costs, tokens and activity across projects |
| `/debug` | Look into what Ally did: recent tool calls, errors, and files to attach to a report |

### Project

| Command | Description |
|---------|-------------|
| `/project` | Read and edit the instructions of this project (`init`, `view`, `edit`, `remove`) |
| `/dirs` | List the directories outside the project that Ally may work in |
| `/dirs add <path>`, `/dirs remove <path>` | Change that list |
| `/open [path]` | Open a file or web address in its default app |
| `/memory` | See and manage what Ally remembers about this project |

### Work

| Command | Description |
|---------|-------------|
| `/todo` | See and change the todo list |
| `/todo add <task>`, `/todo complete <number>` | Add a todo, or complete one by its number in the list |
| `/processes` | See and stop background commands |

### Extensions

| Command | Description |
|---------|-------------|
| `/skill` | See the skills Ally can use |
| `/mcp` | See and manage MCP servers and their tools |
| `/mcp add [server]` | Add a server from a URL, the command that starts it, a preset or JSON |
| `/mcp tools [name]` | List the tools of one server or of all |

## Input Modes

Special characters at the start of input:

| Prefix | Action |
|--------|--------|
| `!command` | Run a shell command yourself, also while Ally works. Its output is shown and Ally can read it. |

`@path` anywhere in a message attaches a file, a directory listing or an image. Quote a path with
spaces: `@"my notes.md"`.

## Tools

The agent has access to these built-in tools:

**File Operations**
- `read` — Read file contents (supports offset/limit for large files)
- `write` — Create new files
- `apply-patch` — Edit one or more existing files; several files change together or not at all
- `stage-changes` — Stage only this session's edits in git, leaving other changes in the same files alone

Group related edits in one `apply-patch` call with `files`. Ally checks the resulting files together.
If a hunk fails, use the returned `retry_id` with `corrections` containing the one-based `file_index`,
`hunk_index` and replacement `patch` for each correction. After an unread-lines rejection, inspect
the requested lines and send `retry_id` alone. A retry checks the whole edit again, including permissions.

For ambiguous edits, Ally needs evidence that the same agent saw the target lines. Prefer `read` or
`grep` in content mode. Small foreground `cat`, `head`, `tail` and `sed -n 'N,Mp'` results also count
when the complete output matches the current workspace file. Pipelines, transformations and truncated
results don't establish that evidence. Inspection never grants permission to write.

**Search & Discovery**
- `glob` — Find files by pattern (`*.ts`, `**/*.test.js`)
- `grep` — Search file contents with regex
- `ls` — List directory contents
- `tree` — Display directory structure

**Execution**
- `bash` — Run shell commands (with timeout, background support)
- `bash-output` — Read output from background processes
- `kill-shell` — Terminate background processes
- `terminal` — Run full-screen and interactive programs, type into them and read their screen

Press Ctrl+B to background running foreground commands. Ctrl+Enter backgrounds
the running commands and submits your prompt immediately. The same processes
continue with their buffered output and completion notifications. Commands can
also start in the background or move there when their foreground timeout expires.
Ctrl+Enter requires a terminal that distinguishes it from Enter using CSI-u/Kitty
or modifyOtherKeys; otherwise use Ctrl+B followed by Enter.

**Planning**
- `todo-write` — Manage task list

- `enter-plan-mode`, `write-plan` and `exit-plan-mode` let Ally inspect the project and submit a plan for approval. Plan mode ends only when you approve: feedback goes back to Ally for a revision, and Esc rejects the plan and returns you to the prompt.

**Memory**
- `memory` — Keep what you told Ally for later sessions, and forget or recall it. See [Project memory](#project-memory).

**Web access**
- `web-search` uses configured Brave or Serper search. Ally and its task delegates can search directly.
- `web-fetch` retrieves a URL without a search provider. In Auto mode, routine searches and public HTTPS fetches run without a prompt. Long inputs, suspected credentials, plain HTTP and unusual destinations still need review. Keep private information out of queries and URLs. Credential detection is heuristic.

**Integrations**
- `mcp-setup` connects an MCP server and saves it for every project. See [MCP Servers](#mcp-servers).

## Delegation

Ally handles straightforward requests directly. Delegate when independent work
can run in parallel or a large investigation benefits from a separate context.
Research and planning default to `medium` (three minutes, up to 6,000 tokens
per response). Implementation defaults to `uncapped`. Explicit depth choices
override these defaults within the configured output limit.

Use `agent(task_prompt="Trace the request path", read_only=true)` for investigation, web research or planning. Read-only tasks can inspect files, use web tools and exchange internal messages. Plan mode further limits new tasks to local inspection. Omit `read_only` for implementation. Delegates cannot spawn more tasks. The separate `sessions` tool searches past conversations with restricted read access.

Tasks use the current model unless you ask for another, for example "delegate
this to claude-opus-5-6" or "delegate this to qwen". Ally finds the exact ID with
`list-models`, which covers every enabled saved connection. The ID is checked
before the task starts. The primary connection is preferred, then the only other
one listing the model; if several do, Ally must name one. If the primary cannot
be reached, the task is not sent elsewhere unless `connection` is set. An
unknown name never runs a similar model: it returns the closest IDs and their
connections. The task keeps its
model when you switch with `/model`, and does not fail over to backups.

While agents run, a line below the prompt counts them. Press `↓` on an empty prompt to
open their list, also after they have ended: `enter` opens the conversation of an agent and
`x` stops it. In that conversation, what you write goes to the agent, `esc` goes back to main
and lets it work, and `ctrl+c` stops it. When you leave Ally with agents or background
commands running, it says what will stop.

Delegated agents always run in the background. Ally receives task IDs immediately
and can continue working while they run. Use `send-message` to communicate with
`main`, `parent`, a task ID, or a persistent agent ID. Messages are delivered
through the recipient's queue; sending does not wait for a reply. Explicit `wait`
remains available when results are needed before continuing.

Use `write_paths` to limit which files and folders an agent may edit, which helps
when several agents change files at once. Edits elsewhere are refused, and two
running agents cannot share a path. Shell commands are not checked against it,
and all agents work in the same folder. When an agent finishes, Ally receives its
answer with the recorded edits, check commands, time and context size.

## Skills

Skills are reusable workflows that Ally loads on-demand. They follow an [open standard](https://agentskills.io) compatible with GitHub Copilot, Cursor, and other AI tools.

**Skill locations** (in priority order):
```
.github/skills/      # Project (standard)
.claude/skills/      # Project (Claude Code)
.ally/skills/        # Project (Ally-native)
~/.ally/skills/      # User (global)
```

**SKILL.md format:**
```markdown
---
name: code-review
description: Systematic code review workflow. Use when reviewing code or PRs.
---

# Code Review Skill

Follow this process when reviewing code...
```

**Commands:**
```
/skill list          # List available skills
/skill show <name>   # View skill details
/skill reload        # Reload from disk
```

Skills are automatically discovered and loaded when relevant. See [examples/skills/code-review](examples/skills/code-review) for a complete example.

## Directories

Ally works in the folder you start it in. To let it work in others too:
```
/dirs add ../shared-lib   # Allow access to sibling directory
/dirs                     # Show the added directories
/dirs remove ../shared-lib
```

## Local session messaging

Open interactive Ally sessions under the same OS account can discover and contact one another across projects by default. No setup is required. Use `/peers` to see live sessions, `/peers alias API` to choose a name, or `/msg API Is the schema ready?` to send directly. Use the peer ID if names collide. `/peers close` hides the list; `/peers off` disconnects. `/peers project off` disables sharing for this workspace; `/peers project on` enables it again.

Both transcripts show the exchange. Queued means local admission, accepted means the other process received it in memory (not that its model read it), and unconfirmed means the acknowledgement was lost or timed out. Check before resending. There is no offline mailbox or automatic replay after restart.

Incoming messages are collaboration context, never user approval. They enter at the next model step without interrupting tools. **Idle open sessions wake automatically and may incur model charges.** Use `/peers wake off` to defer messages until the next turn, or `/peers wake on` to resume. Closed sessions never reopen. Project names and aliases are visible to other sessions. Local sockets isolate OS accounts, not other programs running as you. Do not send secrets.

## Sessions

Sessions auto-save under `~/.ally/projects/` and include:
- The full visible transcript in integrity-checked, content-addressed segments
- The compact model window and its durable semantic checkpoint
- Todo list
- Project context

```bash
ally --resume            # Resume last session
/resume                  # Interactive session picker
```

## Configuration

Run `ally --init` for interactive setup. Your settings live in
`~/.ally/config.json`, which holds only what differs from the defaults, and your
instructions for every project in `~/.ally/instructions.md`. Without a saved model
Ally starts with setup. A settings file with an invalid value stops the launch with
the reason and is never written over. Set `ALLY_DATA_DIR` to keep everything in another
folder.

Inside Ally, use `/config setup` to choose a provider, enter its endpoint and
optional API key, select a model and context window, configure permissions, then
review before saving. Auto uses the primary model and its existing connection.
Setup reads the models from the server, so the server has to be running. Name a
model yourself with `/model <name>` when it is not. Escape or Ctrl+C goes back a
step with what you entered still there, and closes setup from the first step.
Rerunning setup preserves unrelated settings and integrations. `/config` shows
common settings; `/config show all` shows the full catalogue, and
`/config show <key>` explains an individual setting. `/config set ` completes setting
names, then offers valid choices, provider endpoints, and available models.
Use `/config reset <key>` to reset one setting, or `null` to clear optional sampling overrides or make a secondary model inherit
the primary model. Secrets are hidden in configuration output and completion.

### Multiple model connections

Open `/connections` to test, browse, edit, disable or remove an endpoint.
Your existing provider appears as `default`. Choose **Add a connection…** or run
`/connections add`, choose the provider, and enter a unique name, base URL and
optional key. Ally tests the endpoint and asks before it adds one that does not
answer. Open a connection to change one part of it. A saved key is deleted when
its provider or address changes. Switch any models using a connection before
disabling or removing it. Launch without temporary endpoint or provider overrides when editing them.

`/model` lists models across enabled connections as each server responds.
With one connection, choosing a model uses it. With several, choose where it
runs, on its own or with backups in order. Ally skips that step when a model is
on one connection that cannot have backups, such as Anthropic.
**Enter a model name…** takes an exact
model ID that no server lists, and Ally asks once before using it. Use
`/model background` for background work such as titles, or choose **Follow the
primary model and its backups** to restore inheritance.

```text
/model unique-model
/model shared-model --connection workstation
/model background small-model --connection laptop
```

### Reasoning effort

Models that support reasoning effort ask for it as part of choosing the
model. After you pick the model and its connection, a **Reasoning effort**
page lists **Model default** (send no effort) followed by the levels that
model offers, with the current one marked. The menu also has a **Reasoning
effort** row that changes only the effort of the model already in use.
Models without an effort setting skip the page.

Levels are `low`, `medium`, `high`, `xhigh` and `max`. Each model offers the
levels its provider reports (Anthropic reports them per model). Ollama offers
`low`, `medium` and `high` for models that report the `thinking` capability and
take graded levels. OpenAI-compatible servers and OpenAI reasoning
models offer `low`, `medium` and `high`. A transport sends the nearest level it
supports: Ollama and OpenAI-compatible servers treat `xhigh` and `max` as
`high`, and OpenAI treats `max` as `xhigh`.

Ally remembers the choice for each connection and model, so switching models
restores each one's effort. A model without a saved choice uses the global
`reasoning_effort` setting. This applies to the primary, background and vision
models and to backups.

```text
/model shared-model --connection workstation --effort high
/model effort medium
/model effort default
```

### Image analysis

By default the primary model receives images. If it rejects an attachment,
Ally displays a notice and continues with text. Use `/model vision` or
**Vision model** in `/connections` to pin a separate model for images.
Use `/model vision --reset` to return to the primary model.

```text
/model vision observer --connection workstation
```

The selected connection receives each new image separately, including tool
renders, and up to 2,000 characters of the current user request. Choose a
destination you trust with that data. The inspection request contains no
conversation history or tools and uses no backup connections. The primary
model receives the observations. Original images stay in session history.
Selecting a model does not resend earlier images. Request a new render to
inspect a previous scene. Some servers report no vision capabilities, so
verify that the installed model variant accepts images.

### Connection failover

Direct selection pins the model. If several connections report the same ID,
specify the connection explicitly. An endpoint can use a different ID for an
equivalent backup model. Check the context window, tool and image support,
privacy and cost before approving. Any approved backup can receive the full
request, including conversation history and tool results.

On an initial connection failure or a transient HTTP 429, 502, 503 or 504,
Ally tries approved backups in order and reports the switch. It deprioritizes
failed connections for 30 seconds. Cancellation, authentication failures,
ambiguous socket resets and interrupted streams never trigger a switch.
Anthropic and OpenAI stay pinned because their replay state belongs
to the original connection. Changing a destination clears its fallback approvals.

### Model Settings

| Option | Default | Description |
|--------|---------|-------------|
| `model` | (auto) | Primary model |
| `provider` | `ollama` | `ollama`, `rapid-mlx`, `openai-responses`, `openai-compat`, or `anthropic` |
| `endpoint` | `http://localhost:11434` | Provider base URL |
| `api_key` | (none) | Bearer token for authenticated endpoints; OpenAI at api.openai.com uses `OPENAI_API_KEY` and Anthropic uses `ANTHROPIC_API_KEY` when empty |
| `context_size` | `32768` | Context window in tokens. Presets range from 32K to 512K (524288) where supported |
| `temperature` | (model default) | Optional generation temperature override |
| `max_tokens` | `16384` | Max tokens per response |
| `reasoning_effort` | `low` | Default reasoning level (low/medium/high/xhigh/max) for models without a saved choice |
| `service_model` | (model) | Model for background services |

### Execution

| Option | Default | Description |
|--------|---------|-------------|
| `bash_timeout` | `120` | Foreground wait in seconds (maximum 1200 per call) |
| `permission_mode` | `auto` | Selective review by the primary model |
| `reviewer_shadow` | `false` | Record reviewer recommendations while retaining manual approval |
| `reviewer_effort` | `inherit` | Reasoning effort for automatic reviews on supported models. Set independently of the main task with `/config set reviewer_effort=low`, or use `inherit` to follow the model setting. |
| `parallel_tools` | `true` | Enable parallel tool execution |
| `stream_responses` | `true` | Stream model responses independently of tool parallelism |

### UI

| Option | Default | Description |
|--------|---------|-------------|
| `theme` | `auto` | Colors for a `dark` or `light` terminal; `auto` asks the terminal |
| `show_thinking_in_chat` | `false` | Show full model reasoning text instead of only a thought indicator |

### Tool Behavior

| Option | Default | Description |
|--------|---------|-------------|
| `diff_display_enabled` | `true` | Show file change previews |
| `diff_display_context_lines` | `3` | Context lines in diffs |

### CLI Overrides

```bash
ally --model llama3.2
ally --temperature 0.7
ally --endpoint http://remote:11434
ally --provider rapid-mlx --model rapid-mlx/your-model
ally --permission-mode auto
ally --permission-mode allow-all # Allow ordinary non-shell work automatically
ally --reasoning-effort high
```

Select **OpenAI-compatible server** (`openai-compat`) for third-party servers
that use `/v1/chat/completions` and, when available, `/v1/models`. If the server
doesn't list its models, enter a model name manually. API keys are encrypted
in `config.json` and redacted from config and debug output.

Rapid-MLX is a built-in provider using this protocol. Select **Rapid-MLX** in
setup, or configure it inside Ally:

```text
/config set provider=rapid-mlx
/config set endpoint=http://127.0.0.1:8000
/model
```

Choose the model name reported by Rapid-MLX, which can differ from its Ollama
alias. The Rapid-MLX default uses `127.0.0.1` explicitly to avoid reaching a
different service listening on IPv6 `localhost`.

Provider, endpoint, credentials, and sampling changes update existing clients
without restarting. Switching providers adopts the new default endpoint when
the old endpoint was also a provider default; custom endpoints are preserved.
Provider switches clear the previous provider's API key. Setup lets you supply
the new connection together. Active turns must finish before switching model
identity; conversations with provider-native replay state require a new session
or rewind. An unavailable endpoint leaves the UI accessible for configuration.

For OpenAI's Responses API, select **OpenAI** in `ally --init` (or set
`provider=openai-responses` with the default endpoint `https://api.openai.com`).
Enter an API key or leave the field empty to use `OPENAI_API_KEY` for both
model discovery and requests. A saved key takes precedence. Custom Responses
endpoints need their own key. Choose a model that supports function calling,
such as `gpt-5.4`. OpenAI's model list also includes models for other tasks
and does not report tool support, so Ally may ask you to confirm your choice.

The Responses transport
uses `store: false`, exact provider token counting, encrypted reasoning replay,
and automatic native compaction. The complete transcript remains local.

For Anthropic's Messages API, select **Anthropic** in `ally --init` (or set
`provider=anthropic`; the endpoint defaults to `https://api.anthropic.com`).
Set `api_key`, or leave it empty to use the `ANTHROPIC_API_KEY` environment
variable. Model ids, context windows, image support and reasoning effort levels
come from Anthropic's Models API, so pick the model from discovery rather than
typing an alias. Like OpenAI, Anthropic conversations are pinned to
one connection (no backups). Prompt caching and replay of signed thinking
blocks are automatic.

`context_size` and `max_tokens` are yours to set and are not raised to the
model's limits: the defaults suit local models, and on Anthropic a larger
window costs more per request once it fills. Around `context_size=200000` and
`max_tokens=32000` suits agentic work (thinking counts toward `max_tokens`).
Below a 62,500-token window, compaction runs only when Ally asks for it, not
also automatically on the server. Choose the reasoning effort with the model;
the global `reasoning_effort` default of `low` applies to models without a
saved choice. The status line shows estimated session cost and net cache
savings. Ally subtracts cache write premiums and the full cost of idle
refreshes. If those costs outweigh read discounts, it shows the extra cost.

Open `/usage` to compare this session with today, the last 7 or 30 days,
and all recorded usage across projects. Click a tab or use ← and → to
switch periods. Scroll with ↑ and ↓ to see costs by model,
token counts, cache savings and daily or monthly charts. Jump straight to a
report with `/usage session`, `/usage today`, `/usage week`, `/usage month`
or `/usage all`. Week and month include today in local time.

Each period with model reviews shows **Approval reviews**. The automatic
approval rate is the share of completed, non-shadow decisions that allowed
the operation. Local policy decisions and your responses to prompts are
excluded. Shadow recommendations, failed reviews and cancellations appear
separately. Average time includes all review attempts. Review costs are
already included in the period total. Older sessions have no review breakdown.

Ally counts requests that report usage, including delegated work. Only known
prices contribute to cost estimates. These figures can differ from your bill.
Daily totals by model are kept in `~/.ally/usage/` even after a session is
deleted. They contain no prompts or file contents. On first use, Ally counts
older saved totals on each session's last saved date and skips copies made by
rewinding. Runs with `--no-session` do not add to this history.

While an Anthropic or OpenAI connection is enabled, Ally downloads
public list prices once a day from LiteLLM's
[price list](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)
on GitHub and keeps a copy in `~/.ally/model-prices.json`. The request carries
no session or account data. Set `refresh_model_prices` to `false` to turn it
off. Without the list, Ally uses built-in Anthropic prices and shows no cost for
OpenAI. Other providers are never priced and trigger no download.

Anthropic's prompt cache entry lapses five minutes after the request that last
read it, so an idle gap (stepping away, a long command, a pending permission
prompt) would otherwise re-bill the whole context at the cache-write rate. For
`prompt_cache_keepalive_minutes` (default 30, `0` disables) after your last
request, Ally replays the cached prefix with a no-output request about every
4.5 minutes. Temporary tool output after the last cache marker is omitted.
Ally skips expired entries and stops refreshing after a cache miss or failed
refresh until another successful request. A miss can incur a new write charge.
Set the window to `0` to avoid idle requests entirely.

Changing tool definitions or system instructions can invalidate the cached
prefix on Anthropic and OpenAI. With `prompt_stability=auto` (the
default), Ally loads built-in tools that fit the schema budget up front on
these providers. It advertises MCP tools through `tool-search` and
loads their schemas when requested. Required tools stay available. Loading a
schema may cause a cache miss, so loaded tools remain available until
compaction or a model switch, subject to permissions and registration.
For frequent use of many extensions, `prompt_stability=stable` loads all
eligible tools that fit up front. In either mode the system prompt is
written once per checkpoint and model. If the git branch, an instruction file,
the additional directories or the reasoning effort change afterwards, Ally
appends a short reminder with the changed values instead of rewriting the
prompt. `adaptive`, the default for local models, re-budgets the tool list and
regenerates the system prompt on every request. In every mode the list of
memories stays as it was at the start of the session or the last compaction.

### Project instructions

Code Ally reads one instruction file per directory, from the repository root to
the current directory. In each directory the precedence is `ALLY.md`, then
`CLAUDE.md`, then `AGENTS.md`. This makes broad repository guidance apply first
and lets a nested package add more specific guidance without silently replacing
its parent instructions.

### Project memory

Ally keeps what it learns from you while working in a project: a correction, a
lasting preference, your background, or a constraint or decision that the
repository does not show. It saves these on its own, one short file each, outside
the repository in `~/.ally`. Later sessions see a one-line summary of each
memory, and the whole of one that your message is about. `/memory` lists, shows
and removes them. Delegated agents have no access to memory.

Ally also saves in plan mode and in `--once` runs. Start a run with
`--disallowed-tools memory` to leave memory out of it.

### Safety boundaries

- Local file tools resolve symlinks and are limited to the project, explicitly
  added directories, project-managed session/plan storage, and the configured
  temporary directory.
- Concurrent edits to the same file are serialized and stale edits are rejected;
  durable state is written atomically.
- Web fetches reject private, loopback, link-local, and metadata-network targets,
  including redirect and DNS-resolution bypasses, and cap response size.
- Permission modes are `manual` (ask), `auto` (selective review), and
  `allow-all` (automatically allow ordinary non-shell work). Auto and Allow-all
  use the primary model for interactive shell review.
- Auto is the default. Shift+Tab cycles Manual → Auto →
  Allow-all and saves the choice. Use `/config set permission_mode=auto`
  to select Auto directly.
- Bash rows show a short summary of the command. Verified reads use their
  local execution plan. The status row changes from **Thinking** to
  **Reviewing Operation** while the primary model reviews a proposal.
  Review decisions remain in the session history.
- With Auto selected, use `/config set reviewer_shadow=true` to evaluate
  primary-model recommendations while keeping manual approval.
- `allow-all` removes interactive approval prompts for ordinary non-shell work. Use it only in a trusted,
  isolated workspace. Choose it explicitly with `--permission-mode allow-all`.
  Hard run-policy denials and path restrictions still apply. Extremely sensitive
  operations still prompt in Allow-all, without an "always allow" option; unattended
  runs, which cannot prompt, are denied.
- Prompts for ordinary commands and workspace edits offer **Allow this tool until
  the task ends**. It covers later calls of that tool, and ones already waiting,
  until Ally finishes responding. Sensitive commands, protected files and targets
  outside the workspace still ask.

Auto permits file reads inside the repository, including instruction files,
configuration, and credentials. Filename-based protections apply to writes,
not reads. Targets resolving outside the repository still require approval.
Delegation, questions, and other baseline permission-free operations use the
tool's declared capabilities rather than a separate name allowlist. Delegated
agents still check permission independently for each action they perform.
Eligible literal
shell reads execute pinned utilities directly, with no shell expansion. Verified
`&&` chains can combine workspace `cd`, literal `echo`, file-listing/read commands,
and supported Git status, log, branch, remote, and diff reads. Pipelines compose
workspace reads with stdin transformations, including `find … | sort`; quoted
patterns remain literal arguments. Each stage is checked for paths and effects.
Git options
are validated by operation family, including common aliases and flag ordering.
In interactive Auto and Allow-all, the primary model reviews eligible shell
commands before any prompt appears. It receives the original human directions
and the complete operation, including the working directory, in an isolated
request without tools. Ally highlights the latest direction and can include
recent paths edited successfully by this agent and its running background
shell IDs and PIDs from this turn. A task description, current to-do or
command rationale can explain relevance. Only human directions authorize
work. The reviewer receives no transcript or raw tool output. Optional
context is dropped before it could crowd out the human directions or action.

Approval runs the exact command immediately. When the reviewer asks for
consent, the prompt shows its specific concern and the proposed operation.
Only the user can approve an open prompt.
Privileged and other high-impact commands still require explicit approval.
Run policies and execution restrictions still apply.

While a prompt is open, verified workspace reads and commands independently
approved as read-only can proceed. Keep reads separate from cleanup or builds.
For example, combining a listing with `rm` makes the whole invocation a
potential write. Converting a file with `sips` can also write outside the workspace,
even when the destination is temporary.

Bash starts with `NO_COLOR=1` and `FORCE_COLOR=0` and provides the bundled
`rg` as a PATH fallback. On macOS use `rg` or `grep -E` for regular expressions
instead of BSD grep's unsupported `-P`. For Python image scripts check
`python3 -c "import PIL"` using the project's interpreter before rendering.

Auto grep disables ripgrep configuration and inherited preprocessing settings.
Auto uses the same isolated review for bounded new-file writes and contextual
patches. Each eligible operation is reviewed separately. An allow decision
runs it without a prompt. Protected targets still require explicit approval.
Review requests have a 64 KiB UTF-8 limit. The reviewer has up to 60 seconds
and a 4,096-token output budget. Missing authority, oversized messages,
timeouts, and invalid replies require human approval.
Headless runs deny actions that require a prompt.

While a permission prompt is open, Ally can inspect the workspace and work
on separate files. Use Tab to move between pending requests. Distinct MCP
and shell calls can queue for approval together. You can answer in any
order. Calls with potentially overlapping effects execute in request order.
Duplicate calls, further edits to a pending file and conflicting operations
without a prompt are skipped for reassessment. Approved calls resume
between batches using the original arguments. If a
previewed file changed, Ally must prepare a fresh edit. When independent
work runs out, Ally waits without polling. After two unanswered minutes
per prompt, Ally gets one reminder to consider alternatives and withdraw
requests it no longer needs.

Each agent can use `cancel-approval` with a request ID and a reason to
withdraw its own queued operation. The prompt closes immediately and the
transcript records why. Late answers have no effect. If an already approved
call was waiting on the withdrawn operation, Ally must reassess and request
it again. Other open prompts stay available. Withdrawal cannot stop a
running tool. Interrupting the turn withdraws all outstanding requests.

### Management

```bash
ally --config-show              # Show all settings
ally --config-show model        # Show specific setting
ally --config-set model=llama3.2
ally --config-reset model       # Reset one setting
ally --config-reset             # Reset them all, once you agree
ally --config-reset --yes       # The same from a script
```

## Hooks

A hook is a command of yours that Ally runs at a fixed point, such as before a tool
call or when you send a message. It can add context or block what would happen. Set
hooks under `hooks` in `config.json`. See [docs/hooks.md](docs/hooks.md).

## MCP Servers

Ally connects to servers that implement [MCP revision `2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28). They run as a local process or behind a Streamable HTTP endpoint. Their tools show up as `mcp-<server>-<tool>`.

**Connect by URL:** give Ally the link, or run the command yourself.

```
Set up the MCP server at https://mcp.example.com/mcp
/mcp add https://mcp.example.com/mcp [name]
```

Ally connects first and saves the server only if that works. You can also give Ally a link to a server's documentation, and it finds the endpoint or launch command there. Manual and Auto modes show the exact URL or command for approval. Servers added this way ask before each tool call and don't start automatically unless you request it.

- **OAuth:** your browser opens to sign in. Ally refreshes the sign-in when it can. If it expires, run `/mcp start <name>`. Press Esc in the `/mcp` panel to cancel a sign-in.
- **API keys:** Ally asks for the value in a private form. The model never sees it. The form is unavailable in Allow-all mode.
- **Pre-registered OAuth clients:** some servers need a client ID you create with the provider. Register `http://127.0.0.1:<port>/callback` as the redirect URI and give Ally the client ID and port.

Sign-ins and values from the private form are encrypted in `~/.ally/mcp-credentials.json`, using a key stored under `~/.ally`. Removing the server deletes them. Values you write into `headers` or `env` yourself stay in plain text.

The browser must be able to reach the machine running Ally. Over SSH, set a callback port and forward it.

**Install a preset:**

```
/mcp add                              # open guided setup
/mcp add memory                       # store and retrieve a knowledge graph
/mcp add filesystem /path/to/dir      # needs a directory to expose
/mcp start memory                     # connect and discover tools
```

Available presets are `filesystem`, `memory`, and `sequential-thinking`.

Add another compatible server by pasting the `mcpServers` block from its docs or giving the command directly.

```
/mcp import {"mcpServers": {"memory": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"]}}}
/mcp add my-server npx -y @scope/server
/mcp add my-server {"command": "npx", "args": ["-y", "@scope/server"]}
```

Use `/mcp` to see connection status and tool counts. Move with ↑/↓, press Enter to open or apply, and press Esc to go back. Select **Add a server…** to choose a preset, enter a URL or the command that starts a server, or import JSON. Review the settings and choose **Add**. Select the saved server to connect now or enable auto-start for the next launch. When a server cannot be reached, its page says why, and **Error details** shows what it printed.

Choose **Reconnect and refresh the tools** to discover changed tools. **Tools** lists them, and Enter shows the full description and arguments of one. Your own servers can be removed in the panel, which asks first. Edit the servers of a project in its file.

Other commands: `/mcp list`, `/mcp stop|restart <name>`, `/mcp remove <name>`.

**Config files** use the same format as Task Ally:

- Yours: `~/.ally/mcp-config.json`
- Project: `<project>/.ally/mcp-config.json` (wins over one of yours with the same name)

```json
{
  "servers": {
    "memory": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"],
      "enabled": true,
      "requiresConfirmation": false,
      "autoStart": false
    }
  }
}
```

Use `stdio` with a `command` for a local process, or `http` with a `url` and optional `headers` for a Streamable HTTP endpoint. Set `autoStart` to `true` to connect at startup, or run `/mcp start <name>` to connect manually. Set `requiresConfirmation` to `true` to approve each tool call.

For a pre-registered OAuth client, add `"oauth": { "clientId": "…", "callbackPort": 8765 }` to an `http` server. Both fields are optional.

## Architecture

Event-driven layered architecture:

```
CLI → Ink UI / Headless → SessionRuntime → Agent → LLM/Tools
                                       ↕
                         ConversationViewStore / ActivityStream
```

**Core components:**
- **Agent** (`src/agent/`) — LLM orchestration, tool coordination, context management
- **Tools** (`src/tools/`) — File operations, shell commands, search utilities
- **UI** (`src/ui/`) — React/Ink terminal interface
- **Services** (`src/services/`) — Configuration, sessions, undo and background work

**Key patterns:**
- Dependency injection via ServiceRegistry
- Event bus for UI/agent communication
- Tool orchestration with permission gating
- Agent pooling for performance

See [runtime architecture and design rationale](docs/architecture-review.md) for service ownership, tool discovery, context preservation, authorization, and terminal rendering.

## Development

```bash
npm test           # Run tests
npm run type-check # Type check
npm run dev        # Development mode
npm run build      # Build
```

**Project structure:**
```
src/
├── cli.ts        # Entry point
├── cli/          # Options, startup, maintenance commands and exit
├── ui/           # React/Ink terminal UI; nothing outside it but cli/interactive.ts imports it
├── headless/     # Runs without a terminal
├── agent/        # Agent orchestration, commands
├── prompts/      # What Ally tells the model about itself
├── llm/          # Model clients
├── tools/        # Built-in tools
├── checkers/     # Syntax and style checks behind the lint and format tools
├── mcp/          # MCP servers and their tools
├── hooks/        # Commands that run on events
├── security/     # Permission modes, policies and path access
├── services/     # Sessions, configuration, processes, undo and other shared state
├── config/       # Settings, defaults and limits
├── utils/        # Text, paths, files and terminal helpers
├── types/        # Shared types
└── evals/        # Evaluations of models and of the harness
```

**Stack:** TypeScript, React 19, Ink, Vitest, JSON Schema tool validation

## Requirements

- Node.js 22+
- Ollama running locally
- Terminal with Unicode support

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

[MIT](LICENSE)
