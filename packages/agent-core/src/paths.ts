import fs from "node:fs";
import path from "node:path";

export const VERSION = "0.0.1";
export const RELEASE_NAME = "bdn v0.0.1";

export interface BeudenPaths {
  home: string;
  dbPath: string;
  dataDir: string;
  workspaceDir: string;
  zipsDir: string;
  locksDir: string;
  uploadsDir: string;
}

/** Repository root: packages/agent-core/src -> ../../.. */
export function repoRoot(): string {
  return path.resolve(import.meta.dir, "..", "..", "..");
}

export function getPaths(homeOverride?: string): BeudenPaths {
  const home = path.resolve(homeOverride || process.env.BEUDEN_HOME || repoRoot());
  const dataDir = path.join(home, "data");
  return {
    home,
    dbPath: path.join(dataDir, "beuden.db"),
    dataDir,
    workspaceDir: path.join(home, "workspace"),
    zipsDir: path.join(dataDir, "zips"),
    locksDir: path.join(dataDir, "locks"),
    uploadsDir: path.join(dataDir, "uploads"),
  };
}

export function ensureRuntimeDirs(paths: BeudenPaths): void {
  for (const dir of [paths.dataDir, paths.workspaceDir, paths.zipsDir, paths.locksDir, paths.uploadsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
