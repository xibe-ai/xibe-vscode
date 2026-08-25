// grid.ts — decode agentty's BINARY GRID frames into structured ops.
//
// A faithful TypeScript port of agentty-mode/src/agentty-grid.c. When agentty
// runs with AGENTTY_HOST=vscode it emits maya's grid protocol instead of ANSI:
// APC-wrapped, length-prefixed frames carrying a style table + absolute-
// addressed cell runs, plus Commit frames for scrollback and a private
// OSC 5379 file-open hint. See maya/include/maya/render/grid_emit.hpp.
//
// Frame outer envelope (wrap_apc, proto v2):
//     ESC _ G <u32 len LE> <body[len]> ESC \
// where <body> = header + optional style table + cell runs.
//
// Header (emit_header):
//     u8  version (2)
//     u8  frame_type   (0=Full,1=RowPatch,2=Commit,3=Clear,4=Bell,5=CommitRows)
//     u8  flags        (bit0 = style table present)
//     u16 cols
//     u16 rows         (Commit: this field carries the COMMIT COUNT)
//
// Style table (flags & 1):
//     u16 nstyles
//     nstyles × { u16 id, color fg, color bg, u16 attrs }
//   color = u8 kind (0 Default,1 Named16,2 Indexed256,3 Rgb) then:
//     kind 1 → u8 idx        (0..15)
//     kind 2 → u8 idx        (0..255)
//     kind 3 → u8 r,u8 g,u8 b
//     kind 0 → (no payload)
//
// Cell runs:
//     u16 nruns
//     nruns × { u16 row, u16 col, u16 len (codepoints), u16 style, utf8 bytes }
//   The utf8 blob is the run's text; `len` counts CODEPOINTS, and the parser
//   walks `len` UTF-8 sequences to find the byte span (text may contain any
//   bytes, so the frame is parsed structurally, never by scanning for ESC\).

export type GColor =
  | { kind: 0 } // default
  | { kind: 1; idx: number } // named-16
  | { kind: 2; idx: number } // indexed-256
  | { kind: 3; r: number; g: number; b: number }; // rgb

export const ATTR = {
  BOLD: 1,
  DIM: 2,
  ITALIC: 4,
  UNDERLINE: 8,
  STRIKE: 16,
  INVERSE: 32,
  CONCEAL: 64,
} as const;

export interface Style {
  fg: GColor;
  bg: GColor;
  attrs: number;
  valid: boolean;
}

export interface CellRun {
  row: number;
  col: number;
  len: number; // codepoints
  style: number; // style id (index into the interned table)
  text: string; // decoded utf8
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

/** One decoded operation the renderer replays. */
export type GridOp =
  | { op: "diff"; cols: number; rows: number; baseRow: number; runs: CellRun[] }
  | { op: "full"; cols: number; rows: number; baseRow: number; runs: CellRun[] }
  | { op: "resize"; cols: number; rows: number }
  | { op: "commit"; count: number; runs: CellRun[] }
  | { op: "clear" }
  | { op: "bell" }
  | { op: "osc"; json: string };

const ESC = 0x1b;
const OSC5379 = [0x1b, 0x5d, 0x35, 0x33, 0x37, 0x39, 0x3b]; // ESC ] 5 3 7 9 ;

const MAX_STYLES = 4096;

/**
 * Stateful decoder. Feed it raw pty bytes; it emits GridOps. The style table
 * is interned across frames (ids persist for the session), and partial frames
 * split across reads are buffered until complete.
 */
export class GridDecoder {
  private styles: Style[] = new Array(MAX_STYLES);
  private acc: Uint8Array = new Uint8Array(0); // split-frame / passthrough tail
  private td = new TextDecoder("utf-8", { fatal: false });

  /** Feed a chunk of pty output; returns the ops decoded from it. */
  feed(chunk: Uint8Array): GridOp[] {
    // Concatenate any buffered tail with the new chunk.
    let buf: Uint8Array;
    if (this.acc.length > 0) {
      buf = new Uint8Array(this.acc.length + chunk.length);
      buf.set(this.acc, 0);
      buf.set(chunk, this.acc.length);
      this.acc = new Uint8Array(0);
    } else {
      buf = chunk;
    }

    const ops: GridOp[] = [];
    let i = 0;
    const n = buf.length;

    while (i < n) {
      const c = buf[i];
      if (c !== ESC) {
        i++;
        continue;
      }
      // Need at least ESC + next byte to classify.
      if (i + 1 >= n) {
        this.acc = buf.slice(i);
        return ops;
      }
      const c1 = buf[i + 1];

      if (c1 === 0x5f /* '_' */) {
        // APC grid frame: ESC _ G <u32 len> <body> ESC \
        // Need the marker byte 'G' + 4-byte length to know the body size.
        if (i + 3 > n) {
          this.acc = buf.slice(i);
          return ops;
        }
        if (buf[i + 2] !== 0x47 /* 'G' */) {
          i += 2; // not ours — skip ESC _
          continue;
        }
        if (i + 7 > n) {
          this.acc = buf.slice(i);
          return ops;
        }
        const len =
          buf[i + 3] |
          (buf[i + 4] << 8) |
          (buf[i + 5] << 16) |
          (buf[i + 6] << 24);
        const bodyStart = i + 7;
        const bodyEnd = bodyStart + len;
        // Frame = ESC _ G <u32> body ESC \  → total = 7 + len + 2
        const frameEnd = bodyEnd + 2;
        if (frameEnd > n) {
          // Incomplete — buffer from ESC and wait for more.
          this.acc = buf.slice(i);
          return ops;
        }
        const decoded = this.parseFrame(buf.subarray(bodyStart, bodyEnd));
        if (decoded) ops.push(decoded);
        i = frameEnd;
        continue;
      }

      if (c1 === 0x5d /* ']' */) {
        // Possible OSC 5379 ; … ST  (ST = ESC \  or BEL)
        if (this.matchOsc(buf, i)) {
          const end = this.oscEnd(buf, i);
          if (end === null) {
            // Incomplete OSC — buffer and wait.
            this.acc = buf.slice(i);
            return ops;
          }
          // Extract JSON payload: after "ESC ] 5379 ;" up to the terminator.
          // Layout: OSC5379 (7 bytes) then "agentty;" then json.
          const payloadStart = i + OSC5379.length;
          const raw = this.td.decode(buf.subarray(payloadStart, end.body));
          // raw = "agentty;<json>"  — strip the "agentty;" prefix if present.
          const semi = raw.indexOf(";");
          const json = semi >= 0 ? raw.slice(semi + 1) : raw;
          ops.push({ op: "osc", json });
          i = end.next;
          continue;
        }
        // Some other OSC we don't handle — skip ESC ] and let it pass.
        i += 2;
        continue;
      }

      // Any other ESC sequence: skip the ESC and continue (we only care about
      // our two private sequences; agentty in grid mode emits nothing else).
      i++;
    }
    return ops;
  }

  // ── OSC 5379 helpers ──────────────────────────────────────────────────────
  private matchOsc(buf: Uint8Array, i: number): boolean {
    if (i + OSC5379.length > buf.length) {
      // Might still match once more bytes arrive; treat as "matches" so the
      // caller buffers rather than mis-skipping.
      for (let k = 0; k < buf.length - i; k++) {
        if (buf[i + k] !== OSC5379[k]) return false;
      }
      return true;
    }
    for (let k = 0; k < OSC5379.length; k++) {
      if (buf[i + k] !== OSC5379[k]) return false;
    }
    return true;
  }

  /** Find the ST terminator. Returns {body, next} byte offsets or null. */
  private oscEnd(buf: Uint8Array, i: number): { body: number; next: number } | null {
    for (let j = i + OSC5379.length; j < buf.length; j++) {
      if (buf[j] === 0x07 /* BEL */) return { body: j, next: j + 1 };
      if (buf[j] === ESC && j + 1 < buf.length && buf[j + 1] === 0x5c /* '\' */)
        return { body: j, next: j + 2 };
      if (buf[j] === ESC && j + 1 >= buf.length) return null; // need next byte
    }
    return null;
  }

  // ── frame body parser ─────────────────────────────────────────────────────
  private parseFrame(body: Uint8Array): GridOp | null {
    let p = 0;
    const n = body.length;
    const u8 = () => body[p++];
    const u16 = () => {
      const v = body[p] | (body[p + 1] << 8);
      p += 2;
      return v;
    };
    const rdcolor = (): GColor => {
      const kind = u8();
      switch (kind) {
        case 1:
          return { kind: 1, idx: u8() };
        case 2:
          return { kind: 2, idx: u8() };
        case 3: {
          const r = u8(),
            g = u8(),
            b = u8();
          return { kind: 3, r, g, b };
        }
        default:
          return { kind: 0 };
      }
    };

    if (n < 10) return null; // header = u8+u8+u8+u8 + u16+u16+u16 = 10 bytes
    const version = u8();
    if (version !== 2) return null; // only proto v2
    const ftype = u8();
    const flags = u8();
    u8(); // reserved
    const cols = u16();
    const rows = u16();
    const baseRow = u16();

    // Style table (flags bit0): update the interned table in place.
    if (flags & 1) {
      const nstyles = u16();
      for (let s = 0; s < nstyles; s++) {
        const id = u16();
        const fg = rdcolor();
        const bg = rdcolor();
        const attrs = u16();
        if (id < MAX_STYLES) {
          this.styles[id] = { fg, bg, attrs, valid: true };
        }
      }
    }

    // Header-only frames (no runs section).
    if (ftype === FrameType.Clear) return { op: "clear" };
    if (ftype === FrameType.Bell) return { op: "bell" };
    if (ftype === FrameType.Resize) return { op: "resize", cols, rows };
    if (ftype === FrameType.Cursor) return null; // cursor-only: nothing to paint
    if (ftype === FrameType.Commit) {
      // The commit COUNT rides the `rows` header field; may carry no runs.
      return { op: "commit", count: rows, runs: [] };
    }

    // Cell runs (Diff / Full).
    const runs: CellRun[] = [];
    if (p + 2 <= n) {
      const nruns = u16();
      for (let r = 0; r < nruns; r++) {
        if (p + 8 > n) break;
        const row = u16();
        const col = u16();
        const len = u16(); // codepoints
        const style = u16();
        // Walk exactly `len` UTF-8 codepoints to find the run's byte span.
        // Validate continuation bytes so a malformed/unexpected sequence can't
        // desync the parser into the next run's header (which would leak
        // binary field bytes as text).
        const textStart = p;
        let cps = 0;
        while (cps < len && p < n) {
          const b = body[p];
          let seq: number;
          if (b < 0x80) seq = 1;
          else if ((b & 0xe0) === 0xc0) seq = 2;
          else if ((b & 0xf0) === 0xe0) seq = 3;
          else if ((b & 0xf8) === 0xf0) seq = 4;
          else seq = 1; // invalid lead → treat as one byte
          // Ensure the continuation bytes are present and well-formed; if not,
          // fall back to a single byte so we still advance by one codepoint.
          if (seq > 1) {
            if (p + seq > n) {
              seq = 1;
            } else {
              for (let k = 1; k < seq; k++) {
                if ((body[p + k] & 0xc0) !== 0x80) {
                  seq = 1;
                  break;
                }
              }
            }
          }
          p += seq;
          cps++;
        }
        const text = this.td.decode(body.subarray(textStart, p));
        runs.push({ row, col, len, style, text });
      }
    }

    switch (ftype) {
      case FrameType.Full:
        return { op: "full", cols, rows, baseRow, runs };
      case FrameType.Diff:
        return { op: "diff", cols, rows, baseRow, runs };
      default:
        return { op: "diff", cols, rows, baseRow, runs };
    }
  }

  /** Look up an interned style by id (for the renderer). */
  style(id: number): Style | null {
    const s = this.styles[id];
    return s && s.valid ? s : null;
  }
}
