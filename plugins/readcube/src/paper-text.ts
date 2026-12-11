// A deliberately bounded HTML entity map, not an HTML parser. Names are case
// sensitive; the four uppercase spellings below are actual HTML aliases.
const titleEntities: Readonly<Record<string, string>> = {
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: " ",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};

/** Decode service text one layer only. Unknown/invalid entities remain literal;
 * markup is never interpreted. Already-rendered DOM text must not be decoded. */
export function decodePaperTitleEntities(title: string): string {
  return title.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (original, entity: string) => {
    if (!entity.startsWith("#")) return Object.hasOwn(titleEntities, entity) ? titleEntities[entity]! : original;
    const hexadecimal = entity[1]!.toLowerCase() === "x";
    const value = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    if (value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return original;
    return String.fromCodePoint(value);
  });
}
