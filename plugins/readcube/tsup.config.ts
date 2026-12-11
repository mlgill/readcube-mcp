import { readFile, writeFile } from "node:fs/promises";
import { defineConfig } from "tsup";

// Bundle each entry independently so either dist file runs without node_modules.
export default defineConfig({
  entry: {
    index: "src/main.ts",
    "acquire-document": "scripts/acquire-document.ts",
    "reconcile-acquisition": "scripts/reconcile-acquisition.ts",
    "nitro-ocr": "scripts/nitro-ocr.ts",
    "extract-figure": "scripts/extract-figure.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node22",
  splitting: false,
  clean: true,
  noExternal: [/.*/],
  onSuccess: async () => {
    for (const path of [
      "dist/index.js",
      "dist/acquire-document.js",
      "dist/reconcile-acquisition.js",
      "dist/nitro-ocr.js",
      "dist/extract-figure.js",
    ]) {
      const bundle = await readFile(path, "utf8");
      await writeFile(path, bundle.replace(/[ \t]+$/gm, ""));
    }
  },
});
