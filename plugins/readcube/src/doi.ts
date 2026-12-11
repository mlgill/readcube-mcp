export type NormalizedDoi = {
  input: string;
  normalized: string | null;
  valid: boolean;
};

// A shape check, not evidence that an identifier is registered or resolves.
const DOI_PATTERN = /^10\.\d+(?:\.\d+)*\/[^\s\p{C}]+$/u;

export function normalizeDoi(input: string): NormalizedDoi {
  let value = input.trim();
  value = value.replace(/^doi\s*:\s*/i, "");
  if (/^https?:\/\//i.test(value)) {
    // Parse without URL pathname normalization: dot segments can be DOI data.
    const match = /^https?:\/\/(?:dx\.)?doi\.org\/([^?#]*)(?:[?#].*)?$/i.exec(value);
    if (!match) return { input, normalized: null, valid: false };
    try {
      value = decodeURIComponent(match[1]!);
    } catch {
      return { input, normalized: null, valid: false };
    }
  }
  // Preserve suffix punctuation and non-ASCII case. Never guess whether a final
  // period/semicolon belongs to a citation or to the identifier itself.
  value = value.replace(/[A-Z]/g, (character) => character.toLowerCase());

  return {
    input,
    normalized: DOI_PATTERN.test(value) ? value : null,
    valid: DOI_PATTERN.test(value),
  };
}

export function normalizeDois(inputs: string[]): {
  results: NormalizedDoi[];
  uniqueDois: string[];
} {
  const results = inputs.map(normalizeDoi);
  const uniqueDois = [...new Set(results.flatMap((result) => (result.normalized ? [result.normalized] : [])))];
  return { results, uniqueDois };
}
