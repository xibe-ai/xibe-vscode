// width.ts — Unicode display width, a faithful port of maya::unicode::char_width
// (maya/include/maya/text/unicode_width.hpp) with the EXACT generated range
// tables (maya/include/maya/text/unicode_width_table.hpp). The grid protocol
// addresses columns by display width, so our cell layout MUST agree with maya's
// to the codepoint — a mismatch drifts every run after a wide/zero-width glyph
// and pushes content past the right edge.
//
// Regenerate the tables from maya:
//   python3 scripts/gen-width-tables.py  (see repo README)
//
//   0 — control chars (<0x20) and zero-width combining marks / joiners
//   1 — narrow / neutral / ambiguous
//   2 — East_Asian_Wide / Fullwidth, plus Emoji_Presentation (Modern mode)

import { WIDE_RANGES, EMOJI_RANGES } from "./width-tables";

// Binary search over a sorted, non-overlapping [first,last] range table.
function inRanges(cp: number, ranges: readonly [number, number][]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [first, last] = ranges[mid];
    if (cp < first) hi = mid - 1;
    else if (cp > last) lo = mid + 1;
    else return true;
  }
  return false;
}

// Mirrors maya::unicode::is_zero_width: combining marks + zero-width formatters.
function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) || // Combining Diacritical Marks
    (cp >= 0x0483 && cp <= 0x0489) || // Cyrillic combining
    (cp >= 0x0591 && cp <= 0x05bd) || // Hebrew points (subset)
    (cp >= 0x0610 && cp <= 0x061a) || // Arabic marks (subset)
    (cp >= 0x064b && cp <= 0x065f) || // Arabic diacritics
    cp === 0x0670 || // Arabic superscript alef
    (cp >= 0x1ab0 && cp <= 0x1aff) || // Combining Diacritical Ext.
    (cp >= 0x1dc0 && cp <= 0x1dff) || // Combining Diacritical Supp.
    (cp >= 0x20d0 && cp <= 0x20ff) || // Combining Marks for Symbols
    (cp >= 0xfe20 && cp <= 0xfe2f) || // Combining Half Marks
    cp === 0x200b ||
    cp === 0x200c || // ZWSP, ZWNJ
    cp === 0x200d ||
    cp === 0xfeff // ZWJ, ZWNBSP/BOM
  );
}

/** Display width of a single Unicode code point, in terminal columns. */
export function codePointWidth(cp: number): number {
  if (cp < 0x20) return 0; // C0 control codes
  // Combining marks live at U+0300+ but below U+1100 — check before the
  // fast-path short-circuit so accented text measures correctly.
  if (cp >= 0x0300 && isZeroWidth(cp)) return 0;
  if (cp < 0x1100) return 1; // ASCII, Latin-1, box-drawing, blocks, Greek…
  if (isZeroWidth(cp)) return 0;
  if (inRanges(cp, WIDE_RANGES)) return 2;
  if (inRanges(cp, EMOJI_RANGES)) return 2; // Modern mode (matches is_wide_char)
  return 1;
}

/** Display width of a single grapheme/character string (first code point). */
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  return cp === undefined ? 1 : codePointWidth(cp);
}
