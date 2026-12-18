import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import {
  isForbiddenPath,
  isProtectedPath,
  normalizeRelPath,
  shouldExclude,
  type IgnoreOptions,
} from "@beuden/ignore-manager";

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

export class ProtectedPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtectedPathError";
  }
}

/** Resolve a relative path inside root. Throws when the path escapes root. */
export function resolveInside(root: string, relInput: string): { abs: string; rel: string } {
  const rootAbs = path.resolve(root);
  const cleaned = String(relInput ?? "").replace(/\\/g, "/");
  const abs = path.resolve(rootAbs, cleaned);
  const relRaw = path.relative(rootAbs, abs);
  const rel = relRaw.replace(/\\/g, "/");
  if (rel === "") return { abs, rel: "" };
  if (rel.startsWith("..") || path.isAbsolute(relRaw)) {
    throw new PathEscapeError(`Path escapes the project folder: ${relInput}`);
  }
  return { abs, rel };
}

export function exists(root: string, rel: string): boolean {
  try {
    const { abs } = resolveInside(root, rel);
    return fs.existsSync(abs);
  } catch {
    return false;
  }
}

export function readText(root: string, rel: string): string {
  const { abs } = resolveInside(root, rel);
  return fs.readFileSync(abs, "utf8");
}

export function statSafe(root: string, rel: string): fs.Stats | null {
  try {
    const { abs } = resolveInside(root, rel);
    return fs.statSync(abs);
  } catch {
    return null;
  }
}

export interface WriteResult {
  abs: string;
  rel: string;
  changed: boolean;
}

/**
 * Write a UTF-8 file inside the project. Blocks .git internals, node_modules,
 * .env* files, protected user paths and .gitignore (managed by ignore-manager).
 */
export function writeText(
  root: string,
  relInput: string,
  content: string,
  ignoreOptions: IgnoreOptions = {},
): WriteResult {
  const { abs, rel } = resolveInside(root, relInput);
  if (!rel) throw new ProtectedPathError("Cannot write to the project root as a file.");
  if (rel === ".gitignore") {
    throw new ProtectedPathError(".gitignore is managed by Beuden's ignore manager.");
  }
  if (isForbiddenPath(rel)) {
    throw new ProtectedPathError(`Refusing to write protected path: ${rel}`);
  }
  if (isProtectedPath(rel, ignoreOptions.protectedRules ?? [])) {
    throw new ProtectedPathError(`Refusing to write user protected path: ${rel}`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let previous: string | null = null;
  try {
    previous = fs.readFileSync(abs, "utf8");
  } catch {
    previous = null;
  }
  if (previous === content) return { abs, rel, changed: false };
  fs.writeFileSync(abs, content, "utf8");
  return { abs, rel, changed: true };
}

/** Delete a file inside the project while respecting protection rules. */
export function deleteFile(root: string, relInput: string, ignoreOptions: IgnoreOptions = {}): boolean {
  const { abs, rel } = resolveInside(root, relInput);
  if (!rel) return false;
  if (rel === ".gitignore") throw new ProtectedPathError(".gitignore is managed by Beuden.");
  if (isForbiddenPath(rel)) throw new ProtectedPathError(`Refusing to delete protected path: ${rel}`);
  if (isProtectedPath(rel, ignoreOptions.protectedRules ?? [])) {
    throw new ProtectedPathError(`Refusing to delete user protected path: ${rel}`);
  }
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    fs.unlinkSync(abs);
    return true;
  } catch {
    return false;
  }
}

/** List all safe, non-ignored files (relative POSIX paths), sorted. */
export function listFiles(root: string, ignoreOptions: IgnoreOptions = {}, opts: { maxFiles?: number } = {}): string[] {
  const max = opts.maxFiles ?? 5000;
  const out: string[] = [];
  const walk = (absDir: string, relDir: string) => {
    if (out.length >= max) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= max) break;
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (shouldExclude(rel, ignoreOptions)) continue;
      if (entry.isDirectory()) walk(path.join(absDir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(path.resolve(root), "");
  return out;
}

export interface TreeNode {
  path: string;
  name: string;
  type: "file" | "dir";
  depth: number;
  size?: number;
}

/** Tree for UI and prompts, derived from the safe file list. */
export function listTree(
  root: string,
  ignoreOptions: IgnoreOptions = {},
  opts: { maxEntries?: number } = {},
): TreeNode[] {
  const maxEntries = opts.maxEntries ?? 400;
  const files = listFiles(root, ignoreOptions, { maxFiles: 3000 });
  const rootAbs = path.resolve(root);
  const entries = new Map<string, TreeNode>();
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const dirPath = parts.slice(0, i + 1).join("/");
      if (!entries.has(dirPath)) {
        entries.set(dirPath, { path: dirPath, name: parts[i], type: "dir", depth: i });
      }
    }
    let size: number | undefined;
    try {
      size = fs.statSync(path.join(rootAbs, file)).size;
    } catch {
      size = undefined;
    }
    entries.set(file, { path: file, name: parts[parts.length - 1], type: "file", depth: parts.length - 1, size });
  }
  const sorted = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  return sorted.slice(0, maxEntries);
}

/** Create a clean zip of the project: excludes ignored, protected and forbidden files. */
export async function createZip(
  root: string,
  zipPath: string,
  ignoreOptions: IgnoreOptions = {},
): Promise<{ zipPath: string; fileCount: number; bytes: number }> {
  const rootAbs = path.resolve(root);
  const zip = new JSZip();
  const files = listFiles(rootAbs, ignoreOptions, { maxFiles: 20000 });
  for (const rel of files) {
    try {
      zip.file(rel, fs.readFileSync(path.join(rootAbs, rel)));
    } catch {
      /* skip unreadable file */
    }
  }
  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  fs.mkdirSync(path.dirname(path.resolve(zipPath)), { recursive: true });
  fs.writeFileSync(zipPath, buffer);
  return { zipPath: path.resolve(zipPath), fileCount: files.length, bytes: buffer.length };
}

/** Extract a zip into destDir safely (zip-slip protection, skips junk entries). */
export async function extractZip(
  zipPath: string,
  destDir: string,
): Promise<{ files: string[]; skipped: string[] }> {
  const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
  fs.mkdirSync(destDir, { recursive: true });
  const files: string[] = [];
  const skipped: string[] = [];
  const entries = Object.values(zip.files);
  for (const entry of entries) {
    const rawName = entry.name.replace(/\\/g, "/");
    if (entry.dir) continue;
    if (rawName.startsWith("__MACOSX/") || rawName.endsWith(".DS_Store") || rawName.includes("/__MACOSX/")) {
      skipped.push(rawName);
      continue;
    }
    let resolved: { abs: string; rel: string };
    try {
      resolved = resolveInside(destDir, rawName);
    } catch {
      skipped.push(rawName);
      continue;
    }
    if (!resolved.rel) continue;
    try {
      const data = await entry.async("nodebuffer");
      fs.mkdirSync(path.dirname(resolved.abs), { recursive: true });
      fs.writeFileSync(resolved.abs, data);
      files.push(resolved.rel);
    } catch {
      skipped.push(rawName);
    }
  }
  return { files, skipped };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function isTextFile(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

export const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".markdown", ".txt", ".css", ".scss",
  ".sass", ".less", ".html", ".htm", ".vue", ".svelte", ".py", ".rb", ".php", ".go", ".rs", ".java",
  ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".sh", ".bash", ".bat", ".ps1", ".yml", ".yaml", ".toml",
  ".xml", ".svg", ".sql", ".graphql", ".gql", ".ini", ".cfg", ".env.example", ".gitignore", ".csv",
  ".tsv", ".lock", ".mjs", ".mts", ".cts", ".dart", ".swift", ".lua", ".r",
]);

export { isForbiddenPath, isProtectedPath, shouldExclude, normalizeRelPath };
