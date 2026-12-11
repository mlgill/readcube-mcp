import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { ReadCubeError } from "./readcube.js";

export const bulkReviewSchema = z
  .object({
    title: z.string().min(1),
    libraryId: z.string().min(1),
    items: z.array(
      z
        .object({
          id: z.string().min(1),
          label: z.string(),
          proposedChange: z.unknown(),
          status: z.enum(["proposed", "not-attempted", "verified", "outcome-unknown", "blocked"]),
          outcome: z.string().nullable(),
          reversible: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
export type BulkReview = z.infer<typeof bulkReviewSchema>;
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
/** Local, offline review artifact. Editing exports proposed input only: never an
 * authorization token, dispatch request, recovery retry, or executable change. */
export function renderBulkReview(request: BulkReview) {
  const input = bulkReviewSchema.parse(request);
  if (new Set(input.items.map((i) => i.id)).size !== input.items.length)
    throw new ReadCubeError("bulk_review_duplicate_identity");
  const rows = input.items
    .map(
      (item, index) =>
        `<article data-id="${escape(item.id)}"><h2><label><input type="checkbox" ${item.status === "proposed" ? "checked" : "disabled"}> ${escape(item.label)}</label></h2><p>Record: <code>${escape(item.id)}</code> · <strong>${escape(item.status)}</strong></p><label for="change-${index}">Proposed change (JSON)</label><textarea id="change-${index}" ${item.status === "proposed" ? "" : "readonly"}>${escape(JSON.stringify(item.proposedChange, null, 2))}</textarea><p>${escape(item.outcome === null ? "No outcome recorded." : item.outcome)}</p><p>${item.reversible ? "Restoration may be possible, but requires a new exact-state preview and approval." : "No undo is offered for this operation."}</p></article>`,
    )
    .join("\n");
  const verified = input.items.filter((i) => i.status === "verified").length;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; form-action 'none'; base-uri 'none'"><title>${escape(input.title)}</title><style>body{max-width:960px;margin:2rem auto;padding:0 1rem;font:16px system-ui;line-height:1.5;background:#f6f7fa;color:#192330}article{background:white;border:1px solid #cad3df;border-radius:8px;padding:1rem;margin:1rem 0}h2{font-size:1.1rem}textarea{display:block;box-sizing:border-box;width:100%;min-height:10rem;font:14px monospace}button{padding:.7rem;font:inherit}code{overflow-wrap:anywhere}#error{color:#a00}</style><h1>${escape(input.title)}</h1><p id="library" data-id="${escape(input.libraryId)}">Library: ${escape(input.libraryId)}</p><p>${verified} of ${input.items.length} items verified. This is a point-in-time receipt, not live progress.</p><p>Select or edit proposed changes, then export a selection for a fresh preview. Nothing on this page changes the library. Uncertain outcomes must be reconciled read-only, never automatically retried.</p><main>${rows}</main><button id="export">Export selected proposals</button><p id="error" role="alert"></p><script>document.getElementById('export').addEventListener('click',()=>{try{const items=[...document.querySelectorAll('article')].filter(row=>row.querySelector('input').checked&&!row.querySelector('input').disabled).map(row=>({id:row.dataset.id,proposedChange:JSON.parse(row.querySelector('textarea').value)}));const blob=new Blob([JSON.stringify({libraryId:document.getElementById('library').dataset.id,items,requiresNewPreview:true,authorizesMutation:false},null,2)],{type:'application/json'});const url=URL.createObjectURL(blob);const link=document.createElement('a');link.href=url;link.download='readcube-review-selection.json';link.click();URL.revokeObjectURL(url);document.getElementById('error').textContent='Selection exported. Request a fresh preview before confirming any changes.';}catch(error){document.getElementById('error').textContent='Invalid proposal JSON; no selection exported.';}});</script></html>`;
}
export async function exportBulkReview(path: string, input: BulkReview) {
  if (!isAbsolute(path)) throw new ReadCubeError("bulk_review_absolute_path_required");
  const html = renderBulkReview(input);
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(html);
    await file.sync();
  } finally {
    await file.close();
  }
  return { path, itemCount: input.items.length, snapshotOnly: true, writesLibrary: false, requiresNewPreview: true };
}
