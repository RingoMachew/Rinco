/// <reference lib="es2022.intl" />
/// <reference lib="esnext.intl" />
export function limitChannelName(value: string): string {
  const segments = typeof Intl.Segmenter === "function"
    ? Array.from(new Intl.Segmenter(undefined, {granularity: "grapheme"}).segment(value), s => s.segment)
    : Array.from(value);
  // Bound pathological combining sequences, and always stop at a whole segment.
  let name = "";
  let scalars = 0;
  for (const segment of segments.slice(0, 20)) {
    scalars += Array.from(segment).length;
    if (scalars > 256) break;
    name += segment;
  }
  return name;
}
