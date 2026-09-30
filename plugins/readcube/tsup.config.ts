import { defineConfig } from "tsup";

// Bundle every dependency so dist/index.js runs from a plugin cache copy without node_modules.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  clean: true,
  noExternal: [/.*/],
});
