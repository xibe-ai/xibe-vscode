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
import { charWidth } from "../width";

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

  private cellW = 8;
  private cellH = 17;
  private cursor: Cursor = { row: 0, col: 0, visible: false };
  private stickToBottom = true; // auto-scroll to newest unless user scrolled up
  private resizeTimer: number | undefined;
  private lastSentCols = 0;
  private lastSentRows = 0;

  private fedBytes = 0;
  private fedOps = 0;
  private reports = 0;
  private loggedWR = false;
  private dirtyRows = new Set<number>();
  private blanksDirty = false;
  private paintScheduled = false;
  private scrollReassertPending = false;
  private hiddenFrom = -1; // first row currently display:none'd (trailing blanks)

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
    this.schedulePaint();
  }

  // Batch all DOM writes into ONE animation frame. A burst of grid frames may
  // touch the same rows repeatedly; we only repaint each dirty row ONCE per
  // frame, then hide trailing blanks / render the cursor / scroll a single
  // time. This is the big streaming-perf win — no synchronous DOM thrash per
  // decoded frame.
  private schedulePaint(): void {
    if (this.paintScheduled) return;
    this.paintScheduled = true;
    requestAnimationFrame(() => this.flushPaint());
  }

  private flushPaint(): void {
    this.paintScheduled = false;
    try {
      if (this.dirtyRows.size > 0) {
        // Repaint dirty rows in ascending order (better for layout locality).
        const rows = Array.from(this.dirtyRows).sort((a, b) => a - b);
        this.dirtyRows.clear();
        for (const r of rows) {
          try {
            this.renderLine(r);
          } catch (e) {
            // One bad row must never freeze the whole panel.
            hostLog("renderLine error row=" + r + ": " + String(e));
          }
        }
      }
      if (this.blanksDirty) {
        this.blanksDirty = false;
        this.hideTrailingBlanks();
      }
      this.renderCursor();
      // Scroll SYNCHRONOUSLY here — the DOM writes above are done, so reading
      // scrollHeight now yields the true post-layout height. A second rAF would
      // measure a height that a later flush has already invalidated, which is
      // what let the composer slip below the fold.
      this.scrollToBottomNow();
    } catch (e) {
      // Never let a paint exception escape the rAF and stall rendering.
      hostLog("flushPaint error: " + String(e));
    }
  }

  // Mark a live row for repaint on the next flush.
  private markDirty(r: number): void {
    if (r >= 0 && r < this.lineEls.length) this.dirtyRows.add(r);
  }

  // Draw a block cursor as a class on the target line's cell. Cheap and
  // good enough; a full inline caret can come later.
  private renderCursor(): void {
    for (const el of this.lineEls) el.classList.remove("agentty-hascursor");
    if (!this.cursor.visible) return;
    const el = this.lineEls[this.cursor.row];
    if (!el) return;
    el.classList.add("agentty-hascursor");
    el.style.setProperty("--cursor-col", String(this.cursor.col));
  }

  private apply(op: GridOp): void {
    switch (op.op) {
      case "resize":
        // Resize the live region IN PLACE: keep existing rows, add blank rows
        // on grow / drop bottom rows on shrink. NEVER reallocate — agentty
        // does not re-state surviving content after a resize (there are no
        // commit/full frames), so wiping here is exactly what made the user's
        // message disappear when the reply arrived. This mirrors the Emacs
        // agentty-grid--resize model.
        this.resizeLive(op.cols, op.rows);
        break;
      case "clear":
        this.clearLive();
        break;
      case "full":
        // Full = authoritative live contents. Resize in place if needed, then
        // clear and paint.
        this.resizeLive(op.cols, op.rows);
        this.clearLive();
        this.paintRuns(op.runs, op.widthResolved);
        if (op.cursor) this.cursor = op.cursor;
        break;
      case "diff":
        // Patch only the given rows. Resize in place first if the header
        // dimensions changed (grow before a growth diff; shrink is preserving).
        this.resizeLive(op.cols, op.rows);
        this.paintRuns(op.runs, op.widthResolved);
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
  // The live region is EXACTLY `rows` lines (Emacs agentty-grid model). One
  // <div> per row, 1:1, painted in place. Nothing is ever reallocated on
  // resize — we only add/remove rows at the BOTTOM, preserving all surviving
  // content, because agentty does not re-state survivors after a resize.
  private allocLive(): void {
    this.grid = [];
    this.live.textContent = "";
    this.lineEls = [];
    this.hiddenFrom = -1; // fresh lines: none hidden — re-sync the boundary
    this.growTo(this.rows);
  }

  // Resize in place to cols×rows: preserve existing rows, append blanks on
  // grow, drop bottom rows on shrink. Also truncate line tails on a narrowing
  // width change (survivors past the new width were never overwritten).
  private resizeLive(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return;
    const widthChanged = cols !== this.cols && cols > 0;
    this.cols = cols;
    if (rows > this.rows) {
      this.growTo(rows);
      // growTo is a no-op for rows kept allocated by a prior shrink; ensure any
      // reused row that predates a width change is padded/truncated to the
      // current width, so a later diff writing row[col] (col < cols) can't hit
      // an undefined cell.
      for (let r = this.rows; r < rows; r++) {
        const row = this.grid[r];
        if (!row) continue;
        if (row.length > this.cols) row.length = this.cols;
        while (row.length < this.cols) row.push({ ...BLANK });
      }
      // Newly appended rows are blank AND visible; force a full trailing-blank
      // rescan by resetting the sentinel so hideTrailingBlanks sweeps the whole
      // [newFrom, rows) tail rather than short-circuiting on an unchanged
      // boundary.
      this.hiddenFrom = -1;
    } else if (rows < this.rows) {
      // Shrink the LOGICAL height but KEEP the DOM divs and grid rows allocated
      // (blanked). A thread switch fires Resize-down then Diff-up in quick
      // succession; removing 400+ divs then recreating them on every switch was
      // a large chunk of the boot/switch lag. hideTrailingBlanks (driven by
      // this.rows) already display:none's the now-unused tail, so keeping the
      // divs costs no layout — only their creation, which we now do once.
      for (let r = rows; r < this.grid.length; r++) {
        const row = this.grid[r];
        if (row) for (const cell of row) { cell.ch = " "; cell.style = 0; }
        const el = this.lineEls[r];
        if (el && el.childElementCount) el.replaceChildren();
      }
      this.hiddenFrom = -1; // re-sync boundary against the new shorter height
    }
    this.rows = rows;
    if (widthChanged) {
      // Truncate every surviving line to the new width and repaint.
      for (let r = 0; r < this.rows; r++) {
        if (this.grid[r].length > cols) this.grid[r].length = cols;
        while (this.grid[r].length < cols) this.grid[r].push({ ...BLANK });
        this.markDirty(r);
      }
    }
    this.blanksDirty = true;
  }

  // Append blank rows (with DOM lines) until the grid is `target` tall.
  private growTo(target: number): void {
    while (this.grid.length < target) {
      this.grid.push(Array.from({ length: this.cols }, () => ({ ...BLANK })));
      const el = document.createElement("div");
      el.className = "agentty-line";
      this.live.appendChild(el);
      this.lineEls.push(el);
      // New blank row — no content yet, no need to render until a diff paints.
    }
  }

  private clearLive(): void {
    for (const row of this.grid)
      for (const cell of row) {
        cell.ch = " ";
        cell.style = 0;
      }
    // Wipe the trailing-blank state to match a from-scratch grid. A thread
    // switch fires clear→diff: the hidden rows from the PREVIOUS thread stay
    // display:none'd, and hideTrailingBlanks' incremental toggle can't reliably
    // re-reveal rows the new thread paints into. Unhide everything and reset
    // the boundary so the next hideTrailingBlanks rebuilds it correctly —
    // otherwise the new content sits atop a stale hidden region and the view
    // scrolls to the bottom of a giant blank scrollback.
    if (this.hiddenFrom >= 0) {
      for (let r = this.hiddenFrom; r < this.lineEls.length; r++)
        this.lineEls[r]?.classList.remove("agentty-hidden");
      this.hiddenFrom = -1;
    }
    for (let r = 0; r < this.rows; r++) this.markDirty(r);
    this.blanksDirty = true;
  }

  private paintRuns(runs: CellRun[], widthResolved = false): void {
    if (!this.loggedWR) {
      this.loggedWR = true;
      hostLog(`paintRuns: widthResolved=${widthResolved}`);
    }
    const touched = new Set<number>();
    for (const run of runs) {
      if (run.row < 0 || run.row >= this.rows) continue;
      const row = this.grid[run.row];
      const chars = Array.from(run.text); // codepoint-aware
      let col = run.col;
      if (widthResolved) {
        // maya resolved width on the wire: ONE codepoint == ONE column, with
        // U+0000 marking a wide glyph's trailing column. No wcwidth here —
        // correct layout by construction.
        for (let k = 0; k < chars.length && col < this.cols; k++, col++) {
          const ch = chars[k];
          if (ch.codePointAt(0) === 0) {
            row[col].ch = ""; // wide-glyph continuation; render nothing
          } else {
            row[col].ch = ch;
          }
          row[col].style = run.style;
        }
        touched.add(run.row);
        continue;
      }
      // Fallback (older maya / width not resolved): advance by display width,
      // handling zero-width combining marks and wide glyphs ourselves.
      for (let k = 0; k < chars.length && col <= this.cols; k++) {
        const ch = chars[k];
        const wch = charWidth(ch);
        if (wch === 0) {
          const prev = col - 1;
          if (prev >= 0 && prev < this.cols) row[prev].ch += ch;
          continue;
        }
        if (col >= this.cols) break;
        row[col].ch = ch;
        row[col].style = run.style;
        if (wch === 2 && col + 1 < this.cols) {
          row[col + 1].ch = "";
          row[col + 1].style = run.style;
        }
        col += wch;
      }
      touched.add(run.row);
    }
    for (const r of touched) this.markDirty(r);
    this.blanksDirty = true;
  }

  // Collapse ONLY the run of trailing all-blank lines (below the last content
  // row) so scrollHeight ends at real content — otherwise scroll-to-bottom
  // lands on empty rows and the composer/status appear pushed up. Leading and
  // interior blank lines are left alone (they're meaningful spacing).
  //
  // SELF-CORRECTING: rather than trust `hiddenFrom` as the sole record of which
  // rows carry `.agentty-hidden`, we reconcile against each element's ACTUAL
  // class. Resize churn (a thread switch fires Resize-down → Diff-up, shrinking
  // then regrowing the live region) re-indexes / recreates line divs and can
  // leave rows painted with new content but still display:none from the old
  // thread's boundary — which is exactly the "content at top, giant blank below,
  // scrolled to the bottom of nothing" wedge. Reconciling by real class state
  // makes that impossible while staying O(changed) in the steady case.
  private hideTrailingBlanks(): void {
    let last = this.rows - 1;
    while (last >= 0 && this.rowIsBlank(last)) last--;
    const newFrom = last + 1; // rows >= newFrom must be hidden; rows < it shown
    // Span that could be inconsistent: everything between the old boundary and
    // the new one, clamped to the live grid. Using the sentinel-normalised old
    // boundary keeps the common case (boundary nudges by a row) cheap, but the
    // per-row class check below is what guarantees correctness even when the
    // boundary jumped because of a resize.
    const oldFrom = this.hiddenFrom < 0 ? 0 : this.hiddenFrom;
    const lo = Math.max(0, Math.min(newFrom, oldFrom));
    const hi = this.lineEls.length; // reconcile the whole tail, not just [lo,old)
    for (let r = lo; r < hi; r++) {
      const el = this.lineEls[r];
      if (!el) continue;
      const shouldHide = r >= newFrom;
      const isHidden = el.classList.contains("agentty-hidden");
      if (shouldHide && !isHidden) el.classList.add("agentty-hidden");
      else if (!shouldHide && isHidden) el.classList.remove("agentty-hidden");
    }
    this.hiddenFrom = newFrom;
  }

  private rowIsBlank(r: number): boolean {
    const row = this.grid[r];
    if (!row) return true;
    for (let c = 0; c < row.length; c++)
      if (row[c].ch !== " " && row[c].ch !== "") return false;
    return true;
  }

  // Freeze the top `count` live rows into frozen history, then repaint the live
  // region with the frame's runs. Committed rows scroll off the top into
  // permanent scrollback (maya's home-marker bump).
  private commit(count: number, runs: CellRun[]): void {
    const n = Math.max(0, Math.min(count, this.rows));
    if (n > 0) {
      // Freeze the top n live rows into permanent history (home-marker bump):
      // move their content to the history container and drop them from live.
      for (let r = 0; r < n; r++)
        this.history.appendChild(this.renderFrozenLine(r));
      for (let r = 0; r < n; r++) this.lineEls[r].remove();
      this.lineEls.splice(0, n);
      this.grid.splice(0, n);
      this.rows -= n; // live region shrank by n
      // The top n rows were removed; the trailing-blank boundary shifts up too.
      if (this.hiddenFrom >= 0) this.hiddenFrom = Math.max(0, this.hiddenFrom - n);
      // Repaint the remaining live lines (their row indices shifted up by n).
      for (let r = 0; r < this.rows; r++) this.markDirty(r);
    }
    if (runs.length > 0) this.paintRuns(runs);
    this.blanksDirty = true;

    const MAX_HISTORY = 10000;
    while (this.history.childElementCount > MAX_HISTORY)
      this.history.firstElementChild?.remove();
  }

  // Render grid row `r` as a standalone frozen history line (coalesced spans).
  private renderFrozenLine(r: number): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "agentty-line agentty-frozen";
    const row = this.grid[r];
    let c = 0;
    while (c < this.cols) {
      const sid = row[c].style;
      let text = "";
      while (c < this.cols && row[c].style === sid) {
        if (row[c].ch !== "") text += row[c].ch;
        c++;
      }
      const span = document.createElement("span");
      span.className = "agentty-cell";
      this.applyStyle(span, sid);
      span.textContent = text;
      el.appendChild(span);
    }
    return el;
  }

  // ── DOM painting ────────────────────────────────────────────────────────────
  // Actually write row `r`'s DOM (called from the batched flush). Prefer
  // markDirty(r) from paint paths so this runs at most once per frame.
  private renderLine(r: number): void {
    const el = this.lineEls[r];
    if (!el) return;
    const row = this.grid[r];
    // Build spans. A browser renders emoji/box-drawing/CJK at their NATURAL
    // pixel width, which rarely equals the 1ch/2ch the grid model assigns — so
    // we can't just concatenate glyphs and trust the font (that drift is what
    // pushed the composer border off-screen). Instead we PIN width per span:
    //   • a span of narrow (width-1) cells is coalesced and sized width:Nch;
    //   • each wide glyph (its trailing column is an empty "" cell) becomes its
    //     own inline-block sized to exactly 2ch.
    // With width-resolved frames the empty "" cell tells us precisely where the
    // wide glyphs are.
    const frag = document.createDocumentFragment();
    let c = 0;
    while (c < this.cols) {
      const sid = row[c].style;
      // A wide glyph = a non-empty cell immediately followed by an empty ""
      // cell (the continuation). Emit it as a 2ch inline-block.
      const isWide =
        row[c].ch !== "" &&
        c + 1 < this.cols &&
        row[c + 1].ch === "" &&
        row[c + 1].style === sid;
      if (isWide) {
        const span = document.createElement("span");
        span.className = "agentty-cell agentty-wide";
        this.applyStyle(span, sid);
        span.textContent = row[c].ch;
        frag.appendChild(span);
        c += 2;
        continue;
      }
      // Coalesce a run of same-style NARROW cells (skip empty continuation
      // cells defensively).
      let text = "";
      let ncols = 0;
      const start = c;
      while (c < this.cols && row[c].style === sid) {
        // Stop the narrow run if we hit a wide glyph so it gets its own span.
        const nextWide =
          row[c].ch !== "" &&
          c + 1 < this.cols &&
          row[c + 1].ch === "" &&
          row[c + 1].style === sid;
        if (nextWide && c > start) break;
        if (nextWide) break; // (start==c handled by the isWide branch next loop)
        if (row[c].ch !== "") text += row[c].ch;
        ncols++;
        c++;
      }
      if (ncols === 0) {
        c++; // safety: never stall
        continue;
      }
      // Trailing all-default blank run to EOL: skip (keeps the line short).
      if (sid === 0 && c === this.cols && text.trim() === "" && start > 0) break;
      const span = document.createElement("span");
      span.className = "agentty-cell";
      // Pin the span to EXACTLY ncols columns. Box-drawing/symbol glyphs can
      // render wider than 1ch in the browser font and, accumulated across a
      // row, push the right border off-screen. inline-block + width:Nch forces
      // the run to occupy exactly its column span regardless of glyph metrics.
      span.style.width = ncols + "ch";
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
    // Deferred variant for callers outside the paint flush (resize, fatal):
    // schedule a flush which scrolls synchronously after layout.
    this.schedulePaint();
  }

  // Synchronous scroll to the newest content. Call only after the DOM for this
  // frame is written (inside flushPaint) so scrollHeight is accurate.
  private scrollToBottomNow(): void {
    if (!this.stickToBottom) return;
    this.root.scrollTop = this.root.scrollHeight;
    // One more on the next frame catches any late layout (fonts finishing,
    // a freshly-grown surface): reading scrollHeight here can occasionally
    // precede the browser's final reflow, which is the "sometimes" the
    // composer slipped below. The re-assert is a no-op when already settled.
    // Guard so a burst of flushes (boot / streaming) schedules at most ONE
    // pending re-assert instead of one per flush — each re-assert forces a
    // layout read, so 80 of them per boot was pure reflow overhead.
    if (this.scrollReassertPending) return;
    this.scrollReassertPending = true;
    requestAnimationFrame(() => {
      this.scrollReassertPending = false;
      if (this.stickToBottom) this.root.scrollTop = this.root.scrollHeight;
    });
  }

  // ── cell measurement ────────────────────────────────────────────────────────
  private measureCell(): void {
    const probe = document.createElement("div");
    probe.className = "agentty-line";
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.left = "-9999px";
    const span = document.createElement("span");
    span.className = "agentty-cell";
    span.style.width = ""; // natural width for measurement
    span.style.whiteSpace = "pre";
    span.textContent = "MMMMMMMMMM"; // 10 cells
    probe.appendChild(span);
    this.root.appendChild(probe);
    const cw = span.getBoundingClientRect().width / 10;
    const ch = probe.getBoundingClientRect().height;
    if (cw > 0) this.cellW = cw;
    if (ch > 0) this.cellH = ch;
    probe.remove();
  }

  // ── input ─────────────────────────────────────────────────────────────────────

  // Send text to agentty as a BRACKETED PASTE. agentty (via maya) enables
  // bracketed-paste mode, so wrapping in ESC[200~ … ESC[201~ makes it treat a
  // multi-line paste as one atomic insertion instead of a run of Enter key
  // presses that would submit the composer early. \r\n is normalised to \r
  // (the byte the composer expects for newlines inside a paste).
  private sendPaste(text: string): void {
    const body = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
    const wrapped = "\x1b[200~" + body + "\x1b[201~";
    vscode.postMessage({
      type: "input",
      data: b64(new TextEncoder().encode(wrapped)),
    });
  }

  private installInput(): void {
    // Capture keydown at the root. keydown (not keypress) so we get every key
    // incl. Escape, Tab, arrows, F-keys, and control combos. We preventDefault
    // AND stopPropagation for keys we handle so VS Code's own keybindings
    // (Escape closing widgets, Ctrl/Cmd shortcuts) don't also fire and steal
    // the keystroke from agentty.
    this.root.addEventListener(
      "keydown",
      (e) => {
        // During IME composition the browser fires keydown with keyCode 229;
        // let compositionend deliver the final text instead (avoids double
        // input).
        if (e.isComposing || e.keyCode === 229) return;

        // Terminal-standard copy: if there's a text selection and the user
        // presses Ctrl/Cmd+C, COPY it — don't send ^C (which quits agentty).
        // With NO selection, Ctrl+C falls through to keyToBytes → 0x03 (SIGINT).
        const key = e.key.toLowerCase();
        const sel = window.getSelection();
        const hasSelection = !!sel && sel.toString().length > 0;
        if ((e.ctrlKey || e.metaKey) && key === "c" && hasSelection) {
          e.preventDefault();
          e.stopPropagation();
          const text = sel!.toString();
          // Use the async clipboard API; fall back to postMessage so the host
          // can copy if the webview clipboard is blocked.
          navigator.clipboard?.writeText(text).catch(() => {
            vscode.postMessage({ type: "copy", text });
          });
          return;
        }
        // Cmd/Ctrl+V paste. Don't rely on the browser firing a `paste` event
        // — in a VS Code webview the grid div is not editable, VS Code binds
        // Ctrl+V itself, and the passive `paste` event frequently never fires,
        // so the keystroke was being dropped entirely. Actively pull the
        // clipboard here instead.
        //
        // agentty treats plain Ctrl+V two ways: bracketed-paste text (what a
        // terminal's paste action sends) inserts text, while raw 0x16 triggers
        // IMAGE paste (agentty then reads the clipboard image via host tools).
        // So: clipboard has text → send it bracketed; clipboard has no text
        // (an image, most likely) → send raw ^V so image paste fires. The host
        // requestPaste fallback covers a sandboxed navigator.clipboard.
        if ((e.ctrlKey || e.metaKey) && key === "v" && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          const nav = navigator as Navigator & {
            clipboard?: { readText?: () => Promise<string> };
          };
          if (nav.clipboard?.readText) {
            nav.clipboard
              .readText()
              .then((text) => {
                if (text) this.sendPaste(text);
                else vscode.postMessage({ type: "requestPaste" });
              })
              .catch(() => vscode.postMessage({ type: "requestPaste" }));
          } else {
            vscode.postMessage({ type: "requestPaste" });
          }
          return;
        }

        const bytes = keyToBytes(e);
        if (bytes === null) return; // a key we don't translate: let it bubble
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: "input", data: b64(bytes) });
      },
      true // capture phase: claim the key before anything else in the webview
    );

    // IME / composed input (dead keys, CJK, accents): the browser fires
    // `input`/`compositionend`, not a clean keydown. Forward composed text.
    this.root.addEventListener("compositionend", (e) => {
      const text = (e as CompositionEvent).data;
      if (text) {
        vscode.postMessage({
          type: "input",
          data: b64(new TextEncoder().encode(text)),
        });
      }
    });

    this.root.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text");
      if (text) {
        e.preventDefault();
        e.stopPropagation();
        this.sendPaste(text);
      }
    });
    this.root.addEventListener("mousedown", () => this.root.focus());

    // Focus state drives the cursor style (solid block when focused, hollow
    // when not — the terminal convention).
    this.root.addEventListener("focus", () => {
      this.root.classList.add("agentty-focused");
    });
    this.root.addEventListener("blur", () => {
      this.root.classList.remove("agentty-focused");
    });

    // Stick-to-bottom is intent-based and robust against our own programmatic
    // scrolls. A real user scroll UP (wheel, drag, PageUp) detaches so they can
    // read history; returning to (near) the bottom re-attaches. We DON'T flip
    // state from the generic scroll event alone (our own scrollTop writes fire
    // it too) — instead we detach on explicit user-up gestures and re-attach
    // whenever the scroll position is genuinely at the bottom.
    this.root.addEventListener(
      "wheel",
      (e) => {
        if (e.deltaY < 0) this.stickToBottom = false; // scrolling up
      },
      { passive: true }
    );
    this.root.addEventListener("scroll", () => {
      const dist =
        this.root.scrollHeight - this.root.scrollTop - this.root.clientHeight;
      // At the bottom (within a line) → (re)attach. This also re-attaches after
      // the user scrolls back down manually.
      if (dist <= this.cellH + 2) this.stickToBottom = true;
    });
  }

  private installResize(): void {
    const ro = new ResizeObserver(() => this.scheduleResize());
    ro.observe(this.root);
    // The webview often has zero/near-zero size on the first frame (the iframe
    // hasn't been laid out yet), which would spawn agentty at a 6-row viewport.
    // Poll briefly until we get real dimensions, then rely on the observer.
    this.recomputeSize();
    let tries = 0;
    const settle = () => {
      tries++;
      const changed = this.recomputeSize();
      if (!changed && this.root.clientHeight < 40 && tries < 40) {
        setTimeout(settle, 50); // up to ~2s waiting for real layout
      }
    };
    setTimeout(settle, 50);
  }

  // Debounce resize: dragging the panel edge fires the ResizeObserver rapidly,
  // and each pty resize makes agentty re-lay-out its whole surface. Wait for
  // the drag to settle, then send once.
  private scheduleResize(): void {
    if (this.resizeTimer !== undefined) clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = undefined;
      this.recomputeSize();
    }, 60);
  }

  // Returns true if a resize was actually sent (dimensions changed).
  private recomputeSize(): boolean {
    // Re-measure the cell in case the font/zoom changed.
    this.measureCell();
    const w = this.root.clientWidth - 12; // padding
    const h = this.root.clientHeight - 8;
    // Ignore a not-yet-laid-out webview: spawning agentty at a 1-row viewport
    // squishes everything invisibly. Wait for real height.
    if (h < 20 || w < 20) return false;
    // Floor the column count so agentty always has room for its logo + core UI
    // (~52 cols). If the panel is narrower than that, we render at the floor
    // and let the surface scroll horizontally rather than wrap/clip the logo.
    const MIN_COLS = 54;
    const fitCols = Math.floor(w / this.cellW);
    const cols = Math.max(MIN_COLS, fitCols);
    const rows = Math.max(10, Math.floor(h / this.cellH));
    if (cols === this.lastSentCols && rows === this.lastSentRows) return false;
    this.lastSentCols = cols;
    this.lastSentRows = rows;
    vscode.postMessage({ type: "resize", cols, rows });
    return true;
  }

  fatal(text: string): void {
    const el = document.createElement("pre");
    el.className = "agentty-fatal";
    el.textContent = text;
    this.root.appendChild(el);
    this.scrollToBottom();
  }

  // agentty exited. Show a clear notice with a clickable Restart button that
  // asks the extension host to respawn.
  exited(code: number): void {
    const box = document.createElement("div");
    box.className = "agentty-exit";
    const msg = document.createElement("div");
    msg.textContent =
      code === 0
        ? "agentty exited."
        : `agentty exited (code ${code}).`;
    const btn = document.createElement("button");
    btn.className = "agentty-restart-btn";
    btn.textContent = "Restart agent";
    btn.addEventListener("click", () => {
      box.remove();
      vscode.postMessage({ type: "restart" });
    });
    box.append(msg, btn);
    this.root.appendChild(box);
    this.scrollToBottom();
  }

  // agentty binary wasn't found. Show a friendly setup card with actions.
  missing(bin: string, configured: boolean): void {
    this.root.replaceChildren();
    const box = document.createElement("div");
    box.className = "agentty-setup";

    const h = document.createElement("div");
    h.className = "agentty-setup-title";
    h.textContent = "agentty isn’t installed";

    const p = document.createElement("div");
    p.className = "agentty-setup-body";
    p.textContent = configured
      ? `The configured binary “${bin}” wasn’t found. Download the latest, fix the path, or install agentty.`
      : `Couldn’t find “agentty”. Download the latest prebuilt for your platform, or point the extension at an existing binary.`;

    const actions = document.createElement("div");
    actions.className = "agentty-setup-actions";
    const mkBtn = (label: string, action: string, primary = false) => {
      const b = document.createElement("button");
      b.className =
        "agentty-restart-btn" + (primary ? "" : " agentty-btn-secondary");
      b.textContent = label;
      b.addEventListener("click", () => vscode.postMessage({ type: action }));
      return b;
    };
    actions.append(
      mkBtn("Download latest", "download", true),
      mkBtn("Locate binary…", "locateBinary"),
      mkBtn("Install instructions", "openInstall"),
      mkBtn("Open settings", "openSettings"),
      mkBtn("Retry", "restart")
    );

    const hint = document.createElement("pre");
    hint.className = "agentty-setup-hint";
    hint.textContent =
      "# quick install (Linux/macOS):\n" +
      "curl -fsSL https://raw.githubusercontent.com/1ay1/agentty/master/install.sh | sh";

    box.append(h, p, actions, hint);
    this.root.appendChild(box);
  }
}

// ── key encoding ──────────────────────────────────────────────────────────────
function keyToBytes(e: KeyboardEvent): Uint8Array | null {
  if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta")
    return null;
  const enc = (s: string) => new TextEncoder().encode(s);

  // xterm modifier parameter for CSI sequences: 1 + bitfield(shift=1,alt=2,ctrl=4).
  const mod =
    1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);

  // Arrows / Home / End: CSI with an optional modifier parameter. agentty uses
  // Ctrl-Arrow (cycle) and Shift-Arrow, so these MUST carry the modifier.
  const csiFinal: Record<string, string> = {
    ArrowUp: "A",
    ArrowDown: "B",
    ArrowRight: "C",
    ArrowLeft: "D",
    Home: "H",
    End: "F",
  };
  if (csiFinal[e.key] !== undefined) {
    const f = csiFinal[e.key];
    return enc(mod > 1 ? `\x1b[1;${mod}${f}` : `\x1b[${f}`);
  }

  // Tilde-style keys: CSI <n> ; <mod> ~
  const tilde: Record<string, number> = {
    Insert: 2,
    Delete: 3,
    PageUp: 5,
    PageDown: 6,
    F1: 11,
    F2: 12,
    F3: 13,
    F4: 14,
    F5: 15,
    F6: 17,
    F7: 18,
    F8: 19,
    F9: 20,
    F10: 21,
    F11: 23,
    F12: 24,
  };
  // F1..F4 have a classic SS3 form (ESC O P..S) with no modifier.
  const ss3: Record<string, string> = { F1: "P", F2: "Q", F3: "R", F4: "S" };
  if (tilde[e.key] !== undefined) {
    if (mod === 1 && ss3[e.key]) return enc("\x1bO" + ss3[e.key]);
    const n = tilde[e.key];
    return enc(mod > 1 ? `\x1b[${n};${mod}~` : `\x1b[${n}~`);
  }

  // Named single-byte keys.
  const named: Record<string, string> = {
    Enter: "\r",
    Backspace: "\x7f",
    Escape: "\x1b",
  };
  if (named[e.key] !== undefined) return enc(named[e.key]);

  // Tab / Shift-Tab (agentty: S-Tab cycles profile).
  if (e.key === "Tab") return enc(e.shiftKey ? "\x1b[Z" : "\t");

  // Ctrl+letter → control byte (^A..^_). Also Ctrl+Space → NUL.
  if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
    const up = e.key.toUpperCase().charCodeAt(0);
    if (up >= 64 && up <= 95) return new Uint8Array([up - 64]);
    if (e.key === " ") return new Uint8Array([0]);
    // Common control punctuation.
    if (e.key === "/") return new Uint8Array([31]); // ^/  (agentty: models)
  }

  // Alt+char → ESC prefix (Meta).
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1)
    return enc("\x1b" + e.key);

  // Printable character (multi-byte codepoints included).
  if ([...e.key].length === 1 && !e.ctrlKey && !e.metaKey) return enc(e.key);
  return null;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// Display width of a single character (grapheme's first code point): 2 for
// ── boot ──────────────────────────────────────────────────────────────────────
let renderer: Renderer;
try {
  const rootEl = document.getElementById("agentty-grid");
  if (!rootEl) throw new Error("#agentty-grid missing");
  renderer = new Renderer(rootEl);
  rootEl.focus();
  // Keep the grid focused so keys always reach agentty: refocus when the
  // window/webview regains focus or the user clicks anywhere in the panel.
  window.addEventListener("focus", () => rootEl.focus());
  document.addEventListener("click", () => {
    if (document.activeElement !== rootEl) rootEl.focus();
  });
  hostLog("webview booted, renderer ready");
} catch (e) {
  hostLog("WEBVIEW FATAL during boot: " + String(e));
  document.body.innerHTML =
    '<pre style="color:var(--vscode-errorForeground);padding:8px">agentty webview failed to start: ' +
    String(e) +
    "\n\nReload the window (Developer: Reload Window) to retry.</pre>";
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
    case "missing":
      renderer?.missing(msg.bin, msg.configured);
      break;
    case "exit":
      renderer?.exited(msg.code);
      break;
  }
});

vscode.postMessage({ type: "ready" });
