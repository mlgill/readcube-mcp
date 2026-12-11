import { z } from "zod";
import { normalizeDoi } from "./doi.js";

const identity = z.string().trim().min(1).max(256);
const libraryIdentity = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const observedText = z
  .string()
  .transform((value) => value.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(20000));

/** Caller-supplied DOM evidence, not an authenticated assertion about the browser. */
export const selectionSnapshotSchema = z
  .object({
    source: z
      .object({
        kind: z.literal("browser-dom"),
        browserId: identity,
        tabId: identity,
        url: z.string().url(),
        observedAt: z.string().datetime({ offset: true }),
      })
      .strict(),
    libraryId: libraryIdentity,
    selectedCount: z.number().int().min(0).max(100000).nullable(),
    rows: z
      .array(
        z
          .object({
            title: observedText,
            paperId: libraryIdentity.nullable(),
            doi: z
              .string()
              .max(4096)
              .transform((value, context) => {
                const result = normalizeDoi(value);
                if (!result.normalized) {
                  context.addIssue({ code: "custom", message: "selection_invalid_doi" });
                  return z.NEVER;
                }
                return result.normalized;
              })
              .nullable(),
            authors: z.array(observedText).max(1000),
            year: z
              .string()
              .regex(/^\d{4}$/)
              .nullable(),
          })
          .strict(),
      )
      .max(100000),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const url = new URL(snapshot.source.url);
    if (url.origin !== "https://app.readcube.com" || url.username || url.password) {
      context.addIssue({ code: "custom", message: "selection_unsafe_origin", path: ["source", "url"] });
    }
    const match = /^\/library\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(url.pathname);
    if (!match || match[1] !== snapshot.libraryId) {
      context.addIssue({ code: "custom", message: "selection_library_mismatch", path: ["libraryId"] });
    }
  });
export type SelectionSnapshot = z.infer<typeof selectionSnapshotSchema>;
export type BrowserSelectionMetadata = {
  browserId: string;
  tabId: string;
  libraryId: string;
  observedAt: string;
};

/** Does not discover tabs, capture the UI, resolve records, or write library state.
 * Completeness describes the supplied count/rows only, never their freshness. */
export function getSelectedPapers(input: unknown) {
  const snapshot = selectionSnapshotSchema.parse(input);
  const issues: string[] = [];
  if (snapshot.selectedCount === null) issues.push("selected_count_unknown");
  else if (snapshot.selectedCount !== snapshot.rows.length) issues.push("selected_count_mismatch");
  const paperIds = snapshot.rows.flatMap((row) => (row.paperId === null ? [] : [row.paperId]));
  if (new Set(paperIds).size !== paperIds.length) issues.push("duplicate_paper_ids");
  return { snapshot, complete: issues.length === 0, issues, libraryWritten: false as const };
}

/** Self-contained callback for an explicitly chosen tab's read-only evaluate.
 * Only visible DOM is read. No stores, framework internals, requests, scrolling,
 * clicks, cookies, files or screenshots. Virtualized omissions remain incomplete.
 * The caller supplies browser/tab identity from its browser tool and observation
 * time; URL and selected rows are read inside the chosen tab.
 * Unknown metadata stays absent (null/[]), never inferred from column positions. */
export function captureBrowserSelection(metadata: BrowserSelectionMetadata): SelectionSnapshot {
  const url = new URL(window.location.href);
  const route = /^\/library\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(url.pathname);
  if (url.origin !== "https://app.readcube.com" || url.username || url.password)
    throw new Error("selection_unsafe_origin");
  if (!route || route[1] !== metadata.libraryId) throw new Error("selection_library_mismatch");
  const counts = new Map<string, number>();
  let invalidCountEvidence = false;
  // Restrict to the observed UI count class, not arbitrary article text. Keep
  // both numbers: equal selected counts with conflicting totals are uncertain.
  for (const element of Array.from(
    document.querySelectorAll(".papers-label-secondary.papers-label-secondary--bold.text"),
  )) {
    if (
      element.getClientRects().length === 0 ||
      window.getComputedStyle(element).visibility !== "visible" ||
      window.getComputedStyle(element).display === "none"
    )
      continue;
    const text = element.textContent || "";
    if (!/\bSelected\b/i.test(text)) continue;
    const match = /^\s*(\d+)\s+of\s+(\d+)\s+Selected\s*$/i.exec(text);
    if (
      element.children.length ||
      !match ||
      !Number.isSafeInteger(Number(match[1])) ||
      !Number.isSafeInteger(Number(match[2])) ||
      Number(match[1]) > Number(match[2])
    ) {
      invalidCountEvidence = true;
      continue;
    }
    counts.set(`${Number(match[1])}:${Number(match[2])}`, Number(match[1]));
  }
  const rows = Array.from(document.querySelectorAll("data-view-table-row.selected"))
    .filter(
      (element) =>
        element.getClientRects().length > 0 &&
        window.getComputedStyle(element).visibility !== "hidden" &&
        window.getComputedStyle(element).display !== "none",
    )
    .map((row) => {
      const titles = Array.from(row.querySelectorAll(".cell rcp-katex-paragraph")).filter(
        (element) =>
          element.getClientRects().length > 0 &&
          window.getComputedStyle(element).visibility !== "hidden" &&
          window.getComputedStyle(element).display !== "none",
      );
      if (titles.length !== 1) throw new Error("selection_title_layout_unrecognized");
      const title = (titles[0]!.textContent || "").replace(/\s+/g, " ").trim();
      if (!title) throw new Error("selection_title_missing");
      return { title, paperId: null, doi: null, authors: [], year: null };
    });
  return {
    source: {
      kind: "browser-dom",
      browserId: metadata.browserId,
      tabId: metadata.tabId,
      url: url.href,
      observedAt: metadata.observedAt,
    },
    libraryId: metadata.libraryId,
    selectedCount: !invalidCountEvidence && counts.size === 1 ? Array.from(counts.values())[0]! : null,
    rows,
  };
}

/** Pass this expression and explicit metadata to the browser's evaluate API. */
export const browserSelectionCaptureExpression = `(${captureBrowserSelection.toString()})`;
