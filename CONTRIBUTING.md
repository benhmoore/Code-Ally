# Contributing to Code Ally

Thanks for your interest in contributing to Code Ally! This document provides guidelines for contributing.

## Getting Started

1. Fork the repository
2. Clone your fork: `git clone https://github.com/YOUR_USERNAME/CodeAlly.git`
3. Install dependencies: `npm install`
4. Create a branch: `git checkout -b feature/your-feature`

Node.js 22 or newer is required.

## Development

```bash
npm run dev        # Development mode with watch
npm run build      # Build the project
npm test           # Run tests
npm run type-check # TypeScript type checking, tests included
npm run lint       # ESLint, React hook safety, and a search for unused exports
npm run check      # Full local validation suite
```

### Checks in a real terminal

```bash
npm run build
npm run test:terminal
```

These drive the built Ally in tmux, in several window sizes: resizing while a
reply streams, menus and forms, requests of agents, background commands and
random keys. They need Python 3 and tmux, and take about a minute. Each has a
tmux server, data folder and project of its own and talks only to
`scripts/ux-fuzz-provider.mjs`, a model server on the loopback address with fixed
replies. A failure names what was expected and prints the screen.

- `npm run test:terminal -- work keys` runs the checks with these words in their name.
- `--output /tmp/screens` keeps every screen that was looked at.
- `--seed 7` presses other random keys.
- `npm run test:terminal -- hangup` checks that the interactive CLI exits when
  its terminal disappears without a signal.

For scripted UI checks, use the `with Ally(...)` fixture in
`scripts/ux_fuzz/terminal.py`. It owns a private tmux server and tears it down
even when a check fails. Detaching from a shared tmux server leaves every pane
running. If a manual check needs its own panes, use a unique session name and
close that session in a cleanup handler.

To try something by hand, start the model server yourself and point Ally at it.
Its header lists the prompts it knows, such as `UX:permission`.

## Code Style

- Use TypeScript for all new code
- Follow existing patterns in the codebase
- Run `npm run check` before submitting

## Pull Requests

1. Keep PRs focused on a single change
2. Update tests if applicable
3. Ensure all tests pass
4. Write a clear PR description explaining the change

## Reporting Issues

When reporting bugs, please include:
- Steps to reproduce
- Expected vs actual behavior
- Node.js version
- Operating system

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).

## Adding model providers and configuration settings

Provider names, labels, default endpoints, and transport mappings live in
`src/config/providers.ts`. A provider using an existing protocol needs one entry
there. Setup, CLI validation, config completion, and the model client factory use
that registry. A new protocol also needs a `ModelClient` implementation and a
transport mapping in `src/llm/createModelClient.ts`, plus discovery/capability
support in `src/llm/ProviderAdapter.ts`. Keep protocol-specific calls in that
adapter rather than adding them to commands, wizards, or tools.

`ConfigurableModelClient` keeps references stable across live connection changes,
including background services and compaction. Existing requests finish on their
original transport. Preserve the conversation identity guards when changing
provider, endpoint, or model.

Declare settings in `Config`, `DEFAULT_CONFIG`, and `CONFIG_TYPES`. Put finite
choices, descriptions, suggested values, categories, and secret classification
in `src/config/metadata.ts`; validation and completion share these definitions.
Route runtime effects through `RuntimeConfigSync` and agent configuration updates.
The provider configuration integration tests cover discovery, completion,
persistence, secret redaction, and live transport changes.
