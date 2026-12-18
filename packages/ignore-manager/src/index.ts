import fs from "node:fs";
import path from "node:path";

export interface IgnoreTemplate {
  id: string;
  title: string;
  description: string;
  lines: string[];
}

/** Hard rule: these are never committed, never zipped, and never written by the agent. */
export const HARD_IGNORED_DIRS = new Set(["node_modules", ".git", ".beuden"]);
export const HARD_PATTERNS = ["node_modules/", ".env", ".env.*"];

export const TEMPLATES: Record<string, IgnoreTemplate> = {
  generic: {
    id: "generic",
    title: "Generic",
    description: "Common OS, editor, log and secret files.",
    lines: [".DS_Store", "Thumbs.db", "*.log", ".env", ".env.*", "*.pem", "*.key", ".idea/", ".vscode/"],
  },
  node: {
    id: "node",
    title: "Node.js",
    description: "Node.js dependencies, build output and coverage.",
    lines: [
      "node_modules/",
      "dist/",
      "build/",
      "coverage/",
      "*.tsbuildinfo",
      "npm-debug.log*",
      "yarn-error.log*",
      "pnpm-debug.log*",
      ".env",
      ".env.*",
    ],
  },
  nextjs: {
    id: "nextjs",
    title: "Next.js",
    description: "Next.js build output, caches and env files.",
    lines: [
      "node_modules/",
      ".next/",
      "out/",
      "dist/",
      "build/",
      "coverage/",
      ".vercel/",
      ".env",
      ".env.*",
      "*.tsbuildinfo",
    ],
  },
  bun: {
    id: "bun",
    title: "Bun",
    description: "Bun install cache and build output.",
    lines: ["node_modules/", "dist/", ".bun/", "*.tsbuildinfo", ".env", ".env.*"],
  },
  python: {
    id: "python",
    title: "Python",
    description: "Python caches, virtual environments and build output.",
    lines: [
      "__pycache__/",
      "*.py[cod]",
      "*.pyo",
      ".venv/",
      "venv/",
      "env/",
      ".pytest_cache/",
      ".mypy_cache/",
      ".ruff_cache/",
      "dist/",
      "build/",
      "*.egg-info/",
      ".env",
      ".env.*",
    ],
  },
  go: {
    id: "go",
    title: "Go",
    description: "Go binaries, vendor and test output.",
    lines: ["bin/", "vendor/", "*.exe", "*.test", "*.out", ".env", ".env.*"],
  },
  rust: {
    id: "rust",
    title: "Rust",
    description: "Rust build output.",
    lines: ["target/", "**/*.rs.bk", ".env", ".env.*"],
  },
  java: {
    id: "java",
    title: "Java",
    description: "Java build output and Gradle caches.",
    lines: ["target/", "build/", ".gradle/", "*.class", ".env", ".env.*"],
  },
};

export interface IgnoreOptions {
  /** User protected paths (from the database). */
  protectedRules?: string[];
  /** Current .gitignore content of the project. */
  gitignoreContent?: string;
}

export function normalizeRelPath(input: string): string {
  let p = String(input ?? "").replace(/\\/g, "/").trim();
  p = p.replace(/^\.\//, "");
  p = p.replace(/\/+/g, "/");
  p = p.replace(/\/+$/, "");
  if (p.startsWith("/")) p = p.slice(1);
  return p;
}

/** Normalize a user supplied protected path. Rejects empty paths and parent traversal. */
export function normalizeRulePath(input: string): string {
  const p = normalizeRelPath(input);
  if (!p) throw new Error("Path cannot be empty.");
  const segments = p.split("/");
  if (segments.some((s) => s === ".." || s === ".")) {
    throw new Error(`Invalid protected path (parent traversal is not allowed): ${input}`);
  }
  if (/^[a-zA-Z]:/.test(p)) throw new Error(`Protected path must be relative to the project: ${input}`);
  return p;
}

export function isForbiddenPath(relInput: string): boolean {
  const rel = normalizeRelPath(relInput);
  if (!rel) return false;
  const segments = rel.split("/");
  for (const seg of segments) {
    if (HARD_IGNORED_DIRS.has(seg)) return true;
  }
  const base = segments[segments.length - 1];
  if (base === ".env" || base.startsWith(".env.")) return true;
  return false;
}

const CASE_INSENSITIVE = process.platform === "win32";

function globToRegexSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Match one gitignore-style pattern against a project relative path. */
export function matchesGlob(relInput: string, rawPattern: string): boolean {
  let pattern = rawPattern.trim();
  if (!pattern || pattern.startsWith("#")) return false;
  pattern = pattern.replace(/\/+$/, "");
  if (!pattern) return false;
  let anchored = false;
  if (pattern.startsWith("/")) {
    anchored = true;
    pattern = pattern.slice(1);
  } else if (pattern.includes("/")) {
    anchored = true;
  }
  const source = globToRegexSource(pattern);
  const regex = anchored
    ? new RegExp(`^${source}(?:/.*)?$`, CASE_INSENSITIVE ? "i" : "")
    : new RegExp(`(?:^|/)${source}(?:/.*)?$`, CASE_INSENSITIVE ? "i" : "");
  const rel = normalizeRelPath(relInput);
  return regex.test(rel);
}

/** Evaluate a .gitignore file's content for one relative path (handles negation). */
export function isIgnoredByGitignore(relInput: string, content: string): boolean {
  if (!content) return false;
  let ignored = false;
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    if (matchesGlob(relInput, line)) ignored = !negated;
  }
  return ignored;
}

export function isProtectedPath(relInput: string, rules: string[] = []): boolean {
  const rel = normalizeRelPath(relInput);
  if (!rel || !rules?.length) return false;
  for (const rule of rules) {
    const normalized = normalizeRelPath(rule);
    if (!normalized) continue;
    if (rel === normalized) return true;
    if (matchesGlob(rel, normalized)) return true;
    if (rel.toLowerCase().startsWith(normalized.toLowerCase() + "/")) return true;
  }
  return false;
}

/** True when a path must be excluded from zips, AI context and git commits. */
export function shouldExclude(relInput: string, opts: IgnoreOptions = {}): boolean {
  const rel = normalizeRelPath(relInput);
  if (!rel) return false;
  if (isForbiddenPath(rel)) return true;
  if (isProtectedPath(rel, opts.protectedRules)) return true;
  if (opts.gitignoreContent && isIgnoredByGitignore(rel, opts.gitignoreContent)) return true;
  return false;
}

function readDirNames(projectDir: string): string[] {
  try {
    return fs.readdirSync(projectDir).map((n) => n.toLowerCase());
  } catch {
    return [];
  }
}

function readPackageJson(projectDir: string): Record<string, any> | null {
  try {
    const raw = fs.readFileSync(path.join(projectDir, "package.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Detect which ignore templates fit a project. */
export function detectTemplates(projectDir: string, fileNames?: string[]): string[] {
  const names = fileNames ? fileNames.map((n) => n.toLowerCase()) : readDirNames(projectDir);
  const has = (name: string) => names.includes(name);
  const found: string[] = ["generic"];
  const pkg = fileNames ? null : readPackageJson(projectDir);
  const deps = pkg ? { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) } : {};

  const isNode =
    has("package.json") ||
    has("bun.lock") ||
    has("bun.lockb") ||
    has("pnpm-lock.yaml") ||
    has("yarn.lock") ||
    has("package-lock.json");
  if (isNode) {
    if (deps.next || has("next.config.js") || has("next.config.mjs") || has("next.config.ts")) found.push("nextjs");
    else if (has("bun.lock") || has("bun.lockb")) found.push("bun");
    else found.push("node");
  }
  const isPython =
    has("requirements.txt") ||
    has("pyproject.toml") ||
    has("setup.py") ||
    has("manage.py") ||
    names.some((n) => n.endsWith(".py"));
  if (isPython) found.push("python");
  if (has("go.mod")) found.push("go");
  if (has("cargo.toml")) found.push("rust");
  if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts")) found.push("java");
  return [...new Set(found)];
}

export interface EnsureGitignoreResult {
  path: string;
  content: string;
  changed: boolean;
  added: string[];
  templates: string[];
}

/**
 * Create or update the project's .gitignore. Preserves existing lines and
 * appends only the missing safety lines, templates and protected paths.
 */
export function ensureGitignore(
  projectDir: string,
  opts: { templates?: string[]; extraPatterns?: string[] } = {},
): EnsureGitignoreResult {
  const templates = opts.templates?.length ? opts.templates : detectTemplates(projectDir);
  const desired: string[] = [];
  const seen = new Set<string>();
  const push = (line: string) => {
    const clean = line.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    desired.push(clean);
  };

  push("# Beuden managed safety rules (bdn) - do not remove");
  for (const line of HARD_PATTERNS) push(line);
  for (const id of templates) {
    const template = TEMPLATES[id];
    if (!template) continue;
    for (const line of template.lines) push(line);
  }
  for (const extra of opts.extraPatterns ?? []) {
    try {
      push(normalizeRulePath(extra));
    } catch {
      /* ignore invalid extra pattern */
    }
  }

  const file = path.join(projectDir, ".gitignore");
  let existing = "";
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch {
    existing = "";
  }
  const existingLines = new Set(
    existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const added = desired.filter((l) => !existingLines.has(l));
  let changed = false;
  let content = existing;
  if (added.length > 0) {
    changed = true;
    const base = existing.length && !existing.endsWith("\n") ? existing + "\n" : existing;
    const prefix = base.length ? base + "\n" : "";
    content = prefix + added.join("\n") + "\n";
    fs.writeFileSync(file, content, "utf8");
  } else if (!existing) {
    // Only comments would have been added; write header-free file if empty.
    content = "";
  }
  return { path: file, content, changed, added, templates };
}

/** Remove exact patterns from .gitignore (used when a protected rule is removed). */
export function removeGitignoreLines(projectDir: string, patterns: string[]): number {
  const file = path.join(projectDir, ".gitignore");
  let existing: string;
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch {
    return 0;
  }
  const targets = new Set(patterns.map((p) => normalizeRelPath(p)));
  const kept: string[] = [];
  let removed = 0;
  for (const line of existing.split(/\r?\n/)) {
    if (targets.has(normalizeRelPath(line.trim()))) removed++;
    else kept.push(line);
  }
  if (removed > 0) fs.writeFileSync(file, kept.join("\n"), "utf8");
  return removed;
}

export function listHardRules(): string[] {
  return [
    "Never commit node_modules/",
    "Never commit .env or .env.* files",
    "Never commit .git internals",
    "Never commit user protected paths",
  ];
}
