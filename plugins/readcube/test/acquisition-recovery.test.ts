import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { type AcquisitionPublication } from "../src/acquisition.js";
import { inspectAcquisitionAttempt, reconcileAcquisition } from "../src/acquisition-journal.js";
import { runStandaloneAcquisition } from "../src/acquisition-runner.js";

const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
async function fixture(expected: "none" | "size" | "hash") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "readcube-recovery-fixture-")));
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  let calls = 0;
  const request = {
    paper_title: "Synthetic recovery paper",
    acquisition: {
      document: {
        fileName: "main.pdf",
        maxBytes: 1000000,
        role: "primary",
        mediaType: "pdf",
        version: "preprint",
        sourceUrl: "https://publisher.example/main.pdf?token=SECRET",
        identity: { doi: "10.5555/recovery", confirmed: true, evidence: "Inspected synthetic fixture" },
      },
      sourceKind: "open-repository",
      approvedOrigins: ["https://publisher.example"],
      maxRedirects: 0,
      expectedBytes: expected === "size" ? bytes.length : null,
      expectedSha256: expected === "hash" ? digest(bytes) : null,
      checkedSources: [
        { url: "https://publisher.example/main?secret=SECRET", status: "checked", evidence: "Synthetic fixture only" },
      ],
      supplementCoverage: "listed-sources-only",
    },
  };
  const result = await runStandaloneAcquisition(request, root, {
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    transport: async () => {
      calls++;
      return {
        status: 200,
        location: null,
        mediaType: "application/pdf",
        body: (async function* () {
          yield bytes;
        })(),
        cancel() {},
      };
    },
    afterPublish: null,
  });
  assert.equal(result.status, "verified-local", result.reason ?? "unexpected failure");
  return { root, bytes, result, journal: join(result.directory, "acquisition.jsonl"), calls: () => calls };
}
async function using(
  run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  expected: "none" | "size" | "hash",
) {
  const f = await fixture(expected);
  try {
    await run(f);
  } finally {
    await rm(f.root, { recursive: true });
  }
}

test("finished download keeps signed URL secrets off disk and offline reconciliation changes nothing", () =>
  using(async (f) => {
    const journalBefore = await readFile(f.journal),
      bytesBefore = await readFile(f.result.path);
    assert.doesNotMatch(journalBefore.toString(), /SECRET/);
    const report = await reconcileAcquisition(f.result.directory, join(f.root, "report.json"));
    assert.equal(report.status, "verified-local");
    assert.equal(report.publication?.sha256, digest(bytesBefore));
    assert.equal(report.retryAllowed, false);
    assert.deepEqual(await readFile(f.journal), journalBefore);
    assert.deepEqual(await readFile(f.result.path), bytesBefore);
    assert.equal(f.calls(), 1);
  }, "none"));

test("actual SIGKILL after durable publication and before finished row recovers offline without another download", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "readcube-real-kill-")));
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  const input = join(root, "fixture-input.pdf");
  await writeFile(input, bytes, { flag: "wx", mode: 0o600 });
  const child = fork(fileURLToPath(new URL("./fixtures/acquisition-crash-child.ts", import.meta.url)), [root, input], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr!.on("data", (bytes) => {
    stderr += bytes.toString();
  });
  try {
    const checkpoint = await new Promise<AcquisitionPublication>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        reject(new Error(`fixture_exited_before_boundary:${code}:${signal}:${stderr}`)),
      );
      child.on("message", (message) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "published-before-finished" &&
          "checkpoint" in message
        )
          resolve(message.checkpoint as AcquisitionPublication);
      });
    });
    const directory = dirname(checkpoint.document.path),
      journalPath = join(directory, "acquisition.jsonl");
    const journalBefore = await readFile(journalPath),
      fileBefore = await readFile(checkpoint.document.path);
    assert.equal(journalBefore.toString().trimEnd().split("\n").length, 2);
    assert.equal(digest(fileBefore), checkpoint.sha256);
    assert.equal(fileBefore.length, checkpoint.bytes);
    assert.equal(child.kill("SIGKILL"), true);
    const [code, signal] = await closed;
    assert.equal(code, null);
    assert.equal(signal, "SIGKILL");
    const report = await reconcileAcquisition(directory, join(root, "recovered.json"));
    assert.equal(report.status, "verified-recovered-local", report.reason ?? "no reason");
    assert.equal(report.download_observed_at, null);
    assert.equal(typeof report.validated_at, "string");
    assert.equal(report.localCheckpointIntegrityVerified, true);
    assert.equal(report.sourceIntegrityVerified, false);
    assert.equal(report.publication?.sha256, digest(bytes));
    assert.equal(report.retryAllowed, false);
    assert.equal(report.networkAccessed, false);
    assert.deepEqual(await readFile(journalPath), journalBefore);
    assert.deepEqual(await readFile(checkpoint.document.path), fileBefore);
    const bundle = join(root, "reconcile-acquisition.js");
    await copyFile(new URL("../dist/reconcile-acquisition.js", import.meta.url), bundle);
    const cli = spawnSync(process.execPath, [bundle, directory, join(root, "packaged-recovery.json")], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(cli.status, 0, cli.stderr);
    const stdout = JSON.parse(cli.stdout);
    assert.equal(stdout.status, "verified-recovered-local");
    assert.equal(stdout.sourceIntegrityVerified, false);
    assert.equal(stdout.retryAllowed, false);
    assert.deepEqual(await readFile(journalPath), journalBefore);
    assert.deepEqual(await readFile(checkpoint.document.path), fileBefore);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    await rm(root, { recursive: true });
  }
});

test("a downloaded file that later goes missing or is truncated is not reported as verified", async () => {
  for (const mode of ["missing-file", "partial-file"] as const)
    await using(async (f) => {
      if (mode === "missing-file") await rm(f.result.path);
      else await writeFile(f.result.path, f.bytes.slice(0, 15));
      const report = await inspectAcquisitionAttempt(f.result.directory, null);
      assert.equal(report.status, "uncertain", mode);
    }, "none");
});
