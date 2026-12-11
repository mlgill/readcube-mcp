import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Skills and docs ship as instructions an agent follows; a broken relative link sends it to a file that does not exist.
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
async function markdownFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await markdownFiles(path)));
    else if (entry.name.endsWith(".md")) files.push(path);
  }
  return files;
}

test("relative Markdown links in the plugin and docs resolve to files inside the repository", async () => {
  const broken: string[] = [];
  for (const file of [
    ...(await markdownFiles(join(root, "plugins", "readcube"))),
    ...(await markdownFiles(join(root, "docs"))),
  ]) {
    const text = (await readFile(file, "utf8")).replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");
    const targets = [
      ...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g),
      ...text.matchAll(/^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm),
    ].flatMap((match) => (match[1] ? [match[1]] : []));
    for (const target of targets) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
      const path = resolve(dirname(file), decodeURIComponent(target.replace(/#.*/, "")));
      if (!(path === root || path.startsWith(root + sep)) || !existsSync(path))
        broken.push(`${relative(root, file)} -> ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});
