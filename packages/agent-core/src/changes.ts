import fs from "node:fs";
import {
  deleteFile,
  resolveInside,
  writeText,
} from "@beuden/file-system";
import { isForbiddenPath, isProtectedPath, normalizeRelPath, type IgnoreOptions } from "@beuden/ignore-manager";

export interface FileWrite {
  path: string;
  content: string;
}

export interface FilePatch {
  path: string;
  find: string;
  replace: string;
  all?: boolean;
}

export interface ChangeSet {
  files: FileWrite[];
  patches: FilePatch[];
  delete: string[];
  commitMessage?: string;
  note?: string;
}

export class ChangeApplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeApplyError";
  }
}

/** Normalize the loose JSON an AI model returns into a strict ChangeSet. */
export function normalizeChanges(raw: any): ChangeSet {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ChangeApplyError("AI response must be a JSON object with file changes.");
  }
  const files: FileWrite[] = [];
  if (Array.isArray(raw.files)) {
    for (const f of raw.files) {
      if (f && typeof f.path === "string" && typeof f.content === "string") {
        files.push({ path: f.path, content: f.content });
      } else if (f && typeof f.path === "string" && f.content == null) {
        throw new ChangeApplyError(`File entry for "${f.path}" is missing "content".`);
      }
    }
  } else if (raw.files && typeof raw.files === "object") {
    for (const [p, c] of Object.entries(raw.files)) {
      if (typeof p === "string" && typeof c === "string") files.push({ path: p, content: c });
    }
  }

  const patches: FilePatch[] = [];
  const rawPatches = Array.isArray(raw.patches) ? raw.patches : Array.isArray(raw.edits) ? raw.edits : [];
  for (const p of rawPatches) {
    if (p && typeof p.path === "string" && typeof p.find === "string" && typeof p.replace === "string") {
      patches.push({ path: p.path, find: p.find, replace: p.replace, all: Boolean(p.all) });
    } else {
      throw new ChangeApplyError('Each patch needs string fields "path", "find" and "replace".');
    }
  }

  let del: string[] = [];
  if (Array.isArray(raw.delete)) del = raw.delete.filter((d: any): d is string => typeof d === "string");
  else if (typeof raw.delete === "string") del = [raw.delete];

  const commitMessage =
    typeof raw.commitMessage === "string"
      ? raw.commitMessage.trim()
      : typeof raw.commit_message === "string"
        ? raw.commit_message.trim()
        : undefined;
  const note =
    typeof raw.note === "string" ? raw.note : typeof raw.summary === "string" ? raw.summary : undefined;

  if (!files.length && !patches.length && !del.length) {
    throw new ChangeApplyError('AI response did not include any changes ("files", "patches" or "delete").');
  }
  return { files, patches, delete: del, commitMessage, note };
}

function skipReason(rel: string, ignoreOptions: IgnoreOptions): string | null {
  if (rel === ".gitignore") return ".gitignore is managed by Beuden";
  if (isForbiddenPath(rel)) return "forbidden or protected path";
  if (isProtectedPath(rel, ignoreOptions.protectedRules ?? [])) return "user protected path";
  return null;
}

export interface ApplyResult {
  written: string[];
  deleted: string[];
  skipped: { path: string; reason: string }[];
  touched: string[];
}

/**
 * Apply AI-generated writes, patches and deletions safely.
 * Forbidden, protected and escaping paths are skipped. A patch whose "find"
 * text does not match throws ChangeApplyError so the fix loop can retry.
 */
export function applyChanges(root: string, changes: ChangeSet, ignoreOptions: IgnoreOptions = {}): ApplyResult {
  const written: string[] = [];
  const deleted: string[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const file of changes.files) {
    let rel: string;
    try {
      rel = resolveInside(root, file.path).rel;
    } catch {
      skipped.push({ path: file.path, reason: "path escapes the project folder" });
      continue;
    }
    if (!rel) {
      skipped.push({ path: file.path, reason: "empty path" });
      continue;
    }
    const reason = skipReason(rel, ignoreOptions);
    if (reason) {
      skipped.push({ path: rel, reason });
      continue;
    }
    try {
      const res = writeText(root, rel, file.content, ignoreOptions);
      written.push(res.rel);
    } catch (err: any) {
      if (err?.name === "ProtectedPathError" || err?.name === "PathEscapeError") {
        skipped.push({ path: rel, reason: err.message });
      } else {
        throw new ChangeApplyError(`Could not write ${rel}: ${err?.message ?? err}`);
      }
    }
  }

  for (const patch of changes.patches) {
    let rel: string;
    try {
      rel = resolveInside(root, patch.path).rel;
    } catch {
      skipped.push({ path: patch.path, reason: "path escapes the project folder" });
      continue;
    }
    if (!rel) {
      skipped.push({ path: patch.path, reason: "empty path" });
      continue;
    }
    const reason = skipReason(rel, ignoreOptions);
    if (reason) {
      skipped.push({ path: rel, reason });
      continue;
    }
    const { abs } = resolveInside(root, rel);
    let current: string;
    try {
      current = fs.readFileSync(abs, "utf8");
    } catch {
      throw new ChangeApplyError(`Patch failed: file does not exist: ${rel}. Create it with "files" instead.`);
    }
    if (!patch.find) throw new ChangeApplyError(`Patch failed for ${rel}: "find" text is empty.`);
    if (!current.includes(patch.find)) {
      throw new ChangeApplyError(
        `Patch failed for ${rel}: the "find" text was not found in the current file. Read the current content above and retry.`,
      );
    }
    const next = patch.all
      ? current.split(patch.find).join(patch.replace)
      : current.replace(patch.find, () => patch.replace);
    if (next !== current) {
      fs.writeFileSync(abs, next, "utf8");
      written.push(rel);
    }
  }

  for (const target of changes.delete) {
    let rel: string;
    try {
      rel = resolveInside(root, target).rel;
    } catch {
      skipped.push({ path: target, reason: "path escapes the project folder" });
      continue;
    }
    if (!rel) continue;
    const reason = skipReason(rel, ignoreOptions);
    if (reason) {
      skipped.push({ path: rel, reason });
      continue;
    }
    try {
      if (deleteFile(root, rel, ignoreOptions)) deleted.push(rel);
    } catch (err: any) {
      skipped.push({ path: rel, reason: err?.message ?? String(err) });
    }
  }

  const touched = [...new Set([...written.map(normalizeRelPath), ...deleted.map(normalizeRelPath)])];
  return { written: [...new Set(written)], deleted: [...new Set(deleted)], skipped, touched };
}
