// extension.ts — the VS Code extension host side.
//
// Responsibilities (mirrors xibe-mode/xibe-agent.el):
//   • Spawn xibe in a real pty with XIBE_HOST=vscode, so it emits the
//     binary grid protocol instead of ANSI.
//   • Host a WebviewView that renders the grid natively (src/webview) and
//     bridge pty<->webview: raw bytes down, keystrokes + resize up.
//   • Intercept the OSC 5379 file-open hint and open that file in a real
//     editor tab (follow-along).
//
// node-pty is a native module and stays external; the grid DECODING happens in
// the webview (co-located with the renderer + style table), so here we just
// pump bytes.

import * as vscode from "vscode";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { downloadLatest, managedBinaryPath } from "./download";

// eslint-disable-next-line @typescript-eslint/no-var-requires
type IPty = import("@homebridge/node-pty-prebuilt-multiarch").IPty;

function loadPty() {
  // Loaded lazily so a missing native module surfaces a clear error instead of
  // failing activation.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("@homebridge/node-pty-prebuilt-multiarch") as typeof import("@homebridge/node-pty-prebuilt-multiarch");
}

// Resolve a binary spec to an absolute, executable path, or null if not found.
// Handles an absolute/relative path (checked directly) and a bare name looked
// up on PATH — cross-platform, honouring PATHEXT on Windows and ~ expansion.
function resolveBinary(spec: string): string | null {
  const expand = (p: string) =>
    p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
  const isExec = (p: string) => {
    try {
      const st = fs.statSync(p);
      return st.isFile();
    } catch {
      return false;
    }
  };
  const win = process.platform === "win32";
  const exts = win
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];

  const candidates = (base: string): string[] =>
    exts.map((e) => base + e);

  // Explicit path (contains a separator or is absolute): check it directly.
  const s = expand(spec);
  if (s.includes("/") || s.includes("\\") || path.isAbsolute(s)) {
    for (const c of candidates(s)) if (isExec(c)) return c;
    return null;
  }

  // Bare name: search PATH.
  const dirs = (process.env.PATH || "").split(win ? ";" : ":").filter(Boolean);
  for (const dir of dirs) {
    for (const c of candidates(path.join(dir, s))) if (isExec(c)) return c;
  }
  return null;
}

// Was a setting explicitly set at any scope (vs. just its contributed default)?
function isExplicitlySet(section: string, key: string): boolean {
  const i = vscode.workspace.getConfiguration(section).inspect(key);
  if (!i) return false;
  return (
    i.globalValue !== undefined ||
    i.workspaceValue !== undefined ||
    i.workspaceFolderValue !== undefined ||
    i.globalLanguageValue !== undefined ||
    i.workspaceLanguageValue !== undefined ||
    i.workspaceFolderLanguageValue !== undefined
  );
}

// Read `xibe.<key>`; if it isn't explicitly set but the legacy pre-rename
// `agentty.<key>` is, use that instead so existing user settings keep working.
function readSetting<T>(key: string, def: T): T {
  if (!isExplicitlySet("xibe", key) && isExplicitlySet("agentty", key)) {
    return vscode.workspace.getConfiguration("agentty").get<T>(key, def);
  }
  return vscode.workspace.getConfiguration("xibe").get<T>(key, def);
}

// Coerce a user-supplied `xibe.args` value into a clean argv array.
// Accepts the correct form (array of strings) and forgives common mistakes:
//   "--sandbox off -w /"          one string                → split
//   ["--sandbox, off, -w, /"]     one comma-jammed element  → re-split
//   ["--sandbox off", "-w /"]     space-jammed elements     → re-split
// Splits on whitespace and commas while honouring simple quoting.
function normaliseArgs(raw: unknown): string[] {
  const splitTokens = (s: string): string[] => {
    const out: string[] = [];
    const re = /"([^"]*)"|'([^']*)'|[^\s,]+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) out.push(m[1] ?? m[2] ?? m[0]);
    return out;
  };
  if (typeof raw === "string") return splitTokens(raw);
  if (Array.isArray(raw)) {
    // Special case: a single element that is itself a JSON array string, e.g.
    // ['["--sandbox", "off"]'] — parse it and recurse.
    if (
      raw.length === 1 &&
      typeof raw[0] === "string" &&
      raw[0].trim().startsWith("[")
    ) {
      try {
        const parsed = JSON.parse(raw[0]);
        if (Array.isArray(parsed)) return normaliseArgs(parsed);
      } catch {
        /* fall through to the generic path */
      }
    }
    const flat: string[] = [];
    for (const item of raw) {
      const s = String(item);
      // A clean element ("-w", "/", a path without spaces) passes through; an
      // element still holding a comma/space was mis-entered — re-split it.
      if (/[,\s]/.test(s)) flat.push(...splitTokens(s));
      else if (s.length > 0) flat.push(s);
    }
    return flat;
  }
  return [];
}

// Seed VS Code's view-location customization so the xibe container docks in
// the secondary (right) side bar by default. Runs ONCE (guarded via
// globalState) and MERGES — never overwrites the user's other view moves, and
// does nothing if the user has already placed xibe somewhere themselves.
async function seedRightDock(ctx: vscode.ExtensionContext): Promise<void> {
  const SEEDED_KEY = "xibe.seededRightDock.v1";
  if (ctx.globalState.get<boolean>(SEEDED_KEY)) return;

  const CONTAINER_ID = "workbench.view.extension.xibe";
  const AUX_BAR = 2; // ViewContainerLocation: 0 Sidebar, 1 Panel, 2 AuxiliaryBar

  try {
    const wb = vscode.workspace.getConfiguration("workbench");
    const inspected = wb.inspect<any>("views.customizations");
    const current: any =
      (inspected && (inspected.globalValue as any)) ??
      wb.get<any>("views.customizations") ??
      {};

    const locs = { ...(current.viewContainerLocations ?? {}) };
    // If the user already moved our container anywhere, respect it.
    if (Object.prototype.hasOwnProperty.call(locs, CONTAINER_ID)) {
      await ctx.globalState.update(SEEDED_KEY, true);
      return;
    }
    locs[CONTAINER_ID] = AUX_BAR;

    const next = { ...current, viewContainerLocations: locs };
    await wb.update(
      "views.customizations",
      next,
      vscode.ConfigurationTarget.Global
    );
    await ctx.globalState.update(SEEDED_KEY, true);
  } catch {
    // Best-effort: if the setting shape ever changes, fall back to the manual
    // drag / the Move-to-right command. Mark seeded so we don't retry-loop.
    await ctx.globalState.update(SEEDED_KEY, true);
  }
}

class XibePanel implements vscode.WebviewViewProvider {
  public static readonly viewId = "xibe.panel";

  private view?: vscode.WebviewView;
  private pty?: IPty;
  private followAlong = true;
  private flashDecoration?: vscode.TextEditorDecorationType;
  private lastSize: { cols: number; rows: number } = { cols: 80, rows: 24 };
  private readonly log: vscode.OutputChannel;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.log = vscode.window.createOutputChannel("xibe");
    ctx.subscriptions.push(this.log);
    this.log.appendLine("[xibe] extension activated");
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.log.appendLine("[xibe] resolveWebviewView — mounting panel");
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.ctx.extensionUri],
    };
    view.webview.html = this.html(view.webview);

    // Messages from the webview: input keystrokes, resize, ready.
    view.webview.onDidReceiveMessage((msg) => this.onWebviewMessage(msg));

    // Tear down the pty when the view goes away; respawn on re-resolve.
    view.onDidDispose(() => this.killPty());

    // Do NOT spawn here: the webview's JS hasn't loaded yet, so xibe's
    // initial Full frame would be posted before anyone is listening and the
    // panel would stay blank. Wait for the webview to post `ready`.
  }

  private cfg() {
    return vscode.workspace.getConfiguration("xibe");
  }

  // Read a `xibe.*` setting, falling back to the legacy `agentty.*` key (from
  // before the rename) when the new one isn't explicitly set anywhere.
  private setting<T>(key: string, def: T): T {
    return readSetting<T>(key, def);
  }

  private workspaceCwd(): string {
    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length > 0
      ? folders[0].uri.fsPath
      : os.homedir();
  }

  private startAgent(): void {
    this.killPty();
    this.followAlong = this.setting<boolean>("followAlong", true);
    const configured = this.setting<string>("binaryPath", "");
    // Resolution order: explicit binaryPath (xibe.binaryPath, else legacy
    // agentty.binaryPath) → a binary we downloaded into global storage →
    // `xibe` on PATH → legacy `agentty` on PATH.
    let bin = configured;
    let resolved: string | null = null;
    if (bin) {
      resolved = resolveBinary(bin);
    } else {
      const managed = managedBinaryPath(this.ctx);
      if (managed) {
        bin = managed;
        resolved = managed;
      } else {
        bin = "xibe";
        resolved = resolveBinary("xibe");
        if (!resolved) {
          const legacy = resolveBinary("agentty");
          if (legacy) {
            bin = "agentty";
            resolved = legacy;
          }
        }
      }
    }
    if (!resolved) {
      this.log.appendLine(`[xibe] binary not found: "${bin}"`);
      this.postToWebview({
        type: "missing",
        bin,
        configured: !!configured,
      });
      return;
    }

    let ptyMod;
    try {
      ptyMod = loadPty();
      this.log.appendLine("[xibe] node-pty loaded OK");
    } catch (e) {
      this.log.appendLine("[xibe] FATAL: node-pty load failed: " + String(e));
      this.postToWebview({
        type: "fatal",
        text:
          "Failed to load node-pty native module (ABI mismatch?). Run " +
          "`npm run rebuild-native` in the extension folder — see README.\n" +
          String(e),
      });
      return;
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XIBE_HOST: "vscode",
      TERM: "xterm-256color",
      // Ask maya to RESOLVE display width on the wire: wide glyphs get a U+0000
      // continuation so one codepoint == one grid column. The webview then
      // needs no wcwidth table — correct column layout by construction.
      XIBE_GRID_WIDTH_RESOLVED: "1",
      // Make sure xibe knows the workspace root even if launched elsewhere.
      XIBE_WORKSPACE: this.workspaceCwd(),
      // User-configured extra environment.
      ...(this.setting<Record<string, string>>("env", {}) ?? {}),
    };

    // User-configured launch arguments. The correct form is a JSON array of
    // separate strings: ["--sandbox", "off", "-w", "/"]. But people often
    // mis-enter it as ONE string ("--sandbox off -w /") or a single
    // comma-jammed element (["--sandbox, off, -w, /"]). normaliseArgs() coerces
    // all of these into a clean argv so a small settings mistake doesn't make
    // xibe exit with a parse error (code 2).
    const rawArgs = this.setting<unknown>("args", []);
    const args = normaliseArgs(rawArgs);

    this.log.appendLine(
      `[xibe] spawning "${resolved}" args=${JSON.stringify(args)} ` +
        `cwd=${this.workspaceCwd()} HOST=vscode WIDTH_RESOLVED=1`
    );
    try {
      this.pty = ptyMod.spawn(resolved, args, {
        name: "xterm-256color",
        cols: this.lastSize.cols,
        rows: this.lastSize.rows,
        cwd: this.workspaceCwd(),
        env,
        // Raw bytes, not a decoded string: the grid protocol is BINARY and
        // node-pty's default UTF-8 string decode corrupts the frame markers.
        encoding: null,
      });
      this.log.appendLine(
        `[xibe] pty spawned, pid=${this.pty.pid} ${this.lastSize.cols}x${this.lastSize.rows}`
      );
    } catch (e) {
      this.log.appendLine("[xibe] FATAL: spawn failed: " + String(e));
      this.postToWebview({
        type: "fatal",
        text:
          `Failed to launch xibe ("${bin}"). Set xibe.binaryPath in ` +
          `settings, or ensure xibe is on PATH.\n` +
          String(e),
      });
      return;
    }

    // Pump pty output → webview. Coalesce rapid chunks into one flush per
    // macrotask: node-pty can fire onData dozens of times per frame during
    // streaming, and each postMessage crosses the extension↔webview boundary
    // (base64 + structured clone). Batching cuts that overhead sharply while
    // preserving byte order.
    let firstData = true;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let flushTimer: NodeJS.Timeout | undefined;
    const flush = () => {
      flushTimer = undefined;
      if (pending.length === 0) return;
      const merged = pending.length === 1 ? pending[0] : Buffer.concat(pending);
      pending = [];
      pendingBytes = 0;
      this.postToWebview({ type: "data", b64: merged.toString("base64") });
    };
    this.pty.onData((data: string | Buffer) => {
      const bytes = Buffer.isBuffer(data)
        ? data
        : Buffer.from(data as string, "binary");
      if (firstData) {
        firstData = false;
        this.log.appendLine(
          `[xibe] first pty output: ${bytes.length} bytes (buffer=${Buffer.isBuffer(data)})`
        );
      }
      pending.push(bytes);
      pendingBytes += bytes.length;
      // Coalesce onData bursts into as few webview messages as possible: each
      // message crosses the extension↔webview boundary (base64 + structured
      // clone) AND triggers a paint/reflow, so 80 tiny frames during boot =
      // 80 forced reflows on the 500-row grid = visible lag.
      //
      // Flush when EITHER we've buffered a large chunk (keeps a long stream
      // prompt) OR a fixed max-latency window has elapsed since the FIRST
      // pending byte. Using a non-resetting timer (set only when none is
      // pending) bounds worst-case latency to ~12ms while still merging a
      // rapid burst — unlike a resettable debounce, a continuous stream can
      // never starve the flush.
      const FLUSH_BYTES = 64 * 1024;
      if (pendingBytes >= FLUSH_BYTES) {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        flush();
        return;
      }
      if (!flushTimer) flushTimer = setTimeout(flush, 12);
    });

    this.pty.onExit(({ exitCode }) => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flush();
      }
      this.log.appendLine(`[xibe] pty exited code=${exitCode}`);
      this.postToWebview({ type: "exit", code: exitCode });
      this.pty = undefined;
    });
  }

  private onWebviewMessage(msg: any): void {
    switch (msg?.type) {
      case "log":
        this.log.appendLine("[webview] " + String(msg.text));
        break;
      case "ready":
        // Webview mounted and listening. Spawn xibe so its first frame lands
        // in a live listener. If the webview RELOADED while a pty is still
        // alive (retainContextWhenHidden re-show, devtools reload, theme
        // change), the new webview has a FRESH, EMPTY decoder that missed every
        // prior frame — ongoing diffs would render into nothing (the stuck /
        // blank panel). Restart the agent so the fresh decoder gets a full
        // repaint from the top.
        this.log.appendLine("[xibe] webview ready — starting agent");
        this.startAgent();
        break;
      case "input":
        // Keystrokes (already encoded as the bytes xibe expects).
        if (this.pty && typeof msg.data === "string") {
          try {
            this.pty.write(Buffer.from(msg.data, "base64").toString("binary"));
          } catch {
            /* pty may be mid-exit — drop the keystroke rather than throw */
          }
        }
        break;
      case "resize":
        // Ignore an obviously-unlaid-out size (a fraction of a real panel); the
        // webview also guards this, but belt-and-suspenders so xibe never
        // spawns/relays out at a 1-row viewport.
        if (msg.cols >= 20 && msg.rows >= 8) {
          this.lastSize = { cols: msg.cols, rows: msg.rows };
          if (this.pty) {
            try {
              this.pty.resize(msg.cols, msg.rows);
            } catch {
              /* pty may have exited */
            }
          }
        }
        break;
      case "follow":
        // The webview decoded an OSC 5379 hint and forwarded its JSON.
        if (this.followAlong && typeof msg.json === "string") {
          this.handleFollow(msg.json);
        }
        break;
      case "copy":
        // Fallback when the webview clipboard write is blocked.
        if (typeof msg.text === "string") {
          void vscode.env.clipboard.writeText(msg.text);
        }
        break;
      case "requestPaste":
        // Fallback when the webview's async clipboard read is blocked (VS Code
        // sandboxes the webview's navigator.clipboard on some platforms). Read
        // the clipboard on the host and inject it as a bracketed paste so a
        // multi-line paste stays atomic instead of submitting the composer.
        // If there's no text (an image, most likely), send raw ^V so xibe's
        // own image-paste path fires and reads the clipboard image via its
        // host tools.
        void vscode.env.clipboard.readText().then((text) => {
          if (!this.pty) return;
          try {
            if (text) {
              const body = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
              this.pty.write("\x1b[200~" + body + "\x1b[201~");
            } else {
              this.pty.write("\x16"); // Ctrl+V → image paste
            }
          } catch {
            /* pty may have exited */
          }
        });
        break;
      case "restart":
        this.log.appendLine("[xibe] restart requested from webview");
        this.startAgent();
        break;
      case "openInstall":
        vscode.env.openExternal(
          vscode.Uri.parse("https://github.com/xibe-ai/xibe#install")
        );
        break;
      case "openSettings":
        vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "xibe.binaryPath"
        );
        break;
      case "locateBinary":
        void this.locateBinary();
        break;
      case "download":
        void this.downloadBinary();
        break;
    }
  }

  // Download the latest prebuilt xibe into global storage, then start it.
  public async downloadBinary(): Promise<void> {
    try {
      const { path: p, version } = await downloadLatest(this.ctx, this.log);
      vscode.window.showInformationMessage(
        `xibe ${version} downloaded.`
      );
      // A downloaded binary is used automatically when binaryPath is empty; if
      // the user had pointed binaryPath at a bad path, clear it so the fresh
      // download takes over.
      const configured = this.setting<string>("binaryPath", "");
      if (configured && !resolveBinary(configured)) {
        await this.cfg().update(
          "binaryPath",
          "",
          vscode.ConfigurationTarget.Global
        );
        if (vscode.workspace.getConfiguration("agentty").get<string>("binaryPath")) {
          await vscode.workspace
            .getConfiguration("agentty")
            .update("binaryPath", undefined, vscode.ConfigurationTarget.Global);
        }
      }
      void p;
      this.startAgent();
    } catch (e) {
      this.log.appendLine("[xibe] download failed: " + String(e));
      vscode.window.showErrorMessage("xibe download failed: " + String(e));
      this.postToWebview({ type: "missing", bin: "xibe", configured: false });
    }
  }

  // Let the user pick the xibe binary from disk; persist to binaryPath and
  // start.
  private async locateBinary(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: "Select xibe binary",
      title: "Locate the xibe binary",
    });
    if (!picked || picked.length === 0) return;
    const p = picked[0].fsPath;
    await this.cfg().update(
      "binaryPath",
      p,
      vscode.ConfigurationTarget.Global
    );
    this.log.appendLine(`[xibe] binaryPath set to ${p}`);
    this.startAgent();
  }

  private async handleFollow(json: string): Promise<void> {
    let ev: any;
    try {
      ev = JSON.parse(json);
    } catch {
      return;
    }
    if (ev?.event !== "file" || typeof ev.path !== "string") return;
    let fsPath = ev.path as string;
    if (!path.isAbsolute(fsPath)) {
      fsPath = path.join(this.workspaceCwd(), fsPath);
    }
    try {
      const uri = vscode.Uri.file(fsPath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, {
        preview: true,
        preserveFocus: true,
        viewColumn: vscode.ViewColumn.One,
      });
      if (typeof ev.line === "number" && ev.line > 0) {
        const line = Math.max(0, ev.line - 1);
        const pos = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(
          new vscode.Range(pos, pos),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport
        );
        this.flashLine(editor, line);
      }
    } catch {
      /* file may not exist yet (a pending write) — ignore */
    }
  }

  // Briefly highlight the line xibe just touched so the follow-along is
  // visible — a soft background flash that fades after ~1.2s.
  private flashLine(editor: vscode.TextEditor, line: number): void {
    if (!this.flashDecoration) {
      this.flashDecoration = vscode.window.createTextEditorDecorationType({
        backgroundColor: "rgba(120,120,255,0.14)",
        isWholeLine: true,
      });
    }
    const range = new vscode.Range(line, 0, line, 0);
    editor.setDecorations(this.flashDecoration, [range]);
    setTimeout(() => {
      if (this.flashDecoration) editor.setDecorations(this.flashDecoration, []);
    }, 1200);
  }

  private postToWebview(msg: unknown): void {
    this.view?.webview.postMessage(msg);
  }

  private killPty(): void {
    if (this.pty) {
      try {
        this.pty.kill();
      } catch {
        /* already dead */
      }
      this.pty = undefined;
    }
  }

  // Called when the extension deactivates (window close, disable, reload) so
  // the xibe child never orphans — it lives and dies with the extension
  // host process, not as a standalone.
  public dispose(): void {
    this.killPty();
  }

  public restart(): void {
    this.startAgent();
  }

  public async sendText(text: string): Promise<void> {
    // Make sure the xibe panel is visible and the pty is alive, then type
    // the text so the user sees it land in the composer.
    await vscode.commands.executeCommand("xibe.panel.focus");
    if (!this.pty) this.startAgent();
    // Small delay if we just spawned, so xibe is ready to receive input.
    if (this.pty) this.pty.write(text);
  }

  public isRunning(): boolean {
    return this.pty !== undefined;
  }

  private html(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "dist", "webview.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "media", "webview.css")
    );
    const fontFamily = this.setting<string>("fontFamily", "") || "";
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <style nonce="${nonce}">
    :root { --xibe-font: ${
      fontFamily ? JSON.stringify(fontFamily) : "var(--vscode-editor-font-family)"
    }; }
  </style>
</head>
<body>
  <div id="xibe-grid" tabindex="0"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = "";
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++)
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

export function activate(ctx: vscode.ExtensionContext): void {
  const panel = new XibePanel(ctx);
  // Bind the xibe child's lifecycle to the extension: on deactivate VS Code
  // disposes this, which kills the pty. No standalone / orphaned process.
  ctx.subscriptions.push({ dispose: () => panel.dispose() });
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(XibePanel.viewId, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // Restart the agent when its launch-affecting settings change, so new args /
  // env / binary take effect without a manual restart.
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("xibe.args") ||
        e.affectsConfiguration("xibe.env") ||
        e.affectsConfiguration("xibe.binaryPath") ||
        e.affectsConfiguration("agentty.args") ||
        e.affectsConfiguration("agentty.env") ||
        e.affectsConfiguration("agentty.binaryPath")
      ) {
        panel.restart();
      }
    })
  );

  // Status-bar item: click to focus the xibe panel.
  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  status.text = "$(sparkle) xibe";
  status.tooltip = "Focus the xibe panel";
  status.command = "xibe.focus";
  status.show();
  ctx.subscriptions.push(status);

  // Dock xibe on the RIGHT (secondary side bar) BY DEFAULT. VS Code doesn't
  // let an extension declare a container in the auxiliary bar directly, but it
  // persists view locations in the `workbench.views.customizations` setting.
  // We seed OUR container's location there once (merging, never clobbering the
  // user's other customizations), which is exactly what a manual drag writes.
  //   container id : workbench.view.extension.<containerId>
  //   location enum: 0 Sidebar · 1 Panel · 2 AuxiliaryBar
  void seedRightDock(ctx);

  const revealPanel = async () => {
    try {
      await vscode.commands.executeCommand("xibe.panel.focus");
    } catch {
      /* ignore */
    }
  };
  setTimeout(revealPanel, 400);

  // Relative path of a URI within the workspace, for @-references xibe
  // understands.
  const rel = (uri: vscode.Uri) => vscode.workspace.asRelativePath(uri, false);

  ctx.subscriptions.push(
    vscode.commands.registerCommand("xibe.focus", () => {
      vscode.commands.executeCommand("xibe.panel.focus");
    }),
    vscode.commands.registerCommand("xibe.restart", () => panel.restart()),
    vscode.commands.registerCommand("xibe.moveToRight", async () => {
      try {
        await vscode.commands.executeCommand("xibe.panel.focus");
        await vscode.commands.executeCommand(
          "workbench.action.moveFocusedView"
        );
      } catch {
        vscode.window.showInformationMessage(
          "Drag the xibe icon to the right side bar to dock it there."
        );
      }
    }),
    vscode.commands.registerCommand("xibe.download", () =>
      panel.downloadBinary()
    ),

    // Send the current selection with a file:line reference.
    vscode.commands.registerCommand("xibe.sendSelection", () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.selection.isEmpty) {
        vscode.window.showInformationMessage("xibe: no selection to send.");
        return;
      }
      const sel = ed.document.getText(ed.selection);
      const path = rel(ed.document.uri);
      const startLine = ed.selection.start.line + 1;
      const endLine = ed.selection.end.line + 1;
      const loc = startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
      const lang = ed.document.languageId;
      panel.sendText(`Look at @${loc}\n\`\`\`${lang}\n${sel}\n\`\`\`\n`);
    }),

    // Add the active file as an @-reference (no body — xibe reads it).
    vscode.commands.registerCommand("xibe.addActiveFile", () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        vscode.window.showInformationMessage("xibe: no active file.");
        return;
      }
      panel.sendText(`@${rel(ed.document.uri)} `);
    }),

    // Add a file picked from the explorer/command context.
    vscode.commands.registerCommand(
      "xibe.addFile",
      (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const targets = uris && uris.length ? uris : uri ? [uri] : [];
        if (targets.length === 0) return;
        const refs = targets.map((u) => `@${rel(u)}`).join(" ");
        panel.sendText(refs + " ");
      }
    ),

    // Ask xibe to explain / fix the selection (quick actions).
    vscode.commands.registerCommand("xibe.explainSelection", () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.selection.isEmpty) return;
      const path = rel(ed.document.uri);
      const startLine = ed.selection.start.line + 1;
      panel.sendText(`Explain @${path}:${startLine} — what does this do?\n`);
    }),
    vscode.commands.registerCommand("xibe.fixSelection", () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.selection.isEmpty) return;
      const path = rel(ed.document.uri);
      const startLine = ed.selection.start.line + 1;
      const endLine = ed.selection.end.line + 1;
      const loc = startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
      panel.sendText(`Fix @${loc}\n`);
    })
  );

  // Legacy pre-rename command IDs (agentty.*) kept as hidden aliases so users'
  // existing keybindings keep working. Hidden from the palette in package.json.
  for (const id of LEGACY_COMMANDS) {
    ctx.subscriptions.push(
      vscode.commands.registerCommand(`agentty.${id}`, (...args: unknown[]) =>
        vscode.commands.executeCommand(`xibe.${id}`, ...args)
      )
    );
  }
}

const LEGACY_COMMANDS = [
  "focus",
  "restart",
  "moveToRight",
  "download",
  "sendSelection",
  "addActiveFile",
  "addFile",
  "explainSelection",
  "fixSelection",
] as const;

export function deactivate(): void {
  /* pty is torn down via view.onDidDispose */
}
