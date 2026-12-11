import { createHash } from "node:crypto";

/** Callers must first validate the URL's outbound policy. Preserve only known
 * public scholarly query identifiers, never arbitrary/signed query values. */
export function sourceProvenance(url: URL) {
  const safe = new URL(url);
  safe.search = "";
  safe.hash = "";
  let redacted = false;
  const seen = new Set<string>();
  for (const [name, value] of url.searchParams) {
    if (seen.has(name)) {
      redacted = true;
      continue;
    }
    seen.add(name);
    if (
      url.hostname === "journals.plos.org" &&
      ((name === "id" && /^10\.1371\/journal\.[a-z]+\.\d+(?:\.[a-z]\d+)?$/i.test(value)) ||
        (name === "type" && ["printable", "supplementary"].includes(value)))
    )
      safe.searchParams.append(name, value);
    else redacted = true;
  }
  safe.searchParams.sort();
  return { url: safe.toString(), redacted, sourceUrlSha256: createHash("sha256").update(url.toString()).digest("hex") };
}
