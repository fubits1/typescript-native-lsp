# Troubleshooting

- [See what the launcher would start](#see-what-the-launcher-would-start)
- [Check inside Claude Code](#check-inside-claude-code)
- [The server never starts](#the-server-never-starts)
- [TypeScript in an unusual place](#typescript-in-an-unusual-place)
- [Global installs](#global-installs)
- [Svelte files or CSS modules have no types](#svelte-files-or-css-modules-have-no-types)

## See what the launcher would start

Run the launcher's resolve mode from the project directory to see what it would start and why. The installed copy lives in Claude Code's plugin cache; `claude plugin list --json` prints its location as `installPath`:

```bash
claude plugin list --json   # note the installPath of typescript-native-lsp
node <installPath>/scripts/launch.mjs --resolve
```

A clone of this repository works the same way: `node scripts/launch.mjs --resolve` from inside the project directory. Run from a shell, it shows the options as your shell's environment sets them, normally their defaults; the values set in Claude Code only reach the launcher when Claude Code starts it.

## Check inside Claude Code

- `/plugin` lists installed plugins and shows start failures in its Errors tab, including an `Executable not found in $PATH` for a missing `node`.
- `claude --debug` logs `Loaded 1 LSP server(s) from plugin: typescript-native-lsp` and `Total LSP servers loaded: N` at startup, then the launcher's `[typescript-native-lsp]` lines when the server starts, including the resolved project directory, TypeScript and command.
- `/reload-plugins` picks up plugin changes without restarting the session.

Setting `TYPESCRIPT_NATIVE_LSP_DEBUG=1` adds a log line for everything the proxy does.

## The server never starts

- **The official plugin is still enabled.** When two enabled plugins claim the same file extension, Claude Code starts only the first one it registers and never starts the other; the `/plugin` interface shows a warning naming the active one. Which plugin registers first is not something you control, so disable `typescript-lsp` (`claude plugin disable typescript-lsp@claude-plugins-official`) rather than relying on the order, then restart Claude Code or run `/reload-plugins`.
- **Claude Code is older than 2.1.288**, or the session is a cloud session. See [Requirements in detail](configuration.md#requirements-in-detail).
- **Node is missing or too old.** `/plugin` shows `Executable not found in $PATH` for a missing `node`; on a Node older than 22.18, or with type stripping disabled, the launcher says so on stderr.
- **No native TypeScript.** The project has none of its own that is new enough, and mise has none either. The launcher exits with a message that says where it looked; `mise install npm:typescript@latest` installs it.

## TypeScript in an unusual place

If a project's TypeScript 7 is somewhere the launcher does not look, point `TYPESCRIPT_NATIVE_LSP_TSDK` at the package directory, for example `/path/to/node_modules/typescript`, in the shell that starts Claude Code. The override applies to TypeScript 7 or newer.

## Global installs

The launcher looks in mise first (`npm:typescript`), then in the usual places for the global npm root, including the one of the `node` that runs the launcher, which covers `npm install -g` with a Node version manager that keeps global packages with each Node version.

`TYPESCRIPT_NATIVE_LSP_GLOBAL_ROOTS`, a `PATH`-style list of `node_modules` directories, replaces all of these places. Use it for a tool that gives every global package a directory of its own, such as Volta (`tools/shared` under `VOLTA_HOME`). Settings files do not expand variables, so write full paths. `--resolve` shows whether the package is found.

## Svelte files or CSS modules have no types

A content mapper runs only in a folder you trust in Claude Code. Look for `content mappers stay off` in the log or in the output of `--resolve`; the line names the folder whose answer is missing. See [Content mappers](configuration.md#content-mappers).
