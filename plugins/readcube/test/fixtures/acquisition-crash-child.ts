// Isolated test dependency, not a production flag or an external network call.
import { readFile } from "node:fs/promises";
import { runStandaloneAcquisition } from "../../src/acquisition-runner.js";
const [root, inputFile] = process.argv.slice(2);
if (!root || !inputFile || !process.send) throw new Error("explicit_fixture_inputs_and_ipc_required");
const bytes = await readFile(inputFile);
await runStandaloneAcquisition(
  {
    paper_title: "Synthetic crash-boundary paper",
    acquisition: {
      document: {
        fileName: "main.pdf",
        maxBytes: 1000000,
        role: "primary",
        mediaType: "pdf",
        version: "preprint",
        sourceUrl: "https://publisher.example/paper.pdf?token=SECRET",
        identity: { doi: "10.5555/crash-fixture", confirmed: true, evidence: "Synthetic local PDF fixture" },
      },
      sourceKind: "open-repository",
      approvedOrigins: ["https://publisher.example"],
      maxRedirects: 0,
      expectedBytes: null,
      expectedSha256: null,
      checkedSources: [
        {
          url: "https://publisher.example/paper?token=SECRET",
          status: "checked",
          evidence: "Synthetic source, no HTTP",
        },
      ],
      supplementCoverage: "listed-sources-only",
    },
  },
  root,
  {
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    transport: async () => ({
      status: 200,
      location: null,
      mediaType: "application/pdf",
      body: (async function* () {
        yield bytes;
      })(),
      cancel() {},
    }),
    afterPublish: (checkpoint) =>
      new Promise<void>((resolve, reject) => {
        // A live IPC listener, not only an unresolved promise, keeps the child alive
        // until the parent actually SIGKILLs it at the publication boundary.
        process.on("message", (message) => {
          if (message === "release-fixture") resolve();
        });
        process.send!({ type: "published-before-finished", checkpoint }, (error) => {
          if (error) reject(error);
        });
      }),
  },
);
