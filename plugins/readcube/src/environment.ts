import { execFile } from "node:child_process";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readAppVersion(infoPlist: string): Promise<string | null> {
  if (!(await exists(infoPlist))) return null;
  try {
    const { stdout } = await execFileAsync("/usr/bin/plutil", [
      "-extract",
      "CFBundleShortVersionString",
      "raw",
      infoPlist,
    ]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export type ReadCubeEnvironment = {
  app: { installed: boolean; path: string; version: string | null };
  applicationSupport: { exists: boolean; path: string };
  configuredLibraryPaths: string[];
  legacyDatabases: Array<{ path: string; modifiedAt: string; sizeBytes: number }>;
  warning: string | null;
};

export async function inspectEnvironment(): Promise<ReadCubeEnvironment> {
  const userHome = homedir();
  const appPath = "/Applications/ReadCube.app";
  const infoPlist = path.join(appPath, "Contents", "Info.plist");
  const applicationSupportPath = path.join(userHome, "Library", "Application Support", "ReadCube");
  const supportExists = await exists(applicationSupportPath);
  const entries = supportExists ? await readdir(applicationSupportPath, { withFileTypes: true }) : [];

  const legacyDatabases = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && /^[0-9a-f-]+\.db$/i.test(entry.name))
      .map(async (entry) => {
        const databasePath = path.join(applicationSupportPath, entry.name);
        const details = await stat(databasePath);
        return { path: databasePath, modifiedAt: details.mtime.toISOString(), sizeBytes: details.size };
      }),
  );

  const configFiles = entries
    .filter((entry) => entry.isFile() && /^config_[0-9a-f-]+\.json$/i.test(entry.name))
    .map((entry) => path.join(applicationSupportPath, entry.name));
  const configuredLibraryPaths: string[] = [];
  for (const configFile of configFiles) {
    try {
      const config = JSON.parse(await readFile(configFile, "utf8")) as Record<string, unknown>;
      if (typeof config.libraryPath === "string" && !configuredLibraryPaths.includes(config.libraryPath)) {
        configuredLibraryPaths.push(config.libraryPath);
      }
    } catch {
      // A malformed legacy config is evidence to report by omission, not a reason to fail inspection.
    }
  }

  return {
    app: { installed: await exists(appPath), path: appPath, version: await readAppVersion(infoPlist) },
    applicationSupport: { exists: supportExists, path: applicationSupportPath },
    configuredLibraryPaths,
    legacyDatabases,
    warning:
      legacyDatabases.length > 0
        ? "Legacy SQLite databases were found. They are reported for diagnostics only and must not be treated as current library state."
        : null,
  };
}
