import { join } from "node:path";
import {
  DocumentAcquisitions,
  acquisitionInputSchema,
  allocateDownloadDirectory,
  type AcquisitionPublication,
  type PublicResolver,
  type PublicTransport,
} from "./acquisition.js";
import { AcquisitionJournal } from "./acquisition-journal.js";

export type StandaloneAcquisitionDependencies = {
  resolve: PublicResolver;
  transport: PublicTransport;
  afterPublish: ((checkpoint: AcquisitionPublication) => Promise<void>) | null;
};

/** Explicit dependencies allow a local-only fixture to observe real publication;
 * production CLI supplies the public transport and no after-publication hook. */
export async function runStandaloneAcquisition(
  request: unknown,
  outputRoot: string,
  dependencies: StandaloneAcquisitionDependencies,
) {
  if (
    typeof request !== "object" ||
    request === null ||
    !("paper_title" in request) ||
    typeof request.paper_title !== "string" ||
    !request.paper_title.trim() ||
    !("acquisition" in request) ||
    typeof request.acquisition !== "object" ||
    request.acquisition === null ||
    !("document" in request.acquisition) ||
    typeof request.acquisition.document !== "object" ||
    request.acquisition.document === null
  )
    throw new Error("verified_paper_title_and_acquisition_required");
  const input = acquisitionInputSchema.parse({
    ...request.acquisition,
    document: { ...request.acquisition.document, path: outputRoot },
  });
  if (input.document.fileName === "acquisition.jsonl") throw new Error("reserved_receipt_filename");
  const directory = await allocateDownloadDirectory(outputRoot, input.document.identity);
  input.document.path = join(directory, input.document.fileName);
  let journal: AcquisitionJournal | null = null;
  const acquisition = new DocumentAcquisitions(dependencies.resolve, dependencies.transport, {
    beforePublish: async (checkpoint) => {
      if (journal === null) throw new Error("durable_acquisition_journal_required");
      await journal.beforePublish(checkpoint);
    },
    afterPublish: async (checkpoint) => {
      if (dependencies.afterPublish !== null) await dependencies.afterPublish(checkpoint);
    },
  });
  const preview = await acquisition.preview(input);
  journal = await AcquisitionJournal.create(directory, request.paper_title, preview, input);
  try {
    const receipt = await acquisition.confirm(preview.planToken, "download");
    const observedAt = await journal.finish(receipt);
    return {
      status: receipt.status,
      reason: receipt.reason,
      path: receipt.path,
      observed_at: observedAt,
      directory,
      receipt,
    };
  } finally {
    await journal.close();
  }
}
