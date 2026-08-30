export type NormalizedDoi = {
  input: string;
  normalized: string | null;
  valid: boolean;
};

const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/i;

export function normalizeDoi(input: string): NormalizedDoi {
  let value = input.trim();
  value = value.replace(/^doi\s*:\s*/i, "");
  value = value.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  value = value.split(/[?#]/, 1)[0] ?? value;
  value = value.replace(/[\s.,;:]+$/g, "").toLowerCase();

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
  const uniqueDois = [...new Set(results.flatMap((result) => result.normalized ? [result.normalized] : []))];
  return { results, uniqueDois };
}
