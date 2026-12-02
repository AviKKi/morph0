// A source map v3 `mappings` encoder, for tests that need real maps.

/** One mapping, all 0-based and absolute: [generated column, source index, source line, source column]. */
export type Segment = [number, number, number, number];

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function vlq(value: number): string {
  let n = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = n & 31;
    n >>>= 5;
    if (n > 0) digit |= 32;
    out += BASE64[digit];
  } while (n > 0);
  return out;
}

/** `lines[i]` holds generated line i's segments, in column order. */
export function encodeMappings(lines: Segment[][]): string {
  let source = 0;
  let sourceLine = 0;
  let sourceCol = 0;
  return lines
    .map((segments) => {
      let col = 0;
      return segments
        .map(([c, s, l, sc]) => {
          const text = vlq(c - col) + vlq(s - source) + vlq(l - sourceLine) + vlq(sc - sourceCol);
          [col, source, sourceLine, sourceCol] = [c, s, l, sc];
          return text;
        })
        .join(",");
    })
    .join(";");
}
