import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

// Finds a Poppler executable on PATH. A missing tool is an error, not a skip: install Poppler (Homebrew: poppler, apt: poppler-utils).
export function popplerTool(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* try the next PATH entry */
    }
  }
  throw new Error(`${name} not found on PATH; install Poppler (Homebrew: poppler, apt: poppler-utils)`);
}
