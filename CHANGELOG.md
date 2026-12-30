# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `/help <command>` shows every form of a command, and a mistyped command names
  the closest one. A message that starts with a path is sent as a message.
- `/config show changed`, `/todo complete <number>`, `/processes stop <id>` and
  `/project remove`.
- `ally --help` is grouped and shows examples. After a conversation, Ally prints
  the command that continues it.
- `terminal` runs full-screen and interactive programs in a real terminal. Ally
  can type, press keys, resize the window, read the screen as text and record
  each screen drawn, for example to check a terminal app for flicker. Starting a
  program and typing into it need permission like other commands, and Auto
  reviews them the same way. It needs the optional `node-pty` package.
- `apply-patch` can change several files in one call (`files`). If any patch
  fails, none of the files change.
- Approve a tool until the task ends. Permission prompts for ordinary commands
  and edits in the workspace offer it. Sensitive commands and protected files
  still ask each time.
- Ally is told when a file it read or edited changes some other way, and whether
  another Ally session or agent made the change when that is recorded. A file
  that changed while one of Ally's shell commands ran is reported with that
  command.
- `apply-patch` joins entries that name the same file instead of rejecting them,
  refusals for paths outside the project say how to grant access, and the `bash`
  guidance now allows shell edits for mechanical or bulk changes.
- `stage-changes` stages only the edits this session made, even in files that
  others are changing too. It does not cover changes made by shell commands.
- Limit which files a delegated agent may edit (`write_paths`). Two running
  agents cannot be given the same files. Shell commands are not checked.
- Give Ally an MCP server's URL or documentation link and it connects the server
  and saves it for every project (`mcp-setup`). `/mcp add <url>` does the same for
  a direct endpoint.
- Sign in to MCP servers that use OAuth. Tokens refresh automatically and are
  saved encrypted, as are API keys entered in the setup form.
- Shift+Enter adds a line to the prompt in terminals that support the kitty
  keyboard protocol. Ctrl+J does the same in any terminal.
- Drop an image into the prompt to attach it, shown inline as `[Image #n]`. The
  file is read immediately, so temporary macOS screenshots work.
- Image previews in iTerm2, kitty and Ghostty: attached images appear above the
  prompt and in your message, and images that Ally reads or tools return appear
  below the tool row, once per turn and limited in number. Other terminals are
  unchanged. `show_image_previews` (default on) turns them off. With mouse
  support on, clicking an image in the conversation expands it to fill the width
  or height of the view, and clicking again collapses it.
- Files in the user's temporary directory (`$TMPDIR`) can be read without
  `/dirs add`. Auto mode still asks unless your message names the file.
- Choose the model for a delegated task. `agent` accepts `model` and
  `connection`; the model is checked before the task starts, stays fixed when
  the primary model changes, and is named in the tool result. Without them a
  task uses the current model as before.
- Ally can see which models your saved connections offer (`list-models`), so
  "delegate to qwen" no longer needs an exact ID or a search through
  configuration files. `agent` finds the connection serving a model when
  `connection` is omitted.
- Session cost uses current list prices, downloaded daily while an Anthropic or
  OpenAI Responses connection is enabled, and now covers OpenAI Responses.
  `refresh_model_prices` (default on) turns the download off; built-in
  Anthropic prices remain the fallback.
- Stable prompt prefix (`prompt_stability`: `auto` (default), `stable`, `adaptive`).
  For providers that cache the request prefix (Anthropic, OpenAI Responses),
  `auto` keeps the transmitted tool schemas grow-only and sorted by name within
  a conversation checkpoint and model, so shell, agent, plan-mode and approval
  state changes, tool-search batches and schema-budget pressure no longer
  invalidate the cache. Every eligible tool that fits the schema budget is sent
  from the first request, so `tool-search` loads (which exist for small local
  contexts) are not needed; tools that become disallowed are still removed
  immediately. The system prompt is also written once per checkpoint and
  model; later changes to the git branch, instruction files, additional
  directories or reasoning effort are announced once in an appended
  system reminder instead of rewriting the prompt. Local providers keep the
  adaptive, budgeted surface and per-request prompt unchanged.
- Prompt-cache keep-alive (`prompt_cache_keepalive_minutes`, default 30, `0`
  disables). For providers whose prompt cache expires (Anthropic, five
  minutes), an idle agent replays its last request's cached prefix with a
  `max_tokens: 0` request shortly before the entry would lapse, for up to the
  configured time after the last real request. Each refresh bills one cache
  read and is included in the session cost; failures are logged and ignored.
- Choose a model together with its reasoning effort. After picking a model and
  connection, a **Reasoning effort** page offers **Model default** and the
  levels that model supports (`low`, `medium`, `high`, `xhigh`, `max`), and
  the menu can change the effort of the current model on its own. Use
  `/model <name> --effort <level>` or `/model effort <level|default>` from the
  prompt. The choice is remembered per connection and model in `model_efforts`
  and restored when you switch back; models without one use the global
  `reasoning_effort`, which now also accepts `xhigh` and `max`. Ollama and
  OpenAI-compatible servers send `xhigh` and `max` as `high`, and OpenAI
  Responses sends `max` as `xhigh`.
- Anthropic provider (`provider=anthropic`) on the native Messages API. Models,
  context windows, image support and reasoning effort levels are discovered
  from the Models API; the API key falls back to `ANTHROPIC_API_KEY`. Prompt
  caching and signed thinking replay are automatic, and conversations stay
  pinned to one connection like OpenAI Responses. HTTP 529 (overloaded) is now
  retried as a server error for every provider.
- Diffs are laid out side by side, old file on the left and new on the right,
  when the terminal is at least 120 columns wide and the change has lines on
  both sides; a new or deleted file stays unified. `diff_display_layout`
  forces `unified` or `side-by-side`.
- Tool calls in the live region open and close: click a call's row, or press
  ctrl+o to open or close all of them. Completed calls stay in the live
  region until the turn ends or a later message closes the sequence, and are
  written to the transcript in whichever state they were left.
- Mouse clicks. Option rows in permission prompts, selectors and the agent
  fleet answer to a click exactly as they do to Enter. `mouse_support`
  chooses when the terminal reports the mouse: `always` (default), `dialogs`
  only while such a surface is open, or `off`.
- File names in tool rows, diff headers and markdown links are clickable in
  terminals that render OSC 8 hyperlinks. `enable_terminal_hyperlinks` turns
  this off; `FORCE_HYPERLINK=1` enables it where the terminal cannot be
  detected, such as through tmux or ssh.
- Hooks: external commands run at fixed points in a session. `SessionStart`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop` and `SessionEnd`,
  configured in `config.json` or with `--settings <file>`. A hook decides policy before any permission prompt.
  The payload and exit code contract matches Claude Code, so a hook script
  written for either host runs unmodified. See `docs/hooks.md`.
- Headless protocol: `--output-format text|json|stream-json` and
  `--input-format text|stream-json`. Stream mode writes one JSON event per
  line, accepts user turns and a `control_request` interrupt on stdin, and
  ends every turn with a typed `result`. `--session-id` names the run's
  session. See `docs/headless.md`.
- Run authorization: `--allowed-tools` and `--disallowed-tools` take tool name
  globs. Disallowed tools are refused and their schemas withheld from the
  model; unnamed tools still go through the ordinary permission flow. Claude
  tool spellings are accepted everywhere names are matched. See
  `docs/authorization.md`.
- Structured output: `--json-schema` registers a required `structured-output`
  tool for the run and reports the validated payload on the `result` event.

- Undo, redo and yank in every text field (`ctrl+z`, `alt+z`, `ctrl+y`), and keys
  that work on the line.
- Colors for a light or a dark background, taken from the terminal or chosen with
  `theme`. `NO_COLOR` is honored.

### Changed
- Requests from Ally wait in a queue and none is lost: permission requests,
  questions and plans appear one at a time, and a confirmation always starts at
  Cancel. Lists, menus and forms all take the same keys.
- Everything that opens over the prompt has one layout. Its last line says what
  Enter does with the selected row, and text that does not fit says which rows
  are in view and which keys scroll it.
- A list keeps its height while you filter it, counts only what it lists, and
  keeps its actions, such as **Add a connection…**, in view below it.
- Esc goes back one step in questions, permission requests and plans too: from
  what you typed to the options, and from a question to the one before. Ally asks
  before Esc would discard something you entered.
- `--durable-objective` is now `--until-complete`: Ally goes on until it reports that
  the work is complete or blocked. In a conversation, a background result that arrives
  after that gets an answer of its own instead of the earlier report again.
- Type over any option to answer in your own words.
- A permission request from an agent names the agent.
- Filtering `/config` finds single settings, and filtering `/help` finds single
  keys. A setting opens on the value in use.
- `/config` changes the provider, base URL and API key on the page of their
  connection. Changing the provider or base URL asks first, because the saved
  key is deleted with it.
- `/mcp add` and the form in `/mcp` take the command that starts a server, as you
  would type it in a shell. A server that cannot be reached says why in plain
  words, and its own output is one step away. Enter on a tool shows all of its
  description and arguments.
- `/config setup` asks about a model that the server does not list, as `/model`
  does.
- Settings, dates and providers are named the same everywhere.
- Every error starts with `✕`, so it can be told apart without colors.
- Esc stops the turn and keeps what was already written and what you queued.
  Ctrl+C clears the draft, then stops the turn, then exits on a second press.
- Every tool call is one row that reads the same live and in a resumed session.
- Commands renamed, and the old names are unknown now:
  `/task` is `/processes`, `/init` is `/config setup`, and `/add-dir`,
  `/remove-dir` and `/list-dirs` are `/dirs add`, `/dirs remove` and `/dirs`. `/model service` is `/model background`. One thing
  is always taken away with `remove`, and a list is emptied with `clear`.
  `/history` is gone; scroll the conversation instead.
- `ally --help` lists every option, which `--configs` and `--sessions` did in parts,
  and `--config-reset` asks before it resets every setting (`--yes` answers it).
- An unknown option or session, a missing model or a missing terminal is
  one line on stderr and exit code 2.
- `--no-session` saves nothing, `--resume <id>` works with `--once`, and
  `--session <name>` works in a conversation.
- Tool results reach the model as plain text instead of JSON, and messages from
  tools and other agents are clearly marked where they begin and end.
- `read` returns the part of a file that fits and says where to continue,
  instead of failing when a file is too large.
- `bash` accepts commands up to 120,000 bytes, and the tool description says so.
- While a command waits for approval, Ally can edit files the command does not
  name. Commands that use git still hold every edit. The result of the approved
  command lists files edited while it waited, and Ally sees why approval was needed.
- When a delegated agent finishes, its report includes the time taken, context
  size, lines changed per file, full check commands and, if small, the diff.
- Reminders about running agents and shells appear when something changes, after
  a new message and after compaction, not on every request.
- `format` changes can be undone, and `/undo` keeps up to 2,000 edits per session
  instead of 100, within the same 10 MB limit.
- The mouse wheel scrolls the conversation and the prompt stays in place.
  Before, the terminal scrolled its own history over Ally. Drag over the
  conversation to select text; it is copied when you let go, without code
  block frames and with wrapped lines joined. Double-click takes a word or
  path, triple-click a whole line, and a selection can scroll past the screen.
  The terminal's own selection now needs a modifier key (Option in iTerm2, Fn
  in Terminal, Shift in most others); `mouse_support=off` leaves the mouse to
  the terminal.
- Clicks act when the button is released, so a drag never triggers one.
- Scrolling back is faster, keeps up with quick wheel movement, and no longer
  flashes an unrelated part of the conversation. Typing keeps your place,
  running tools stay in view, and a note appears when there is new activity below.
- The conversation stays still while Ally works. Tool calls reuse one reserved
  row, replies stream in their final formatting and do not change when they
  finish, and the steering hint shares the status row. You can scroll back
  through a reply while it is being written, and long replies no longer slow
  the interface.
- Ally is told when the repository's HEAD moves without it noticing, such as a
  commit from you, another session or another agent. The notice lists the new
  commits once and leaves out ones Ally already saw in a command's output.
- The check after a TypeScript edit also covers project files that import the
  edited one, directly or through re-exports, when its exported API changed. It
  reports only errors the edit caused. Every check now says what it `covers`.
- Project memories are recalled only when a message is about them: whole words,
  including the memory's subject or at least half of the topic words. A recalled
  memory stays in the conversation and is not repeated unless it changes.
- Ally saves lasting corrections, preferences, constraints and decisions, and
  what you say about your background, to project memory without being asked to
  remember them, also in plan mode. The `memory` tool is always loaded for the
  main agent and has three actions: `save`, `forget` and `recall`. Saving names
  older memories on the same topic, and recalled memories show the day they were
  saved.
- Saving a memory no longer makes a local model process the whole conversation
  again. The list of memories in the prompt is renewed at the next compaction.
- `grep` lists each file once with its lines (`12:match`, `13-context`), uses
  paths relative to the working directory, and reports how many files it
  searched. Totals cover the whole search, and `max_results` limits files, not
  matches, outside content mode.
- Edits no longer repeat a reminder about read state after every change.
- Tool calls requested together share one row while they run: a progress bar
  sized to the batch, a count and the current call. It becomes the usual summary
  when the batch finishes. Failures, diffs and delegated agents keep their own rows.
- Delegated agents show their model in the conversation and the agent list,
  including a backup model after failover. The selected agent also shows what it
  is doing or why it failed, a stopped agent reads `stopping` until it exits, and
  an open agent is identified by its task.
- MCP servers must support revision `2026-07-28` over stdio or Streamable HTTP.
  Update existing servers and replace legacy SSE URLs with Streamable HTTP endpoints.
- Requires Node.js 22 or newer.
- The terminal UI renders through Ink 8 on React 19. Ink 8 fixes the 7.1.1
  incremental renderer leaving stale rows behind whenever the live region
  grows while it ends in a blank line at the bottom of the screen.
- An error raised while handling another error now carries the original as
  its `cause`.
- `ToolValidator` validates nested objects, array items, enums and
  `additionalProperties`, and names the failing JSON path.
- The test runner no longer collects agent worktree checkouts.

- The row of an agent or a background command shows how the work itself is doing:
  running, waiting for you, completed, failed with the reason, or stopped. It says
  the same after a resume, and work that nobody saw end reads as interrupted. A
  command that outlives the agent that started it is followed to its end too.
- An agent that finishes or sends a message no longer cuts off the reply Ally is
  writing. It is read at the next step, and a quiet line says what arrived. What you
  write still steers at once. Agents that you stop together with Ally's turn begin no
  new one; Ally reads about them with your next message.
- The conversation of an agent begins with its task, model and state. Esc goes back
  to main and lets the agent work; Ctrl+C there, or `x` in the list, stops it. The
  list of agents gives its room to what each one does.
- `/exit` asks first when agents or background commands are running, and the second
  Ctrl+C says what it will stop.
- Esc twice, to go back to an earlier message, is announced after the first press
  and listed in `/help`.
- Finding text counts every occurrence, marks the current one and scrolls to its row.
  It stays there when the window is resized or a reply being written has more.
- Suggestions, lists and long drafts use the rows that are free. Every row of a draft
  is aligned with the first, and the lines above and below what is in view are counted.
  Enter runs a command that is typed in full.
- When the model cannot be reached, Ally names the server, the reason and one next
  step, and counts the seconds until it tries again.
- Counts below the prompt say what they count: `1 command running`, `todo 1/3`.
  Commands that agents left running are among them. The time beside the state counts
  from when the work began, also in the conversation of an agent opened later.
- Formulas between single dollar signs are drawn like the others. Prices are left alone.

### Removed
- Saved objectives: `/run`, and the tools with which Ally recorded criteria and commands
  with an unknown result. An automatic run still goes on until Ally reports that the work
  is complete or blocked, and nothing about it is saved. The folders `runs` in
  `~/.ally/projects` are no longer read and can be deleted.
- Profiles, with every `--profile` option. There is one setup, whose files are
  directly in `~/.ally`: `config.json`, `instructions.md`, `mcp-config.json` and
  `mcp-credentials.json`. `/instructions` edits what applies to every project. The
  folder `~/.ally/profiles` is neither read nor changed, so Ally starts with setup.
- Support for earlier versions. Settings and sessions of earlier versions are not read,
  and nothing is converted. Ally leaves the files as they are and starts with setup.
  A settings or session file that is not in today's format is named as unreadable; a
  session that already has this format opens like any other.
- `--auto-confirm` and `--no-auto-confirm`, and the setting `auto_confirm`. Use
  `--permission-mode allow-all` or `manual`, and the setting `permission_mode`.
- `/focus` and `/defocus`, which limited file access to one folder.
- Plugins and `/marketplace`. Skills, hooks and MCP servers of your own work as
  before. Installed plugins stay in `~/.ally/plugins` but are no longer loaded.
- Scheduled tasks: `/schedule`, `ally scheduler` and the `scheduled-tasks` tool.
  Let the scheduler of your system run `ally --once` instead. Saved tasks stay
  where they are but no longer run. If you installed the scheduler, its job now
  fails every minute, so remove it: `~/Library/LaunchAgents/com.code-ally.scheduler.plist`
  with `launchctl bootout` on macOS, `code-ally-scheduler.timer` with
  `systemctl --user disable --now` or the line marked `code-ally-scheduler` in your
  crontab on Linux, and the task `CodeAllyScheduler` on Windows.
- The prompt library with `/prompt`. The prompts you saved stay where they are, in
  `~/.ally/profiles`.
- Idle messages, which were written in the background and never shown, with their
  two settings.
- Eight settings that did nothing: `dir_tree_enable`, `dir_tree_max_depth`,
  `dir_tree_max_files`, `read_max_tokens`, `tool_call_max_retries`,
  `tool_call_repair_attempts`, `tool_call_retry_enabled` and
  `tool_call_verbose_errors`.

### Fixed
- A crash of the TypeScript check after an edit no longer ends Ally. The check
  runs in its own process, needs much less memory in large projects, and still
  reports the errors in the edited file when checking its importers fails.
- Auto asked you about commands its reviewer had already decided, when the answer
  was not written exactly as expected.
- Auto asks less often about tests and temporary files because one agent told
  another not to edit. Only your own restrictions count.
- A search cut short by a later step, as in `grep … | head`, is no longer reported
  as a failed command. A `watch` on `… | grep -q text` now ends when the text
  is found.
- After an edit was resent with `retry_id`, Ally told the model that another agent had
  changed the file. A patch line without its leading space, `-` or `+` now gets an
  error that says so.
- The changes of a patch can be given in any order. When two of them cover the same
  lines, the error names both and the lines.
- A question or a plan that waits for an answer shows `◌ Waiting for you`, as an
  approval does, instead of looking like work in progress.
- `tool-search` ranks tools by the words of the query. Before, a word such as "a"
  counted for every tool with that letter in its name, and could load the wrong ones.
- A session in a folder where Ally recognizes no kind of project could not be saved
  or opened any more once Ally had made a todo list in it.
- When a command, watch or agent ended after `/resume` had opened another
  session, Ally replied to it there. The result now waits for the session that
  started the work, and Ally replies when that one is open again.
- `--once --resume` keeps the to-dos and added directories of the session. They
  were lost when the run was saved.
- A session with an added directory that no longer exists can be resumed. Ally
  goes on without it and says so.
- An automatic run that is ended with Ctrl+C exits with 130.
- While Ally looked something up in earlier sessions, its other work could not read or
  write files outside the sessions folder. Only the search is limited to it now.
- `/rewind` says which files it deletes before and after it does, and that the
  changes it shows are those of undoing the files. `/undo` reports the same way.
  It names the files that can no longer be undone, and what was undone is not
  offered again when another file could not be.
- A damaged file in the data folder is no longer taken for an empty one and
  written over. Settings, MCP servers and the search key are left as they are, and Ally names the file and what is
  wrong with it. A damaged prompt history or undo list is kept under another name.
  One damaged session no longer keeps `/resume` from listing the others, and Ally
  never deletes it to make room for new ones.
- The mouse wheel scrolls an open list or text, and a click goes to a text field.
- Text typed while a list is still loading goes to its filter.
- A connection in use says why it cannot be removed or disabled, instead of
  refusing after you confirm.
- Choosing another search provider asks before it deletes the saved search key,
  and `ally --config-set` says when a change of server deleted a key.
- Parallel calls to an MCP server that uses OAuth could spend a refresh token
  twice when one of them was late, which made some servers ask for a new sign-in.
- The review of a new MCP server shows its whole command, and JSON copied from
  the documentation of a server is accepted for one server too.
- The session kept by `/rewind` is named after its last message, and `/resume`
  leaves out sessions without messages. The number of messages in `/resume` and
  `ally --session-list` no longer includes tool calls and their results.
- Interruptions and rewinds are part of the saved conversation. They are still there
  after a resume, and no longer appear in another session that is opened later.
- A command or an agent that ends while another session is open is saved in the
  session that started it, instead of reading as interrupted after a restart.
- Two Ally processes with the same session open no longer lose what the other saves.
- Read access to a path outside the project that you named in a message ends with
  the conversation. `/clear` takes it away, and after `/resume` or `/rewind` Ally
  can read what the messages now in the conversation name.
- `ally-lab start` works with the bash of macOS, `ally-lab dump` finds the file it
  saves, and both `status` and `transcript` follow `ALLY_DATA_DIR`.
- Waiting to try a request again no longer prints a Node warning over the screen when
  the machine is busy.
- Ctrl+U and Ctrl+W clear and shorten the filter of a list and the text to find, as
  they do in text fields.
- The question before exiting follows the work that runs. It named commands that had
  ended while it was open.
- On a narrow terminal the title of a request leaves out what does not fit instead
  of cutting it, and facts such as the settings of an MCP server wrap.
- A page or a request is drawn once when it opens. Its first frame could be taller
  than the terminal, or have a short text among blank rows, before it was measured.
- A rejected edit that was never corrected is shown when the turn ends.
- A command that needed approval keeps its place when it finishes.
- The details of an edit no longer report a failed check for errors that were there before.
- `read` no longer counts the end of the last line as another line.
- API keys in errors from a server are left out of sessions, results for scripts and
  reports of agents.
- `glob` finds files in a project that is itself inside a folder such as `build` or `dist`.
- `grep` context lines between two matches were attributed to the first one,
  which could give them wrong line numbers and count lines Ally never saw, even
  in another file, as read before an edit.
- Hints name only keys that do something: `pgup history` when there is more to scroll,
  `enter next` when there is another match, and `space toggle` where Space chooses.
- Home and End go to the first and last answer of a permission or plan request, as they
  do in other lists.
- A canceled question or a rejected plan no longer shows the note meant for the model.
- `/processes` names a command by what it is for, as the conversation does.
- `/project edit` says how to write ALLY.md when there is none.
- Stopping debug logging goes back to the log level from before it started.

## [0.1.0] - 2025-11-25

### Added
- Initial release
- Terminal-based AI coding assistant with Ollama integration
- Built-in tools: file operations, search, shell commands, planning
- Plugin system for custom tools and agents in Python or Node.js
- Agent system with delegation and pooling
- Session persistence and resume
- Focus mode for directory restrictions
- Profile support for isolated environments
- Interactive setup wizard
