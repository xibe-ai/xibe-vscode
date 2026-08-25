// webview/main.ts — the native grid renderer (browser context inside VS Code).
//
// Receives raw pty bytes from the extension host, decodes them with GridDecoder,
// and paints agentty's cell grid into a DOM grid styled with VS Code theme
// variables — no terminal emulator, no ANSI. Captures keyboard input and sends
// it back as the bytes agentty expects, and reports its measured cols/rows so
// the pty (and agentty's layout) match the panel size exactly.

import {
  GridDecoder,
  GColor,
  Style,
  ATTR,
  CellRun,
  GridOp,
} from "../grid";

// The VS Code webview API (injected).
declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
};
const vscode = acquireVsCodeApi();

// ── theme colour resolution ──────────────────────────────────────────────────
// The 16 ANSI names map to VS Code's terminal.ansi* theme variables so the grid
// matches the user's theme. Indexed-256 and RGB resolve directly.
const ANSI16 = [
  "--vscode-terminal-ansiBlack",
  "--vscode-terminal-ansiRed",
  "--vscode-terminal-ansiGreen",
  "--vscode-terminal-ansiYellow",
  "--vscode-terminal-ansiBlue",
  "--vscode-terminal-ansiMagenta",
  "--vscode-terminal-ansiCyan",
  "--vscode-terminal-ansiWhite",
  "--vscode-terminal-ansiBrightBlack",
  "--vscode-terminal-ansiBrightRed",
  "--vscode-terminal-ansiBrightGreen",
  "--vscode-terminal-ansiBrightYellow",
  "--vscode-terminal-ansiBrightBlue",
  "--vscode-terminal-ansiBrightMagenta",
  "--vscode-terminal-ansiBrightCyan",
  "--vscode-terminal-ansiBrightWhite",
];

// The xterm 256-colour cube → hex, for indexed colours ≥ 16.
function xterm256(idx: number): string {
  if (idx < 16) return `var(${ANSI16[idx]})`;
  if (idx >= 232) {
    const v = 8 + (idx - 232) * 10;
    return rgbHex(v, v, v);
  }
  const c = idx - 16;
  const r = Math.floor(c / 36);
  const g = Math.floor((c % 36) / 6);
  const b = c % 6;
  const conv = (n: number) => (n === 0 ? 0 : 55 + n * 40);
  return rgbHex(conv(r), conv(g), conv(b));
}

function rgbHex(r: number, g: number, b: number): string {
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function colorCss(c: GColor, isFg: boolean): string | null {
  switch (c.kind) {
    case 0:
      return null; // default → inherit
    case 1:
      return `var(${ANSI16[c.idx & 15]})`;
    case 2:
      return xterm256(c.idx);
    case 3:
      return rgbHex(c.r, c.g, c.b);
    default:
      return isFg ? null : null;
  }
}

// ── a single terminal cell ────────────────────────────────────────────────────
interface Cell {
  ch: string;
  style: number;
}

class Renderer {
  private root: HTMLElement;
  private decoder = new GridDecoder();
  private cols = 80;
  private rows = 24;
  private grid: Cell[][] = [];
  private lineEls: HTMLDivElement[] = [];
  private scrollback: HTMLDivElement; // committed lines (frozen)
  private live: HTMLDivElement; // the live viewport
  private cellW = 8;
  private cellH = 17;

  constructor(root: HTMLElement) {
    this.root = root;
    this.scrollback = document.createElement("div");
    this.scrollback.className = "agentty-scrollback";
    this.live = document.createElement("div");
    this.live.className = "agentty-live";
    root.appendChild(this.scrollback);
    root.appendChild(this.live);
    this.measureCell();
    this.allocGrid();
    this.installInput();
    this.installResize();
  }

  // Measure one monospace cell so we can compute cols/rows from panel size.
  private measureCell(): void {
    const probe = document.createElement("span");
    probe.className = "agentty-cell";
    probe.textContent = "M";
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    this.root.appendChild(probe);
    const r = probe.getBoundingClientRect();
    this.cellW = r.width || 8;
    this.cellH = r.height || 17;
    probe.remove();
  }

  private allocGrid(): void {
    this.grid = [];
    for (let r = 0; r < this.rows; r++) {
      const row: Cell[] = [];
      for (let c = 0; c < this.cols; c++) row.push({ ch: " ", style: 0 });
      this.grid.push(row);
    }
    this.rebuildLiveDom();
  }

  private rebuildLiveDom(): void {
    this.live.textContent = "";
    this.lineEls = [];
    for (let r = 0; r < this.rows; r++) {
      const el = document.createElement("div");
      el.className = "agentty-line";
      this.live.appendChild(el);
      this.lineEls.push(el);
      this.paintLine(r);
    }
  }

  // ── incoming bytes ──────────────────────────────────────────────────────────
  feed(bytes: Uint8Array): void {
    const ops = this.decoder.feed(bytes);
    for (const op of ops) this.apply(op);
  }

  private apply(op: GridOp): void {
    switch (op.op) {
      case "clear":
        for (const row of this.grid)
          for (const cell of row) {
            cell.ch = " ";
            cell.style = 0;
          }
        for (let r = 0; r < this.rows; r++) this.paintLine(r);
        break;
      case "bell":
        // Subtle flash — VS Code has no bell; flash the panel border.
        this.root.classList.add("agentty-bell");
        setTimeout(() => this.root.classList.remove("agentty-bell"), 120);
        break;
      case "full":
      case "diff":
        if (op.cols !== this.cols || op.rows !== this.rows) {
          this.cols = op.cols;
          this.rows = op.rows;
          this.allocGrid();
        }
        this.applyRuns(op.runs);
        break;
      case "resize":
        this.cols = op.cols;
        this.rows = op.rows;
        this.allocGrid();
        break;
      case "commit":
        // Freeze `count` top rows into scrollback, then the runs repaint the
        // live viewport. This is how agentty grows durable history.
        this.commit(op.count, op.runs);
        break;
      case "osc":
        vscode.postMessage({ type: "follow", json: op.json });
        break;
    }
  }

  private applyRuns(runs: CellRun[]): void {
    const touched = new Set<number>();
    for (const run of runs) {
      if (run.row < 0 || run.row >= this.rows) continue;
      const row = this.grid[run.row];
      const chars = Array.from(run.text);
      for (let k = 0; k < chars.length && run.col + k < this.cols; k++) {
        row[run.col + k] = { ch: chars[k], style: run.style };
      }
      touched.add(run.row);
    }
    for (const r of touched) this.paintLine(r);
  }

  private commit(count: number, runs: CellRun[]): void {
    // Snapshot the current top `count` rows into the frozen scrollback.
    for (let r = 0; r < count && r < this.rows; r++) {
      const frozen = this.lineEls[r].cloneNode(true) as HTMLDivElement;
      this.scrollback.appendChild(frozen);
    }
    // Then the runs (if any) repaint the live viewport for the new frame.
    if (runs.length > 0) this.applyRuns(runs);
    // Keep scrollback bounded.
    const MAX = 5000;
    while (this.scrollback.childElementCount > MAX)
      this.scrollback.firstElementChild?.remove();
    // Auto-scroll to bottom.
    this.root.scrollTop = this.root.scrollHeight;
  }

  // ── painting ─────────────────────────────────────────────────────────────────
  private paintLine(r: number): void {
    const el = this.lineEls[r];
    if (!el) return;
    el.textContent = "";
    const row = this.grid[r];
    // Coalesce adjacent cells with the same style into one span.
    let c = 0;
    while (c < this.cols) {
      const sid = row[c].style;
      let end = c;
      let text = "";
      while (end < this.cols && row[end].style === sid) {
        text += row[end].ch;
        end++;
      }
      const span = document.createElement("span");
      span.className = "agentty-cell";
      this.applyStyle(span, sid);
      span.textContent = text;
      el.appendChild(span);
      c = end;
    }
  }

  private applyStyle(span: HTMLSpanElement, sid: number): void {
    const s: Style | null = this.decoder.style(sid);
    if (!s) return;
    let fg = colorCss(s.fg, true);
    let bg = colorCss(s.bg, false);
    if (s.attrs & ATTR.INVERSE) {
      const t = fg;
      fg = bg ?? "var(--vscode-editor-background)";
      bg = t ?? "var(--vscode-editor-foreground)";
    }
    if (fg) span.style.color = fg;
    if (bg) span.style.background = bg;
    if (s.attrs & ATTR.BOLD) span.style.fontWeight = "bold";
    if (s.attrs & ATTR.DIM) span.style.opacity = "0.6";
    if (s.attrs & ATTR.ITALIC) span.style.fontStyle = "italic";
    if (s.attrs & ATTR.UNDERLINE) span.style.textDecoration = "underline";
    if (s.attrs & ATTR.STRIKE)
      span.style.textDecoration =
        (span.style.textDecoration ? span.style.textDecoration + " " : "") +
        "line-through";
    if (s.attrs & ATTR.CONCEAL) span.style.visibility = "hidden";
  }

  // ── input ─────────────────────────────────────────────────────────────────────
  private installInput(): void {
    this.root.addEventListener("keydown", (e) => {
      const bytes = keyToBytes(e);
      if (bytes === null) return;
      e.preventDefault();
      vscode.postMessage({ type: "input", data: b64(bytes) });
    });
    // Paste.
    this.root.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text");
      if (text) {
        e.preventDefault();
        vscode.postMessage({ type: "input", data: b64utf8(text) });
      }
    });
    // Focus the grid on click so it captures keys.
    this.root.addEventListener("mousedown", () => this.root.focus());
  }

  private installResize(): void {
    const ro = new ResizeObserver(() => this.recomputeSize());
    ro.observe(this.root);
    this.recomputeSize();
  }

  private recomputeSize(): void {
    const w = this.root.clientWidth;
    const h = this.root.clientHeight;
    const cols = Math.max(20, Math.floor(w / this.cellW));
    const rows = Math.max(6, Math.floor(h / this.cellH));
    vscode.postMessage({ type: "resize", cols, rows });
  }

  fatal(text: string): void {
    const el = document.createElement("pre");
    el.className = "agentty-fatal";
    el.textContent = text;
    this.root.appendChild(el);
  }
}

// ── key encoding ──────────────────────────────────────────────────────────────
function keyToBytes(e: KeyboardEvent): Uint8Array | null {
  // Modifiers alone: ignore.
  if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta")
    return null;

  const enc = (s: string) => new TextEncoder().encode(s);

  // Named keys.
  const named: Record<string, string> = {
    Enter: "\r",
    Tab: "\t",
    Backspace: "\x7f",
    Escape: "\x1b",
    ArrowUp: "\x1b[A",
    ArrowDown: "\x1b[B",
    ArrowRight: "\x1b[C",
    ArrowLeft: "\x1b[D",
    Home: "\x1b[H",
    End: "\x1b[F",
    PageUp: "\x1b[5~",
    PageDown: "\x1b[6~",
    Delete: "\x1b[3~",
    Insert: "\x1b[2~",
  };
  if (named[e.key] !== undefined) return enc(named[e.key]);

  // Ctrl+letter → control byte.
  if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
    const code = e.key.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) return new Uint8Array([code - 64]);
    if (e.key === " ") return new Uint8Array([0]); // Ctrl+Space → NUL
  }

  // Alt+char → ESC prefix.
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1) {
    return enc("\x1b" + e.key);
  }

  // Printable character.
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
    return enc(e.key);
  }
  return null;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function b64utf8(text: string): string {
  return b64(new TextEncoder().encode(text));
}

// ── boot ───────────────────────────────────────────────────────────────────────
const rootEl = document.getElementById("agentty-grid")!;
const renderer = new Renderer(rootEl);
rootEl.focus();

window.addEventListener("message", (ev) => {
  const msg = ev.data;
  switch (msg?.type) {
    case "data": {
      const bin = atob(msg.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      renderer.feed(bytes);
      break;
    }
    case "fatal":
      renderer.fatal(msg.text);
      break;
    case "exit":
      renderer.fatal(`\nagentty exited (code ${msg.code}). Run “agentty: Restart Agent”.`);
      break;
  }
});

vscode.postMessage({ type: "ready" });
