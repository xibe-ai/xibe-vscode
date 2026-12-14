# xibe-vscode

> Formerly **agentty-vscode** — agentty is now [xibe](https://xibe.ai). Old
> `agentty.*` settings and command IDs still work (deprecated aliases), and the
> extension falls back to an `agentty` binary on `PATH` if `xibe` isn't found.

**Native [xibe](https://github.com/xibe-ai/xibe) inside VS Code** — the real
xibe UI, rendered as its own cell grid in a panel. Not a terminal-in-a-box,
not ACP: xibe paints itself natively into the editor, exactly like the
[Emacs `xibe-mode`](https://github.com/xibe-ai/xibe-mode) does.

## How it works

VS Code is the one mainstream editor where this is both possible and clean,
because its extensions run in a **real Node process** (so they can spawn a pty)
and can host a **Webview** (a full browser context you control). That's the same
two ingredients the Emacs module needed — a process and a rendering surface.

```
┌───────────────────────── VS Code ─────────────────────────┐
│  Extension host (Node)              Webview (browser)      │
│  ┌───────────────┐  raw bytes  ┌───────────────────────┐  │
│  │  node-pty     │ ──────────▶ │  GridDecoder (grid.ts) │  │
│  │  spawn        │             │        │               │  │
│  │  xibe      │ ◀────────── │  cell-grid renderer    │  │
│  │  HOST=vscode  │  keystrokes │  (VS Code theme CSS)   │  │
│  └───────┬───────┘  + resize   └───────────────────────┘  │
│          │ OSC 5379 (file hint)                            │
│          ▼                                                 │
│   open file in a real editor tab (follow-along)            │
└────────────────────────────────────────────────────────────┘
```

1. The extension spawns `xibe` in a pty with **`XIBE_HOST=vscode`**.
   xibe detects that and switches maya's render backend from ANSI to the
   **binary grid protocol** — length-prefixed APC frames of a style table +
   absolute-addressed cell runs (see `maya/include/maya/render/grid_emit.hpp`).
2. Raw pty bytes are forwarded to the webview, where **`grid.ts`** (a faithful
   TypeScript port of the protocol) decodes them into cell ops.
3. The webview paints those cells into a DOM grid styled with **VS Code theme
   variables** (`--vscode-terminal-ansi*`, editor font, etc.), so it matches
   the user's theme. No terminal emulator, no ANSI reparse.
4. Keystrokes and panel resize flow back up to the pty, so xibe's own layout
   tracks the panel exactly.
5. When xibe touches a file it emits a private **OSC 5379** hint; the
   extension opens that file in a real editor tab (**follow-along**), turning
   the agent from a chat box into something that drives the editor.

## Try it in VS Code

```sh
code ~/projects/xibe-vscode
```

Then press **F5** (Run → Start Debugging). A second VS Code window opens with the
extension loaded. In it:

1. **Open a folder** (File → Open Folder) so xibe has a workspace.
2. Click the **xibe icon in the Activity Bar** (left rail). The panel spawns
   xibe and renders its real UI as a native grid.
3. Type into the panel; when the agent edits a file, that file opens in a real
   editor tab (follow-along).

## Troubleshooting

**The panel shows a `node-pty`/`Module did not self-register`/`compiled against
a different Node.js version` error.** That's a native-module ABI mismatch: the
prebuilt `node-pty` doesn't match the Electron that *your* VS Code build ships.
Rebuild it against VS Code's Electron:

```sh
cd ~/projects/xibe-vscode
npm run rebuild-native      # uses @electron/rebuild to match your VS Code
```

If `electron-rebuild` can't auto-detect the version, pass it explicitly — find
your VS Code's Electron under Help → About, then:

```sh
npx electron-rebuild -v <electron-version> \
  -m ./node_modules/@homebridge/node-pty-prebuilt-multiarch
```

**"xibe exited" immediately.** Set `xibe.binaryPath` in settings to an
absolute path (e.g. `/home/you/projects/xibe/build/xibe`), or ensure
`xibe` is on your `PATH`. The binary must be built from a revision that
recognises `XIBE_HOST=vscode`.

## Requirements

- VS Code 1.90+.
- The `xibe` binary. You don’t have to install it yourself: if it’s not on
  your `PATH`, the panel shows a setup card with **Download latest**, which
  fetches the right prebuilt for your OS/arch from the GitHub release into the
  extension’s storage and starts it. You can also point `xibe.binaryPath` at
  an existing build, or run **xibe: Download Latest Binary** from the command
  palette.

## Develop

```sh
npm install          # installs deps incl. the node-pty prebuilt
npm run build        # bundle extension + webview into dist/
# then: F5 in VS Code (or “Install Dev Extension” → this folder)
```

`capture.mjs` is a dev helper that records real grid frames from the xibe
binary for offline decoder testing:

```sh
node capture.mjs /path/to/xibe   # writes /tmp/xibe-grid-capture.bin
```

## Workspace integration

xibe runs inside VS Code and is wired into the editor, not boxed off in a
panel:

- **Follow-along** — when the agent touches a file it opens in a real editor tab
  and the touched line **flashes** so you can watch it work.
- **Send to agent** from the editor:
  - Right-click a selection → **Send Selection**, **Explain Selection**, **Fix
    Selection** (or `⌘⇧L` / `Ctrl+Shift+L`). Sends a `@file:line` reference plus
    a fenced snippet.
  - Right-click a file/tab → **Add File(s) as Reference** → inserts `@path` into
    the composer.
- **Status bar** — a `✨ xibe` item; click to focus the panel (`⌘⇧A` /
  `Ctrl+Shift+A`).
- The panel spawns xibe scoped to the **workspace root** and inherits your
  environment.

## Performance

- pty output is **coalesced** per macrotask and DOM writes are **batched into a
  single animation frame** (dirty-row set), so a burst of streaming frames
  repaints each changed row at most once per frame.
- **Width-resolved** grid mode (`XIBE_GRID_WIDTH_RESOLVED=1`) means the host
  needs no wcwidth on the render hot path — one codepoint = one column.
- Resize is **debounced** and only sent on an actual size change.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `xibe.binaryPath` | `xibe` | Path to the xibe binary (empty = on PATH). |
| `xibe.args` | `[]` | Extra CLI args, e.g. `["--sandbox", "off", "-w", "/"]`. |
| `xibe.env` | `{}` | Extra env vars for the agent, e.g. `{ "ANTHROPIC_API_KEY": "..." }`. |
| `xibe.followAlong` | `true` | Open files the agent touches as it works. |
| `xibe.fontFamily` | `""` | Grid font; empty inherits the editor font. |

Legacy `agentty.*` settings are still honoured (and flagged deprecated) when the
matching `xibe.*` setting is unset — migrate them by renaming the prefix.

Changing `args`, `env`, or `binaryPath` **restarts the agent automatically** so
the new launch config takes effect. The xibe binary runs as a **managed
child of the VS Code extension host** — it's spawned via a pty inside the
extension process tree and is killed when the panel closes or the extension
deactivates, never left running standalone.

## Status

Early. The grid decoder is validated byte-for-byte against real xibe output
(907 cell runs across 22 frames decode with plausible coordinates and correct
text). Next: cursor rendering, mouse/selection, and richer follow-along
(diffs → `vscode.diff`).

## License

Apache-2.0
