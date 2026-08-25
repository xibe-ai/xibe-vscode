#!/usr/bin/env python3
# gen-width-tables.py — regenerate src/width-tables.ts from maya's authoritative
# Unicode width table, so the extension's display-width computation stays
# byte-identical to maya::unicode::char_width (mismatches drift cell layout and
# push content past the right edge).
#
# Usage:
#   python3 scripts/gen-width-tables.py [path/to/maya]
#
# Defaults to ../agentty/maya relative to this repo, falling back to the sibling
# checkout most commonly present on dev machines.

import re
import sys
import os

def find_header(maya_root):
    p = os.path.join(maya_root, "include", "maya", "text", "unicode_width_table.hpp")
    return p if os.path.isfile(p) else None

def parse_ranges(hdr_text, name):
    m = re.search(name + r"\s*\{\{(.*?)\}\}", hdr_text, re.S)
    if not m:
        raise SystemExit(f"could not find {name} in header")
    pairs = re.findall(r"\{0x([0-9A-Fa-f]+),\s*0x([0-9A-Fa-f]+)\}", m.group(1))
    return [(int(a, 16), int(b, 16)) for a, b in pairs]

def fmt(ranges):
    return "[\n" + ",\n".join(f"  [0x{a:x},0x{b:x}]" for a, b in ranges) + ",\n]"

def main():
    candidates = []
    if len(sys.argv) > 1:
        candidates.append(sys.argv[1])
    here = os.path.dirname(os.path.abspath(__file__))
    candidates += [
        os.path.join(here, "..", "..", "agentty", "maya"),
        os.path.join(here, "..", "..", "maya"),
    ]
    hdr = None
    for c in candidates:
        hdr = find_header(c)
        if hdr:
            break
    if not hdr:
        raise SystemExit("maya unicode_width_table.hpp not found; pass its repo path")

    text = open(hdr).read()
    wide = parse_ranges(text, "kWideRanges")
    emoji = parse_ranges(text, "kEmojiPresentationRanges")

    out = os.path.join(here, "..", "src", "width-tables.ts")
    with open(out, "w") as f:
        f.write("// width-tables.ts — GENERATED from "
                "maya/include/maya/text/unicode_width_table.hpp\n")
        f.write("// Do not edit by hand. Regenerate with scripts/gen-width-tables.py.\n\n")
        f.write("export const WIDE_RANGES: readonly [number, number][] = " + fmt(wide) + " as const;\n\n")
        f.write("export const EMOJI_RANGES: readonly [number, number][] = " + fmt(emoji) + " as const;\n")
    print(f"wrote {out}: {len(wide)} wide + {len(emoji)} emoji ranges")

if __name__ == "__main__":
    main()
