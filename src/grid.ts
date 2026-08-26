// grid.ts — decoder for agentty/maya's BINARY GRID protocol (v2).
//
// A complete, byte-exact TypeScript port of maya::render::grid_emit
// (maya/src/render/grid_emit.cpp). When agentty runs with AGENTTY_HOST=vscode
// it emits this protocol instead of ANSI, so we paint cells natively.
//
// ─── Wire framing ───────────────────────────────────────────────────────────
//   Each frame is wrapped in an APC envelope, LENGTH-PREFIXED so the binary
//   payload (which may contain the ESC \ terminator, NUL, anything) is
//   self-delimiting across arbitrary pty chunk boundaries:
//
//       ESC _ G  <u32 payload_len LE>  <payload[len]>  ESC \
//       0x1b 0x5f 'G'                                   0x1b 0x5c
//
//   A private OSC 5379 (file-open hint for follow-along) also rides the stream:
//       ESC ] 5379 ; agentty ; <json>  ST      (ST = ESC \ or BEL)
//
// ─── Frame payload ──────────────────────────────────────────────────────────
//   Header (10 bytes):
//       u8  version   = 2
//       u8  frameType   0=Diff 1=Full 2=Resize 3=Cursor 4=Clear 5=Bell 6=Commit
//       u8  flags       bit0 = style table present, bit1 = cursor block present
//       u8  reserved  = 0
//       u16 cols
//       u16 rows        (Commit: this field carries the COMMIT COUNT, not a height)
//       u16 baseRow     absolute scrollback row that this frame's row 0 maps to
//
//   Style table (only if flags bit0):
//       u16 nstyles
//       nstyles × { u16 id, color fg, color bg, u16 attrs }
//         color = u8 kind then:
//           0 Default → (no bytes)
//           1 Named16 → u8 idx (0..15)
//           2 Indexed → u8 idx (0..255)
//           3 Rgb     → u8 r, u8 g, u8 b
//
//   Cell runs (present for Diff/Full/Commit-with-rows; absent for header-only):
//       u16 nruns
//       nruns × { u16 row, u16 col, u16 len (CODEPOINTS), u16 styleId, utf8[…] }
//         `len` counts codepoints; the run's byte span is found by walking
//         `len` UTF-8 sequences. Text is always well-formed UTF-8 (the emitter
//         sanitises NUL→space and bad code points→U+FFFD).
//
//   Cursor block (only if flags bit1, at the very end):
//       u16 row, u16 col, u8 visible

export type GColor =
  | { kind: 0 } // default / inherit
  | { kind: 1; idx: number } // named 16-color
  | { kind: 2; idx: number } // indexed 256
  | { kind: 3; r: number; g: number; b: number }; // rgb

export const ATTR = {
  BOLD: 1 << 0,
  DIM: 1 << 1,
  ITALIC: 1 << 2,
  UNDERLINE: 1 << 3,
  STRIKE: 1 << 4,
  INVERSE: 1 << 5,
  CONCEAL: 1 << 6,
} as const;

export interface Style {
  fg: GColor;
  bg: GColor;
  attrs: number;
}

export interface CellRun {
  row: number; // home-relative row (0 = top of the live region for this frame)
  col: number;
  text: string; // already-decoded UTF-8
  cps: number; // codepoint count (== visible columns, wide glyphs counted once)
  style: number; // style id → look up via GridDecoder.style(id)
}

export interface Cursor {
  row: number;
  col: number;
  visible: boolean;
}

export const FrameType = {
  Diff: 0,
  Full: 1,
  Resize: 2,
  Cursor: 3,
  Clear: 4,
  Bell: 5,
  Commit: 6,
} as const;

/** One decoded operation for the renderer to replay. */
export type GridOp =
  // Paint runs into the live region. `full` clears the live region first.
  | {
      op: "diff" | "full";
      cols: number;
      rows: number;
      baseRow: number;
      runs: CellRun[];
      cursor?: Cursor;
      widthResolved: boolean;
    }
  // Freeze the top `count` live rows into scrollback history. `runs` (if any)
  // repaint the live region in the same frame.
  | { op: "commit"; count: number; baseRow: number; runs: CellRun[] }
  // The live region's dimensions changed.
  | { op: "resize"; cols: number; rows: number }
  // Move the cursor only.
  | { op: "cursor"; cursor: Cursor }
  // Clear the live region.
  | { op: "clear" }
  // Visual/audible bell.
  | { op: "bell" }
  // Follow-along file hint (OSC 5379 JSON payload).
  | { op: "osc"; json: string };

const ESC = 0x1b;
// ESC _ G  — APC grid-frame intro.
const APC_G = [0x1b, 0x5f, 0x47];
// ESC ] 5379 ;  — private file-open hint.
const OSC5379 = [0x1b, 0x5d, 0x35, 0x33, 0x37, 0x39, 0x3b];

const MAX_STYLES = 4096;
const PROTO_VER = 2;
// A real grid frame is at most a few hundred KB (a full 500x200 repaint). Cap
// the declared length far above that but well below "buffer forever": a length
// beyond this is a corrupt/desynced marker, so we skip it and resync.
const MAX_FRAME_LEN = 8 * 1024 * 1024;
// If a buffered partial frame exceeds this without completing, the stream is
// desynced — drop the tail and resync rather than growing memory unbounded.
const MAX_TAIL = 16 * 1024 * 1024;

/**
 * Stateful decoder. Feed raw pty bytes; get back GridOps. The style table is
 * interned across frames (ids persist for the session). Partial frames split
 * across reads are buffered until complete, so it's safe on any chunk boundary.
 */
export class GridDecoder {
  private styles = new Map<number, Style>();
  private tail = new Uint8Array(0); // buffered bytes of an incomplete frame
  private td = new TextDecoder("utf-8", { fatal: false });

  /** Feed a chunk of pty output; returns the ops it completes. */
  feed(chunk: Uint8Array): GridOp[] {
    // Guard against an unbounded tail: if a partial frame never completes
    // (desynced stream), drop it and resync from the new chunk rather than
    // growing memory forever and wedging all future decoding.
    if (this.tail.length + chunk.length > MAX_TAIL) {
      this.tail = EMPTY;
    }
    const buf =
      this.tail.length === 0 ? chunk : concat(this.tail, chunk);
    this.tail = EMPTY;

    const ops: GridOp[] = [];
    const n = buf.length;
    let i = 0;

    while (i < n) {
      if (buf[i] !== ESC) {
        i++;
        continue;
      }
      if (i + 1 >= n) {
        this.tail = buf.slice(i);
        return ops;
      }
      const c1 = buf[i + 1];

      // ── APC grid frame ──────────────────────────────────────────────────
      if (c1 === 0x5f /* '_' */) {
        if (i + APC_G.length > n) {
          this.tail = buf.slice(i);
          return ops;
        }
        if (buf[i + 2] !== 0x47 /* 'G' */) {
          i += 2; // ESC _ but not our 'G' marker — skip and keep scanning
          continue;
        }
        if (i + 7 > n) {
          this.tail = buf.slice(i);
          return ops;
        }
        const len =
          (buf[i + 3] |
            (buf[i + 4] << 8) |
            (buf[i + 5] << 16) |
            (buf[i + 6] << 24)) >>>
          0;
        // Sanity cap: a real grid frame is at most a few hundred KB. A wildly
        // large length means a corrupt/desynced 'ESC _ G' (e.g. those bytes
        // appeared inside binary data we mis-scanned). Buffering for it would
        // wedge the decoder forever, so skip this marker and resync.
        if (len > MAX_FRAME_LEN) {
          i += 3; // past 'ESC _ G'; keep scanning for the next real frame
          continue;
        }
        const bodyStart = i + 7;
        const frameEnd = bodyStart + len + 2; // + trailing ESC \
        if (frameEnd > n) {
          this.tail = buf.slice(i);
          return ops;
        }
        const op = this.parseFrame(buf.subarray(bodyStart, bodyStart + len));
        if (op) ops.push(op);
        i = frameEnd;
        continue;
      }

      // ── OSC 5379 file hint ──────────────────────────────────────────────
      if (c1 === 0x5d /* ']' */ && startsWith(buf, i, OSC5379)) {
        const end = findOscEnd(buf, i + OSC5379.length);
        if (end === null) {
          this.tail = buf.slice(i);
          return ops;
        }
        const raw = this.td.decode(buf.subarray(i + OSC5379.length, end.body));
        // raw = "agentty;<json>" — strip the "agentty;" prefix.
        const semi = raw.indexOf(";");
        ops.push({ op: "osc", json: semi >= 0 ? raw.slice(semi + 1) : raw });
        i = end.next;
        continue;
      }

      // Any other ESC sequence: skip the ESC and continue.
      i++;
    }
    return ops;
  }

  /** Interned style by id, or null. */
  style(id: number): Style | null {
    return this.styles.get(id) ?? null;
  }

  // ── frame body parser ──────────────────────────────────────────────────────
  private parseFrame(body: Uint8Array): GridOp | null {
    const n = body.length;
    if (n < 10) return null;
    let p = 0;

    const u8 = () => body[p++];
    const u16 = () => {
      const v = body[p] | (body[p + 1] << 8);
      p += 2;
      return v;
    };
    const color = (): GColor => {
      const kind = u8();
      if (kind === 1) return { kind: 1, idx: u8() };
      if (kind === 2) return { kind: 2, idx: u8() };
      if (kind === 3) return { kind: 3, r: u8(), g: u8(), b: u8() };
      return { kind: 0 };
    };

    const version = u8();
    if (version !== PROTO_VER) return null;
    const ftype = u8();
    const flags = u8();
    u8(); // reserved
    const cols = u16();
    const rows = u16();
    const baseRow = u16();
    const hasStyles = (flags & 1) !== 0;
    const hasCursor = (flags & 2) !== 0;
    const widthResolved = (flags & 8) !== 0;

    // Style table.
    if (hasStyles) {
      const nstyles = u16();
      for (let s = 0; s < nstyles && p + 2 <= n; s++) {
        const id = u16();
        const fg = color();
        const bg = color();
        const attrs = u16();
        if (id < MAX_STYLES) this.styles.set(id, { fg, bg, attrs });
      }
    }

    // Header-only frame types carry nruns=0 but still write it, so we read runs
    // uniformly below and let the type decide the op. Resize/Cursor/Clear/Bell.
    if (ftype === FrameType.Resize) return { op: "resize", cols, rows };
    if (ftype === FrameType.Clear) return { op: "clear" };
    if (ftype === FrameType.Bell) return { op: "bell" };

    // Runs (Diff / Full / Commit-with-rows; also present as nruns=0 for the
    // header-only Cursor frame, which we handle after reading them).
    const runs: CellRun[] = [];
    if (p + 2 <= n) {
      const nruns = u16();
      for (let r = 0; r < nruns; r++) {
        if (p + 8 > n) break;
        const row = u16();
        const col = u16();
        const cps = u16();
        const style = u16();
        const start = p;
        let seen = 0;
        while (seen < cps && p < n) {
          const b = body[p];
          let sz = 1;
          if (b >= 0xf0) sz = 4;
          else if (b >= 0xe0) sz = 3;
          else if (b >= 0xc0) sz = 2;
          // Validate continuations so a bad byte can't desync into the next run.
          if (sz > 1) {
            if (p + sz > n) sz = 1;
            else
              for (let k = 1; k < sz; k++)
                if ((body[p + k] & 0xc0) !== 0x80) {
                  sz = 1;
                  break;
                }
          }
          p += sz;
          seen++;
        }
        runs.push({
          row,
          col,
          cps,
          style,
          text: this.td.decode(body.subarray(start, p)),
        });
      }
    }

    // Optional cursor block at the very end.
    let cursor: Cursor | undefined;
    if (hasCursor && p + 5 <= n) {
      const crow = u16();
      const ccol = u16();
      const cvis = u8();
      cursor = { row: crow, col: ccol, visible: cvis !== 0 };
    }

    switch (ftype) {
      case FrameType.Cursor:
        return cursor ? { op: "cursor", cursor } : null;
      case FrameType.Commit:
        // `rows` header field carries the COMMIT COUNT for commit frames.
        return { op: "commit", count: rows, baseRow, runs };
      case FrameType.Full:
        return { op: "full", cols, rows, baseRow, runs, cursor, widthResolved };
      case FrameType.Diff:
      default:
        return { op: "diff", cols, rows, baseRow, runs, cursor, widthResolved };
    }
  }
}

// ── byte helpers ──────────────────────────────────────────────────────────────
const EMPTY = new Uint8Array(0);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function startsWith(buf: Uint8Array, at: number, sig: number[]): boolean {
  if (at + sig.length > buf.length) {
    // Prefix match against a short tail → treat as "maybe", let caller buffer.
    for (let k = 0; k < buf.length - at; k++)
      if (buf[at + k] !== sig[k]) return false;
    return true;
  }
  for (let k = 0; k < sig.length; k++) if (buf[at + k] !== sig[k]) return false;
  return true;
}

/** ST-terminated OSC end: BEL or ESC \. Returns byte offsets or null. */
function findOscEnd(
  buf: Uint8Array,
  from: number
): { body: number; next: number } | null {
  for (let j = from; j < buf.length; j++) {
    if (buf[j] === 0x07) return { body: j, next: j + 1 };
    if (buf[j] === ESC) {
      if (j + 1 >= buf.length) return null; // need next byte
      if (buf[j + 1] === 0x5c) return { body: j, next: j + 2 };
    }
  }
  return null;
}
