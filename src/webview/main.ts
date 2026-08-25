// webview/main.ts — the native grid renderer (browser context inside VS Code).
//
// Receives raw pty bytes from the extension host, decodes them with GridDecoder,
// and paints agentty's cell grid into a DOM surface styled with VS Code theme
// variables — no terminal emulator, no ANSI.
//
// ─── Rendering model (this is what makes it correct) ─────────────────────────
// maya's grid is a growing surface split into two regions, exactly like an
// ansi-term with scrollback:
//
//     ┌──────────────────────────┐
//     │  FROZEN HISTORY          │  committed scrollback — never repaints
//     ├──────────────────────────┤  ← "home" boundary
//     │  LIVE region (rows tall)  │  repainted by Diff/Full frames, rows are
//     │                          │    addressed 0..rows-1 RELATIVE to home
//     └──────────────────────────┘
//
//   • Diff/Full frames paint runs at (row, col) RELATIVE to the live region.
//     `full` clears the live region first; `diff` patches only the given rows.
//   • Commit(n) freezes the top n live rows into frozen history and shrinks the
//     live region's logical top by n — O(1), no repaint of history. This is how
//     agentty grows durable scrollback (messages, tool cards) above the
//     composer. Mishandling commit is what left the top of the panel blank.
//
// We model this with two DOM containers: `history` (append-only committed lines)
// and `live` (a rebuildable block of exactly `rows` lines). Commit moves the top
// n live lines' rendered HTML into history.

import { GridDecoder, GColor, Style, ATTR, CellRun, GridOp, Cursor } from "../grid";

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };
const vscode = acquireVsCodeApi();

function hostLog(text: string) {
  vscode.postMessage({ type: "log", text });
}

// ── theme colour resolution ──────────────────────────────────────────────────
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

function xterm256(idx: number): string {
  if (idx < 16) return `var(${ANSI16[idx]})`;
  if (idx >= 232) {
    const v = 8 + (idx - 232) * 10;
    return rgbHex(v, v, v);
  }
  const c = idx - 16;
  const conv = (n: number) => (n === 0 ? 0 : 55 + n * 40);
  return rgbHex(conv(Math.floor(c / 36)), conv(Math.floor((c % 36) / 6)), conv(c % 6));
}
function rgbHex(r: number, g: number, b: number): string {
  const h = (n: number) => (n & 255).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}
function colorCss(c: GColor): string | null {
  switch (c.kind) {
    case 1:
      return `var(${ANSI16[c.idx & 15]})`;
    case 2:
      return xterm256(c.idx);
    case 3:
      return rgbHex(c.r, c.g, c.b);
    default:
      return null; // inherit
  }
}

// ── a single cell ─────────────────────────────────────────────────────────────
interface Cell {
  ch: string;
  style: number;
}
const BLANK: Cell = { ch: " ", style: 0 };

class Renderer {
  private root: HTMLElement;
  private content: HTMLElement; // flex child pinned to the bottom
  private history: HTMLElement; // committed scrollback (append-only)
  private live: HTMLElement; // the live region

  private decoder = new GridDecoder();
  private cols = 80;
  private rows = 24;
  private grid: Cell[][] = []; // live region cells [row][col]
  private lineEls: HTMLDivElement[] = [];
  private liveTop = 0; // grid row that lineEls[0] corresponds to (leading blanks trimmed)

  private cellW = 8;
  private cellH = 17;
  private cursor: Cursor = { row: 0, col: 0, visible: false };

  private fedBytes = 0;
  private fedOps = 0;
  private reports = 0;

  constructor(root: HTMLElement) {
    this.root = root;
    this.content = document.createElement("div");
    this.content.className = "agentty-content";
    this.history = document.createElement("div");
    this.history.className = "agentty-history";
    this.live = document.createElement("div");
    this.live.className = "agentty-live";
    this.content.append(this.history, this.live);
    root.append(this.content);
    this.measureCell();
    this.allocLive();
    this.installInput();
    this.installResize();
  }

  // ── incoming bytes ──────────────────────────────────────────────────────────
  feed(bytes: Uint8Array): void {
    let ops: GridOp[];
    try {
      ops = this.decoder.feed(bytes);
    } catch (e) {
      hostLog("decode error: " + String(e));
      return;
    }
    this.fedBytes += bytes.length;
    this.fedOps += ops.length;
    for (const op of ops) {
      try {
        this.apply(op);
      } catch (e) {
        hostLog("apply error on " + op.op + ": " + String(e));
      }
    }
    if (this.reports < 4 && this.fedOps > 0) {
      this.reports++;
      hostLog(
        `feed: bytes=${this.fedBytes} ops=${this.fedOps} grid=${this.cols}x${this.rows} ` +
          `histLines=${this.history.childElementCount} liveLines=${this.lineEls.length}`
      );
    }
    this.renderCursor();
    this.scrollToBottom();
  }

  // Draw a block cursor as a class on the target line's cell. Cheap and
  // good enough; a full inline caret can come later.
  private renderCursor(): void {
    for (const el of this.lineEls) el.classList.remove("agentty-hascursor");
    if (!this.cursor.visible) return;
    const el = this.lineEls[this.cursor.row - this.liveTop];
    if (!el) return;
    el.classList.add("agentty-hascursor");
    el.style.setProperty("--cursor-col", String(this.cursor.col));
  }

  private apply(op: GridOp): void {
    switch (op.op) {
      case "resize":
        if (op.cols !== this.cols || op.rows !== this.rows) {
          this.cols = op.cols;
          this.rows = op.rows;
          this.allocLive();
        }
        break;
      case "clear":
        this.clearLive();
        break;
      case "full":
        // A full frame is the authoritative live-region contents: clear then
        // paint. It may also change dimensions.
        if (op.cols !== this.cols || op.rows !== this.rows) {
          this.cols = op.cols;
          this.rows = op.rows;
          this.allocLive();
        } else {
          this.clearLive();
        }
        this.paintRuns(op.runs);
        if (op.cursor) this.cursor = op.cursor;
        break;
      case "diff":
        // Patch only the given rows of the live region.
        if (op.cols !== this.cols || op.rows !== this.rows) {
          this.cols = op.cols;
          this.rows = op.rows;
          this.allocLive();
        }
        this.paintRuns(op.runs);
        if (op.cursor) this.cursor = op.cursor;
        break;
      case "commit":
        this.commit(op.count, op.runs);
        break;
      case "cursor":
        this.cursor = op.cursor;
        break;
      case "bell":
        this.root.classList.add("agentty-bell");
        setTimeout(() => this.root.classList.remove("agentty-bell"), 120);
        break;
      case "osc":
        vscode.postMessage({ type: "follow", json: op.json });
        break;
    }
  }

  // ── live-region model ───────────────────────────────────────────────────────
  private allocLive(): void {
    this.grid = Array.from({ length: this.rows }, () =>
      Array.from({ length: this.cols }, () => ({ ...BLANK }))
    );
    this.rebuildLiveDom();
  }

  // Rebuild the live DOM to cover exactly the rows that have content. agentty's
  // inline mode uses a very tall surface (e.g. 500 rows) but paints only a
  // handful near the composer, so materialising every row would bury the
  // content under hundreds of blank lines (the "blank panel" bug). We render
  // rows [firstNonEmpty .. lastNonEmpty] — trimming the leading blank padding
  // too, so with bottom-anchored flex the content sits flush at the bottom
  // like a terminal.
  private rebuildLiveDom(): void {
    const last = this.lastContentRow();
    const first = this.firstContentRow(last);
    this.liveTop = first;
    this.live.textContent = "";
    this.lineEls = [];
    for (let r = first; r <= last; r++) {
      const el = document.createElement("div");
      el.className = "agentty-line";
      this.live.appendChild(el);
      this.lineEls.push(el);
      this.paintLine(r);
    }
  }

  // First row (from the top) that has content, but never past `last`.
  private firstContentRow(last: number): number {
    for (let r = 0; r <= last; r++) {
      const row = this.grid[r];
      for (let c = 0; c < this.cols; c++)
        if (row[c].ch !== " " || row[c].style !== 0) return r;
    }
    return last;
  }

  // Index of the last row containing any non-blank cell (>= 0). Returns 0 for
  // an all-blank grid so we always have at least one line.
  private lastContentRow(): number {
    for (let r = this.rows - 1; r >= 0; r--) {
      const row = this.grid[r];
      for (let c = 0; c < this.cols; c++)
        if (row[c].ch !== " " || row[c].style !== 0) return r;
    }
    return 0;
  }

  private clearLive(): void {
    for (const row of this.grid)
      for (const cell of row) {
        cell.ch = " ";
        cell.style = 0;
      }
    for (let r = 0; r < this.rows; r++) this.paintLine(r);
  }

  private paintRuns(runs: CellRun[]): void {
    let outside = false;
    for (const run of runs) {
      if (run.row < 0 || run.row >= this.rows) continue;
      const row = this.grid[run.row];
      const chars = Array.from(run.text); // codepoint-aware
      // maya addresses columns by DISPLAY WIDTH: a wide glyph (CJK/emoji)
      // occupies 2 columns but is one codepoint, and the emitter advances the
      // next run's `col` by 2. So we must advance by each char's width, not by
      // codepoint index, or every run after a wide char drifts left and
      // overlaps (the ghosting bug). The trailing half-column gets an empty
      // marker cell so it isn't painted by a later same-row run.
      let col = run.col;
      for (let k = 0; k < chars.length && col < this.cols; k++) {
        const ch = chars[k];
        row[col].ch = ch;
        row[col].style = run.style;
        const wide = charWidth(ch) === 2;
        if (wide && col + 1 < this.cols) {
          // Mark the trailing half so paintLine skips it (the wide glyph itself
          // already renders 2 columns wide in a monospace font).
          row[col + 1].ch = "";
          row[col + 1].style = run.style;
        }
        col += wide ? 2 : 1;
      }
      // Painted a row outside the currently-materialised window (content grew
      // past the bottom, or appeared above the trimmed top) → rebuild.
      if (run.row < this.liveTop || run.row >= this.liveTop + this.lineEls.length)
        outside = true;
    }
    if (outside) {
      this.rebuildLiveDom();
    } else {
      const touched = new Set<number>();
      for (const run of runs)
        if (run.row >= this.liveTop && run.row < this.liveTop + this.lineEls.length)
          touched.add(run.row);
      for (const r of touched) this.paintLine(r);
    }
  }

  // Freeze the top `count` live rows into frozen history, then repaint the live
  // region with the frame's runs. Committed rows scroll off the top into
  // permanent scrollback (maya's home-marker bump).
  private commit(count: number, runs: CellRun[]): void {
    const n = Math.max(0, Math.min(count, this.rows));
    if (n > 0) {
      // Append the top n grid rows (that have content) to frozen history.
      for (let r = 0; r < n; r++) {
        const line = this.renderFrozenLine(r);
        if (line) this.history.appendChild(line);
      }
      // Scroll the live grid up by n; blank the newly-exposed bottom rows.
      this.grid.splice(0, n);
      for (let r = 0; r < n; r++)
        this.grid.push(Array.from({ length: this.cols }, () => ({ ...BLANK })));
    }
    if (runs.length > 0) this.paintRuns(runs);
    // A commit changes the whole live extent; rebuild to be safe + cheap here.
    this.rebuildLiveDom();

    const MAX_HISTORY = 10000;
    while (this.history.childElementCount > MAX_HISTORY)
      this.history.firstElementChild?.remove();
  }

  // Render grid row `r` as a standalone frozen history line.
  private renderFrozenLine(r: number): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "agentty-line agentty-frozen";
    // Reuse the same coalescing paint against a detached element by pointing
    // the line map at it for one paintLine call.
    const saved = this.liveTop;
    const savedEls = this.lineEls;
    this.liveTop = r;
    this.lineEls = [el];
    this.paintLine(r);
    this.lineEls = savedEls;
    this.liveTop = saved;
    return el;
  }

  // ── DOM painting ────────────────────────────────────────────────────────────
  private paintLine(r: number): void {
    const el = this.lineEls[r - this.liveTop];
    if (!el) return;
    const row = this.grid[r];
    // Coalesce adjacent same-style cells into one span (far fewer DOM nodes).
    const frag = document.createDocumentFragment();
    let c = 0;
    while (c < this.cols) {
      const sid = row[c].style;
      let text = "";
      const start = c;
      while (c < this.cols && row[c].style === sid) {
        // Empty string = trailing half of a wide glyph; the glyph itself
        // already spans 2 columns, so append nothing (don't widen the run).
        if (row[c].ch !== "") text += row[c].ch;
        c++;
      }
      // Trailing all-default run: skip if it's just blanks to the EOL.
      if (sid === 0 && c === this.cols && text.trim() === "" && start > 0) break;
      const span = document.createElement("span");
      span.className = "agentty-cell";
      this.applyStyle(span, sid);
      span.textContent = text;
      frag.appendChild(span);
    }
    el.replaceChildren(frag);
  }

  private applyStyle(span: HTMLSpanElement, sid: number): void {
    const s: Style | null = this.decoder.style(sid);
    if (!s) return;
    let fg = colorCss(s.fg);
    let bg = colorCss(s.bg);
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
    let deco = "";
    if (s.attrs & ATTR.UNDERLINE) deco = "underline";
    if (s.attrs & ATTR.STRIKE) deco += (deco ? " " : "") + "line-through";
    if (deco) span.style.textDecoration = deco;
    if (s.attrs & ATTR.CONCEAL) span.style.visibility = "hidden";
  }

  private scrollToBottom(): void {
    // Only autoscroll if the user is already near the bottom (don't yank them
    // back while they're reading scrollback).
    const nearBottom =
      this.root.scrollHeight - this.root.scrollTop - this.root.clientHeight < 40;
    if (nearBottom) this.root.scrollTop = this.root.scrollHeight;
  }

  // ── cell measurement ────────────────────────────────────────────────────────
  private measureCell(): void {
    const probe = document.createElement("span");
    probe.className = "agentty-cell";
    probe.textContent = "M".repeat(10);
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.whiteSpace = "pre";
    this.root.appendChild(probe);
    const r = probe.getBoundingClientRect();
    this.cellW = r.width / 10 || 8;
    this.cellH = r.height || 17;
    probe.remove();
  }

  // ── input ─────────────────────────────────────────────────────────────────────
  private installInput(): void {
    this.root.addEventListener("keydown", (e) => {
      const bytes = keyToBytes(e);
      if (bytes === null) return;
      e.preventDefault();
      vscode.postMessage({ type: "input", data: b64(bytes) });
    });
    this.root.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text");
      if (text) {
        e.preventDefault();
        vscode.postMessage({ type: "input", data: b64(new TextEncoder().encode(text)) });
      }
    });
    this.root.addEventListener("mousedown", () => this.root.focus());
  }

  private installResize(): void {
    const ro = new ResizeObserver(() => this.recomputeSize());
    ro.observe(this.root);
    this.recomputeSize();
  }

  private recomputeSize(): void {
    const w = this.root.clientWidth - 12; // padding
    const h = this.root.clientHeight - 8;
    const cols = Math.max(20, Math.floor(w / this.cellW));
    const rows = Math.max(6, Math.floor(h / this.cellH));
    vscode.postMessage({ type: "resize", cols, rows });
  }

  fatal(text: string): void {
    const el = document.createElement("pre");
    el.className = "agentty-fatal";
    el.textContent = text;
    this.root.appendChild(el);
    this.scrollToBottom();
  }
}

// ── key encoding ──────────────────────────────────────────────────────────────
function keyToBytes(e: KeyboardEvent): Uint8Array | null {
  if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta")
    return null;
  const enc = (s: string) => new TextEncoder().encode(s);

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

  if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
    const code = e.key.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) return new Uint8Array([code - 64]);
    if (e.key === " ") return new Uint8Array([0]);
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1) return enc("\x1b" + e.key);
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) return enc(e.key);
  return null;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// Display width of a single character (grapheme's first code point): 2 for
// East-Asian-wide and emoji, 1 otherwise, 0 for combining marks. Mirrors the
// wcwidth-style logic maya uses to lay out cells, so our column tracking stays
// in lockstep with the emitter. Box-drawing (U+2500..257F) is width 1.
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 1;
  // Combining marks / zero-width.
  if (cp === 0x200b || (cp >= 0x0300 && cp <= 0x036f) || cp === 0xfe0f) return 0;
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, Kangxi
    (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana … CJK symbols
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compat
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK Compat Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji & pictographs
    (cp >= 0x20000 && cp <= 0x3fffd); // CJK Ext B+
  return wide ? 2 : 1;
}

// ── boot ───────────────────────────────────────────────────────────────────────
let renderer: Renderer;
try {
  const rootEl = document.getElementById("agentty-grid");
  if (!rootEl) throw new Error("#agentty-grid missing");
  renderer = new Renderer(rootEl);
  rootEl.focus();
  hostLog("webview booted, renderer ready");
} catch (e) {
  hostLog("WEBVIEW FATAL during boot: " + String(e));
  document.body.innerHTML =
    '<pre style="color:var(--vscode-errorForeground);padding:8px">webview boot error: ' +
    String(e) +
    "</pre>";
}

let dataCount = 0;
window.addEventListener("message", (ev) => {
  const msg = ev.data;
  switch (msg?.type) {
    case "data": {
      const bin = atob(msg.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (dataCount === 0) hostLog(`first data msg: ${bytes.length} bytes`);
      dataCount++;
      renderer?.feed(bytes);
      break;
    }
    case "fatal":
      renderer?.fatal(msg.text);
      break;
    case "exit":
      renderer?.fatal(`\nagentty exited (code ${msg.code}). Run "agentty: Restart Agent".`);
      break;
  }
});

vscode.postMessage({ type: "ready" });
