import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, copyFile, cp, lstat, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { publicationIdentity, type AcquisitionPublication } from "../src/acquisition.js";
import { inspectAcquisitionAttempt, reconcileAcquisition } from "../src/acquisition-journal.js";
import { runStandaloneAcquisition } from "../src/acquisition-runner.js";

const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
async function fixture(expected: "none" | "size" | "hash") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "readcube-recovery-fixture-")));
  const pdf = await PDFDocument.create(); pdf.addPage(); const bytes = await pdf.save();
  let calls = 0;
  const request = { paper_title: "Synthetic recovery paper", acquisition: {
    document: { fileName: "main.pdf", maxBytes: 1000000, role: "primary", mediaType: "pdf", version: "preprint", sourceUrl: "https://publisher.example/main.pdf?token=SECRET", identity: { doi: "10.5555/recovery", confirmed: true, evidence: "Inspected synthetic fixture" } },
    sourceKind: "open-repository", approvedOrigins: ["https://publisher.example"], maxRedirects: 0,
    expectedBytes: expected === "size" ? bytes.length : null, expectedSha256: expected === "hash" ? digest(bytes) : null,
    checkedSources: [{ url: "https://publisher.example/main?secret=SECRET", status: "checked", evidence: "Synthetic fixture only" }], supplementCoverage: "listed-sources-only",
  } };
  const result = await runStandaloneAcquisition(request, root, {
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    transport: async () => { calls++; return { status: 200, location: null, mediaType: "application/pdf", body: (async function* () { yield bytes; })(), cancel() {} }; },
    afterPublish: null,
  });
  assert.equal(result.status, "verified-local", result.reason ?? "unexpected failure");
  return { root, bytes, result, journal: join(result.directory, "acquisition.jsonl"), calls: () => calls };
}
async function using(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, expected: "none" | "size" | "hash") {
  const f = await fixture(expected); try { await run(f); } finally { await rm(f.root, { recursive: true }); }
}
async function rewriteRows(journal: string, edit: (rows: any[]) => any[]) {
  const rows = (await readFile(journal, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  await writeFile(journal, edit(rows).map(row => JSON.stringify(row)).join("\n") + "\n");
}

test("normal durable journal is exact, redacted and read-only reconciliation preserves bytes", () => using(async f => {
  const journalBefore = await readFile(f.journal), bytesBefore = await readFile(f.result.path);
  const rows = journalBefore.toString().trimEnd().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.status), ["started", "validated-before-publication", "finished"]);
  assert.doesNotMatch(journalBefore.toString(), /SECRET/);
  assert.equal(rows[1].started_sha256, digest(JSON.stringify(rows[0]) + "\n"));
  assert.equal(rows[2].checkpoint_sha256, digest(JSON.stringify(rows[1]) + "\n"));
  const reportPath = join(f.root, "report.json"), report = await reconcileAcquisition(f.result.directory, reportPath);
  assert.equal(report.status, "verified-local"); assert.equal(report.download_observed_at, f.result.observed_at);
  assert.equal(report.sourceIntegrityVerified, false); assert.equal(report.expectedBytesMatched, null); assert.equal(report.expectedSha256Matched, null);
  assert.equal(report.localCheckpointIntegrityVerified, true); assert.equal(report.publication?.sha256, digest(bytesBefore));
  assert.equal(report.libraryWritten, false); assert.equal(report.networkAccessed, false); assert.equal(report.retryAllowed, false);
  assert.deepEqual(await readFile(f.journal), journalBefore); assert.deepEqual(await readFile(f.result.path), bytesBefore); assert.equal(f.calls(), 1);
  assert.equal((await lstat(reportPath)).mode & 0o777, 0o600);
  await assert.rejects(reconcileAcquisition(f.result.directory, reportPath), /EEXIST/);
}, "none"));

test("size-only expectation is not publisher content-integrity proof; expected hash remains distinct", async () => {
  for (const expected of ["size", "hash"] as const) await using(async f => {
    const report = await inspectAcquisitionAttempt(f.result.directory, null);
    assert.equal(report.status, "verified-local"); assert.equal(report.sourceIntegrityVerified, expected === "hash");
    assert.equal(report.expectedBytesMatched, expected === "size" ? true : null); assert.equal(report.expectedSha256Matched, expected === "hash" ? true : null);
  }, expected);
});

test("supplement recovery retains original filename, role, version and non-PDF parser result", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "readcube-supplement-recovery-")));
  try {
    const bytes = Buffer.from("compound,result\nA,1\n");
    const result = await runStandaloneAcquisition({ paper_title: "Synthetic supplementary data", acquisition: {
      document: { fileName: "source-table.csv", maxBytes: 10000, role: "supplement", mediaType: "csv", version: "supplement", sourceUrl: "https://publisher.example/table.csv", identity: { doi: "10.5555/supplement", confirmed: true, evidence: "Synthetic source linked table" } },
      sourceKind: "publisher", approvedOrigins: ["https://publisher.example"], maxRedirects: 0, expectedBytes: null, expectedSha256: null,
      checkedSources: [{ url: "https://publisher.example/article", status: "checked", evidence: "Synthetic linked supplement" }], supplementCoverage: "listed-sources-only",
    } }, root, {
      resolve: async () => [{ address: "8.8.8.8", family: 4 }],
      transport: async () => ({ status: 200, location: null, mediaType: "text/csv", body: (async function* () { yield bytes; })(), cancel() {} }), afterPublish: null,
    });
    assert.equal(result.status, "verified-local");
    const report = await inspectAcquisitionAttempt(result.directory, null);
    assert.equal(report.status, "verified-local"); assert.equal(report.publication?.document.fileName, "source-table.csv");
    assert.equal(report.publication?.document.role, "supplement"); assert.equal(report.publication?.document.version, "supplement"); assert.equal(report.publication?.pages, null);
  } finally { await rm(root, { recursive: true }); }
});

test("actual SIGKILL after durable publication and before finished row recovers offline without another download", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "readcube-real-kill-")));
  const pdf = await PDFDocument.create(); pdf.addPage(); const bytes = await pdf.save();
  const input = join(root, "fixture-input.pdf"); await writeFile(input, bytes, { flag: "wx", mode: 0o600 });
  const child = fork(fileURLToPath(new URL("./fixtures/acquisition-crash-child.ts", import.meta.url)), [root, input], { execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(child, "close"); let stderr = "";
  child.stderr!.on("data", bytes => { stderr += bytes.toString(); });
  try {
    const checkpoint = await new Promise<AcquisitionPublication>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => reject(new Error(`fixture_exited_before_boundary:${code}:${signal}:${stderr}`)));
      child.on("message", message => { if (typeof message === "object" && message !== null && "type" in message && message.type === "published-before-finished" && "checkpoint" in message) resolve(message.checkpoint as AcquisitionPublication); });
    });
    const directory = dirname(checkpoint.document.path), journalPath = join(directory, "acquisition.jsonl");
    const journalBefore = await readFile(journalPath), fileBefore = await readFile(checkpoint.document.path);
    assert.equal(journalBefore.toString().trimEnd().split("\n").length, 2);
    assert.equal(digest(fileBefore), checkpoint.sha256); assert.equal(fileBefore.length, checkpoint.bytes);
    assert.equal(child.kill("SIGKILL"), true);
    const [code, signal] = await closed; assert.equal(code, null); assert.equal(signal, "SIGKILL");
    const report = await reconcileAcquisition(directory, join(root, "recovered.json"));
    assert.equal(report.status, "verified-recovered-local", report.reason ?? "no reason");
    assert.equal(report.download_observed_at, null); assert.equal(typeof report.validated_at, "string");
    assert.equal(report.localCheckpointIntegrityVerified, true); assert.equal(report.sourceIntegrityVerified, false);
    assert.equal(report.publication?.sha256, digest(bytes)); assert.equal(report.retryAllowed, false); assert.equal(report.networkAccessed, false);
    assert.deepEqual(await readFile(journalPath), journalBefore); assert.deepEqual(await readFile(checkpoint.document.path), fileBefore);
    const bundle = join(root, "reconcile-acquisition.js"); await copyFile(new URL("../dist/reconcile-acquisition.js", import.meta.url), bundle);
    const cli = spawnSync(process.execPath, [bundle, directory, join(root, "packaged-recovery.json")], { cwd: root, encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr); const stdout = JSON.parse(cli.stdout);
    assert.equal(stdout.status, "verified-recovered-local"); assert.equal(stdout.sourceIntegrityVerified, false); assert.equal(stdout.retryAllowed, false);
    assert.deepEqual(await readFile(journalPath), journalBefore); assert.deepEqual(await readFile(checkpoint.document.path), fileBefore);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed; await rm(root, { recursive: true });
  }
});

test("legacy started-only or legacy finished journal cannot be upgraded from a plausible PDF", async () => {
  for (const finished of [false, true]) await using(async f => {
    await writeFile(f.journal, JSON.stringify({ status: "started", paper_title: "Legacy", preview: {} }) + "\n" + (finished ? JSON.stringify({ status: "finished", receipt: f.result.receipt }) + "\n" : ""));
    const report = await inspectAcquisitionAttempt(f.result.directory, null);
    assert.equal(report.status, "uncertain"); assert.equal(report.reason, "legacy_journal_lacks_durable_publication_proof"); assert.equal(report.retryAllowed, false);
  }, "none");
});

test("missing, partial, truncated, duplicated or contradictory journal evidence stays uncertain", async () => {
  for (const mode of ["missing-file", "partial-file", "started-only", "truncated", "duplicate-checkpoint", "failed-finish", "wrong-finish-hash", "wrong-role", "wrong-version", "wrong-coverage", "wrong-identity-claim"] as const) await using(async f => {
    if (mode === "missing-file") await rm(f.result.path);
    else if (mode === "partial-file") await writeFile(f.result.path, f.bytes.slice(0, 15));
    else if (mode === "truncated") await appendFile(f.journal, '{"partial":');
    else await rewriteRows(f.journal, rows => {
      if (mode === "started-only") return rows.slice(0, 1);
      if (mode === "duplicate-checkpoint") return [rows[0], rows[1], rows[1]];
      if (mode === "failed-finish") { rows[2].receipt.status = "failed"; rows[2].receipt.reason = "acquisition_failed"; }
      if (mode === "wrong-finish-hash") rows[2].receipt.sha256 = "0".repeat(64);
      if (mode === "wrong-role") rows[2].receipt.role = "supplement";
      if (mode === "wrong-version") rows[2].receipt.version = "accepted-manuscript";
      if (mode === "wrong-coverage") rows[2].receipt.supplementCoverage = "every publisher file verified";
      if (mode === "wrong-identity-claim") rows[2].receipt.identityVerification = "independently authenticated";
      return rows;
    });
    const report = await inspectAcquisitionAttempt(f.result.directory, null);
    assert.equal(report.status, "uncertain", mode); assert.equal(report.localCheckpointIntegrityVerified, false, mode);
  }, "none");
});

test("same-byte replacement, copied attempts and symlinked files/journals/directories are not adopted", async () => {
  for (const mode of ["substitute", "copy", "file-symlink", "journal-symlink", "directory-symlink"] as const) await using(async f => {
    let directory = f.result.directory;
    if (mode === "substitute") { await rename(f.result.path, f.result.path + ".old"); await writeFile(f.result.path, f.bytes, { flag: "wx" }); }
    if (mode === "copy") { directory = join(f.root, "copied"); await cp(f.result.directory, directory, { recursive: true }); }
    if (mode === "file-symlink") { await rename(f.result.path, f.result.path + ".old"); await symlink(f.result.path + ".old", f.result.path); }
    if (mode === "journal-symlink") { await rename(f.journal, f.journal + ".old"); await symlink(f.journal + ".old", f.journal); }
    if (mode === "directory-symlink") { directory = join(f.root, "alias"); await symlink(f.result.directory, directory); }
    const report = await inspectAcquisitionAttempt(directory, null);
    assert.equal(report.status, "uncertain", mode); assert.equal(report.retryAllowed, false);
  }, "none");
});

test("report aliases and noncanonical attempt paths cannot write inside the original attempt", () => using(async f => {
  const alias = join(f.root, "alias"); await symlink(f.result.directory, alias);
  for (const directory of [f.result.directory + "/.", alias, f.result.directory]) {
    const report = join(f.result.directory, "forbidden-report.json");
    await assert.rejects(reconcileAcquisition(directory, report)); await assert.rejects(lstat(report), /ENOENT/);
  }
}, "none"));

test("packaged CLI rejects alias/noncanonical in-attempt reports without creating them", () => using(async f => {
  const alias = join(f.root, "alias"); await symlink(f.result.directory, alias);
  const bundle = join(f.root, "reconcile-acquisition.js"); await copyFile(new URL("../dist/reconcile-acquisition.js", import.meta.url), bundle);
  for (const directory of [alias, f.result.directory + "/."]) {
    const report = join(f.result.directory, "forbidden-cli-report.json");
    const cli = spawnSync(process.execPath, [bundle, directory, report], { cwd: f.root, encoding: "utf8" });
    assert.equal(cli.status, 1); await assert.rejects(lstat(report), /ENOENT/);
  }
}, "none"));

test("changes to file or journal after parsing are detected before any verified report", async () => {
  for (const mode of ["file", "journal"] as const) await using(async f => {
    const report = await inspectAcquisitionAttempt(f.result.directory, async () => {
      if (mode === "file") await appendFile(f.result.path, "changed");
      else await appendFile(f.journal, "changed\n");
    });
    assert.equal(report.status, "uncertain"); assert.equal(report.localCheckpointIntegrityVerified, false);
  }, "none");
});

test("recovery reparses format even when a synthetic rewritten checkpoint matches malformed bytes", () => using(async f => {
  const invalid = Buffer.from("%PDF-1.7\nnot a real PDF\n"); await writeFile(f.result.path, invalid);
  const identity = await publicationIdentity(f.result.path);
  await rewriteRows(f.journal, rows => { rows[1].checkpoint.bytes = invalid.length; rows[1].checkpoint.sha256 = digest(invalid); rows[1].checkpoint.fileIdentity = identity; return rows.slice(0, 2); });
  const report = await inspectAcquisitionAttempt(f.result.directory, null);
  assert.equal(report.status, "uncertain"); assert.equal(report.reason, "attachment_pdf_unreadable_or_encrypted");
}, "none"));
