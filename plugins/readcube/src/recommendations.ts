import { z } from "zod";
import { normalizeDoi } from "./doi.js";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";

// Inputs are observations, not instructions to fetch a URL or change a library.
export const candidateSchema = z
  .object({
    candidateDoi: z.string().nullable(),
    title: z.string().nullable(),
    triggerDoi: z.string().nullable(),
    relationship: z.string().nullable(),
    reason: z.string().min(1),
    source: z
      .object({
        kind: z.string().min(1),
        id: z.string().min(1),
        url: z.url({ protocol: /^https?$/ }).nullable(),
        observedAt: z.iso.datetime({ offset: true }),
      })
      .strict(),
  })
  .strict();
export type CandidateObservation = z.infer<typeof candidateSchema>;
type LibraryRecord = { id: string; ext_ids: Record<string, string | number | null>; list_ids: string[] };
export type LibraryEvidence = {
  libraryId: string;
  complete: boolean;
  records: LibraryRecord[];
  interestList: { id: string; name: string };
  observedAt: string;
};

type PreviewClient = Pick<ReadCubeClient, "listLists" | "search"> & { discardSearch(cursor: string | null): void };

export async function previewCurrentRecommendations(
  client: PreviewClient,
  input: {
    libraryId: string;
    interestListId: string;
    candidates: CandidateObservation[];
    pageSize: number;
    maxPages: number;
  },
) {
  const candidates = z.array(candidateSchema).min(1).max(500).parse(input.candidates);
  const lists = await client.listLists(input.libraryId);
  const interestList = lists.find((list) => list.id === input.interestListId);
  if (!interestList) throw new ReadCubeError("recommendation_interest_list_not_found");
  const scanLibrary = async () => {
    const scan = await client.search({
      libraryId: input.libraryId,
      query: null,
      field: "title",
      pageSize: input.pageSize,
      maxPages: input.maxPages,
      cursor: null,
    });
    if (!scan.complete) {
      client.discardSearch(scan.nextCursor);
      throw new ReadCubeError("recommendation_requires_complete_library_scan");
    }
    return scan;
  };
  const first = await scanLibrary();
  const scan = await scanLibrary();
  const signature = (records: LibraryRecord[]) =>
    JSON.stringify(
      records
        .map((record) => [
          record.id,
          typeof record.ext_ids.doi === "string" ? normalizeDoi(record.ext_ids.doi).normalized : null,
          record.list_ids.includes(input.interestListId),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  if (signature(first.papers) !== signature(scan.papers)) throw new ReadCubeError("recommendation_library_changed");
  const current = (await client.listLists(input.libraryId)).find((list) => list.id === input.interestListId);
  if (!current || current.name !== interestList.name) throw new ReadCubeError("recommendation_interest_list_changed");
  return previewRecommendations(candidates, {
    libraryId: input.libraryId,
    complete: true,
    records: scan.papers,
    interestList,
    observedAt: scan.observationTime,
  });
}

export function previewRecommendations(observations: CandidateObservation[], evidence: LibraryEvidence) {
  const inputs = z.array(candidateSchema).min(1).max(500).parse(observations);
  const recordsByDoi = new Map<string, string[]>();
  for (const record of evidence.records) {
    const doi = typeof record.ext_ids.doi === "string" ? normalizeDoi(record.ext_ids.doi).normalized : null;
    if (doi !== null) {
      const ids = recordsByDoi.get(doi);
      if (ids) {
        if (!ids.includes(record.id)) ids.push(record.id);
      } else recordsByDoi.set(doi, [record.id]);
    }
  }
  // List enumeration can return empty item_ids for populated lists. Current
  // membership is established from each paper's list_ids in the full scan.
  const interestIds = new Set(
    evidence.records.filter((record) => record.list_ids.includes(evidence.interestList.id)).map((record) => record.id),
  );
  const groups = new Map<string, { doi: string | null; observations: CandidateObservation[] }>();
  inputs.forEach((observation, index) => {
    const doi = observation.candidateDoi === null ? null : normalizeDoi(observation.candidateDoi).normalized;
    // Never collapse unresolved items by similar title, source, or trigger.
    const key = doi === null ? `unresolved:${index}` : `doi:${doi}`;
    const group = groups.get(key);
    if (group) group.observations.push(observation);
    else groups.set(key, { doi, observations: [observation] });
  });
  return {
    scope: {
      libraryId: evidence.libraryId,
      complete: evidence.complete,
      observedAt: evidence.observedAt,
      interestListId: evidence.interestList.id,
      interestListName: evidence.interestList.name,
    },
    candidates: [...groups.values()].map((group) => {
      const savedIds = group.doi === null ? [] : (recordsByDoi.get(group.doi) ?? []);
      return {
        doi: group.doi,
        identifierStatus: group.doi === null ? "unresolved" : "syntax_only_not_registration_verified",
        membership:
          group.doi === null
            ? "unknown"
            : savedIds.length > 0
              ? "saved"
              : evidence.complete
                ? "not_found_in_scope"
                : "unknown",
        matchingRecordIds: savedIds,
        observations: group.observations.map((observation) => {
          const trigger = observation.triggerDoi === null ? null : normalizeDoi(observation.triggerDoi).normalized;
          const triggerRecords = trigger === null ? [] : (recordsByDoi.get(trigger) ?? []);
          const interestMatches = triggerRecords.filter((id) => interestIds.has(id));
          return {
            ...observation,
            normalizedTriggerDoi: trigger,
            interestTriggerRecordIds: interestMatches,
            interestTriggerMatch:
              trigger === null
                ? "unknown"
                : interestMatches.length > 0
                  ? "matched"
                  : evidence.complete
                    ? "not_matched"
                    : "unknown",
          };
        }),
      };
    }),
    interpretation:
      "Read-only exact-DOI grouping. All source reasons are retained, not endorsed. Trigger membership is context, not a relevance score. Saved does not imply liked or read. No imports, ranking, synchronization, or scheduling performed.",
  };
}
