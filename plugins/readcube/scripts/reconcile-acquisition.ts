// Offline only: never download, attach, rewrite the journal, or infer a retry.
import { reconcileAcquisition } from "../src/acquisition-journal.js";
const [directory, reportPath, ...extra] = process.argv.slice(2);
const usage = "Usage: node dist/reconcile-acquisition.js ABSOLUTE_ATTEMPT_DIRECTORY NEW_ABSOLUTE_REPORT_JSON";
if (directory === "--help" && reportPath === undefined && extra.length === 0) {
  console.log(
    `${usage}\n\nInspect exact local checkpoint/file evidence and write a new report outside the attempt directory. No network or library operations.`,
  );
} else if (!directory || !reportPath || extra.length) throw new Error(usage);
else {
  const report = await reconcileAcquisition(directory, reportPath);
  console.log(
    JSON.stringify({
      status: report.status,
      reason: report.reason,
      report_path: reportPath,
      localCheckpointIntegrityVerified: report.localCheckpointIntegrityVerified,
      sourceIntegrityVerified: report.sourceIntegrityVerified,
      retryAllowed: report.retryAllowed,
      libraryWritten: report.libraryWritten,
    }),
  );
  if (report.status === "uncertain") process.exitCode = 1;
}
