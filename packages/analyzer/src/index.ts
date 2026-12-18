import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".nuxt", ".svelte-kit",
  "__pycache__", ".venv", "venv", "env", "target", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".idea", ".vscode", ".turbo", ".beuden", "vendor", ".cache",
]);

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".cs": "C#",
  ".rb": "Ruby", ".php": "PHP", ".html": "HTML", ".htm": "HTML", ".css": "CSS", ".scss": "CSS",
  ".sass": "CSS", ".less": "CSS", ".vue": "Vue", ".svelte": "Svelte", ".json": "JSON", ".md": "Markdown",
  ".sh": "Shell", ".bash": "Shell", ".bat": "Batch", ".ps1": "PowerShell", ".sql": "SQL",
  ".c": "C", ".h": "C", ".cpp": "C++", ".hpp": "C++", ".swift": "Swift", ".dart": "Dart", ".lua": "Lua",
  ".yml": "YAML", ".yaml": "YAML", ".toml": "TOML", ".xml": "XML",
};

const TEST_FILE_RE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]+\.py|[^/]+_test\.(py|go|rb))$/i;

export interface TestsInfo {
  detected: boolean;
  files: string[];
  scripts: string[];
}

export interface ProjectAnalysis {
  kind: "project";
  name: string;
  path: string;
  fileCount: number;
  totalBytes: number;
  techStack: string[];
  languages: string[];
  frameworks: string[];
  packageManager: string | null;
  entryPoints: string[];
  tests: TestsInfo;
  scripts: Record<string, string>;
  dependencies: string[];
  structure: string[];
  problems: string[];
  hasReadme: boolean;
  hasGitignore: boolean;
  envFiles: string[];
  nodeModulesPresent: boolean;
  summary: string;
}

export interface FileAnalysis {
  kind: "file";
  name: string;
  path: string;
  ext: string;
  bytes: number;
  type: string;
  lines?: number;
  rows?: number;
  columns?: number;
  keys?: string[];
  preview: string;
  summary: string;
}

export interface ZipAnalysis {
  kind: "zip";
  name: string;
  path: string;
  bytes: number;
  entryCount: number;
  techStack: string[];
  frameworks: string[];
  packageManager: string | null;
  entryPoints: string[];
  tests: TestsInfo;
  structure: string[];
  problems: string[];
  summary: string;
}

export type Analysis = ProjectAnalysis | FileAnalysis | ZipAnalysis;

function safeReadJson(file: string): { value: Record<string, any> | null; error?: string } {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { value: null, error: "package.json is not a JSON object" };
    }
    return { value: parsed };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { value: null };
    return { value: null, error: `package.json is not valid JSON: ${err?.message ?? err}` };
  }
}

function languageFor(rel: string): string | undefined {
  return LANGUAGE_BY_EXT[path.extname(rel).toLowerCase()];
}

function detectPackageManager(names: string[], pkg: Record<string, any> | null): string | null {
  const lower = names.map((n) => n.toLowerCase());
  if (lower.includes("bun.lock") || lower.includes("bun.lockb")) return "bun";
  if (lower.includes("pnpm-lock.yaml")) return "pnpm";
  if (lower.includes("yarn.lock")) return "yarn";
  if (lower.includes("package-lock.json")) return "npm";
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : null;
  if (declared) return declared;
  if (The_has(lower, "package.json")) return "npm";
  if (lower.includes("requirements.txt") || lower.includes("pyproject.toml")) return "pip";
  if (lower.includes("poetry.lock")) return "poetry";
  if (lower.includes("uv.lock")) return "uv";
  if (lower.includes("go.mod")) return "go";
  if (lower.includes("cargo.toml")) return "cargo";
  return null;
}

function The_has(list: string[], item: string): boolean {
  return list.includes(item);
}

function stackFromPackage(pkg: Record<string, any> | null, deps: string[], frameworks: string[], stack: string[]): void {
  if (!pkg) return;
  const addStack = (s: string) => {
    if (!stack.includes(s)) stack.push(s);
  };
  const addFw = (f: string) => {
    if (!frameworks.includes(f)) frameworks.push(f);
  };
  addStack("Node.js");
  const depSet = new Set(deps);
  if (depSet.has("typescript")) addStack("TypeScript");
  const mappings: [string, string][] = [
    ["next", "Next.js"], ["react", "React"], ["vue", "Vue"], ["nuxt", "Nuxt"], ["svelte", "Svelte"],
    ["@sveltejs/kit", "SvelteKit"], ["express", "Express"], ["fastify", "Fastify"], ["@nestjs/core", "NestJS"],
    ["hono", "Hono"], ["vite", "Vite"], ["tailwindcss", "Tailwind CSS"], ["prisma", "Prisma"],
    ["drizzle-orm", "Drizzle ORM"], ["mongoose", "Mongoose"], ["electron", "Electron"],
    ["react-native", "React Native"], ["expo", "Expo"], ["jest", "Jest"], ["vitest", "Vitest"],
    ["mocha", "Mocha"], ["playwright", "Playwright"], ["@playwright/test", "Playwright"],
    ["better-sqlite3", "SQLite"], ["sqlite3", "SQLite"], ["typescript", "TypeScript"],
  ];
  for (const [dep, label] of mappings) {
    if (depSet.has(dep)) {
      addFw(label);
      if (!["TypeScript", "SQLite", "Jest", "Vitest", "Mocha", "Playwright", "Tailwind CSS"].includes(label)) {
        addStack(label);
      }
    }
  }
}

function testFilesOf(files: string[]): string[] {
  return files.filter((f) => TEST_FILE_RE.test(f));
}

function structureLines(files: string[]): string[] {
  const dirs = new Set<string>();
  const tops = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length === 1) tops.add(f);
    else {
      tops.add(parts[0] + "/");
      dirs.add(parts[0] + "/");
    }
  }
  return [...tops].sort((a, b) => {
    const aDir = a.endsWith("/");
    const bDir = b.endsWith("/");
    if (aDir !== bDir) return aDir ? -1 : 1;
    return a.localeCompare(b);
  });
}

function summarizeProject(a: Omit<ProjectAnalysis, "summary">): string {
  const lines: string[] = [];
  lines.push(`Project: ${a.name}`);
  lines.push(`Path: ${a.path}`);
  lines.push(`Files: ${a.fileCount} (${(a.totalBytes / 1024).toFixed(1)} KB)`);
  lines.push(`Tech stack: ${a.techStack.length ? a.techStack.join(", ") : "Unknown / not detected"}`);
  if (a.languages.length) lines.push(`Languages: ${a.languages.join(", ")}`);
  if (a.frameworks.length) lines.push(`Frameworks & tools: ${a.frameworks.join(", ")}`);
  lines.push(`Package manager: ${a.packageManager ?? "none detected"}`);
  lines.push(`Entry points: ${a.entryPoints.length ? a.entryPoints.join(", ") : "none detected"}`);
  lines.push(
    `Tests: ${a.tests.detected ? `yes (${a.tests.files.length} files${a.tests.scripts.length ? `, scripts: ${a.tests.scripts.join(", ")}` : ""})` : "not detected"}`,
  );
  if (Object.keys(a.scripts).length) {
    lines.push(`Scripts: ${Object.entries(a.scripts).map(([k, v]) => `${k}="${v}"`).join("; ")}`);
  }
  lines.push(`Git: ${a.hasGitignore ? ".gitignore present" : "no .gitignore"}`);
  lines.push(`Structure: ${a.structure.slice(0, 16).join("  ")}${a.structure.length > 16 ? " ..." : ""}`);
  if (a.problems.length) {
    lines.push("Potential problems:");
    for (const p of a.problems) lines.push(`  - ${p}`);
  } else {
    lines.push("Potential problems: none found");
  }
  return lines.join("\n");
}

function analyzeProject(dir: string): ProjectAnalysis {
  const root = path.resolve(dir);
  const files: string[] = [];
  let totalBytes = 0;
  const names = fs.readdirSync(root);
  const lowerNames = names.map((n) => n.toLowerCase());
  const nodeModulesPresent = lowerNames.includes("node_modules");

  const walk = (absDir: string, relDir: string) => {
    if (files.length >= 4000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= 4000) break;
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        files.push(rel);
        try {
          totalBytes += fs.statSync(path.join(absDir, entry.name)).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(root, "");
  files.sort();
  const lowerFiles = files.map((f) => f.toLowerCase());

  const { value: pkg, error: pkgError } = safeReadJson(path.join(root, "package.json"));
  const deps = pkg ? [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})] : [];

  const techStack: string[] = [];
  const frameworks: string[] = [];
  const addStack = (s: string) => {
    if (!techStack.includes(s)) techStack.push(s);
  };
  const addFw = (f: string) => {
    if (!frameworks.includes(f)) frameworks.push(f);
  };
  stackFromPackage(pkg, deps, frameworks, techStack);
  const hasTs = lowerFiles.some((f) => f.endsWith(".ts") || f.endsWith(".tsx") || f.endsWith("tsconfig.json"));
  if (hasTs && !techStack.includes("TypeScript")) addStack("TypeScript");

  const isPython = lowerFiles.some(
    (f) => f === "requirements.txt" || f === "pyproject.toml" || f === "setup.py" || f.endsWith(".py"),
  );
  if (isPython) {
    addStack("Python");
    const reqText = ["requirements.txt", "pyproject.toml"].map((f) => {
      try {
        return fs.readFileSync(path.join(root, f), "utf8").toLowerCase();
      } catch {
        return "";
      }
    }).join("\n");
    const pyMappings: [string, RegExp][] = [
      ["Django", /django|manage\.py/],
      ["Flask", /\bflask\b/],
      ["FastAPI", /fastapi/],
      ["Pytest", /pytest/],
    ];
    for (const [label, rx] of pyMappings) {
      const hasManage = lowerNames.includes("manage.py") && label === "Django";
      const hasPytestFiles = lowerFiles.some((f) => f.includes("test_") || f.endsWith("_test.py")) && label === "Pytest";
      if (rx.test(reqText) || hasManage || hasPytestFiles) {
        addFw(label);
        addStack(label);
      }
    }
  }
  if (lowerNames.includes("go.mod")) addStack("Go");
  if (lowerNames.includes("cargo.toml")) addStack("Rust");
  if (lowerNames.includes("pom.xml") || lowerNames.includes("build.gradle") || lowerNames.includes("build.gradle.kts")) {
    addStack("Java");
  }
  if (lowerNames.includes("gemfile")) addStack("Ruby");
  if (lowerNames.includes("composer.json")) addStack("PHP");
  if (deps.includes("better-sqlite3") || lowerFiles.some((f) => f.endsWith(".sqlite") || f.endsWith(".db"))) {
    addStack("SQLite");
  }

  const languages = [...new Set(files.map(languageFor).filter(Boolean) as string[])];

  const scriptsRaw = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(scriptsRaw)) {
    if (typeof v === "string") scripts[k] = v;
  }
  const testScripts = Object.keys(scripts).filter((k) => /test/i.test(k));

  const entryCandidates = new Set<string>();
  if (pkg) {
    if (typeof pkg.main === "string") entryCandidates.add(pkg.main.replace(/^\.\//, ""));
    if (typeof pkg.module === "string") entryCandidates.add(pkg.module.replace(/^\.\//, ""));
    if (typeof pkg.bin === "string") entryCandidates.add(pkg.bin.replace(/^\.\//, ""));
    else if (pkg.bin && typeof pkg.bin === "object") {
      for (const v of Object.values(pkg.bin)) if (typeof v === "string") entryCandidates.add(v.replace(/^\.\//, ""));
    }
  }
  const commonEntries = [
    "src/index.ts", "src/index.tsx", "src/index.js", "src/main.ts", "src/main.tsx", "src/main.js",
    "src/app.ts", "src/server.ts", "src/App.tsx", "src/App.jsx", "index.ts", "index.js", "index.html",
    "server.js", "server.ts", "app.js", "app.ts", "main.py", "app.py", "manage.py", "main.go",
    "src/main.rs", "src/App.svelte", "pages/index.tsx", "app/page.tsx", "app/page.jsx", "app/page.js",
    "src/app/page.tsx", "public/index.html",
  ];
  for (const c of commonEntries) if (files.includes(c)) entryCandidates.add(c);
  const entryPoints = [...entryCandidates].filter((e) => files.includes(e)).slice(0, 10);
  const missingEntries = [...entryCandidates].filter((e) => !files.includes(e));
  for (const m of missingEntries) entryCandidates.delete(m);

  const testsFound = testFilesOf(files);
  const tests: TestsInfo = {
    detected: testsFound.length > 0 || testScripts.length > 0,
    files: testsFound.slice(0, 20),
    scripts: testScripts,
  };

  const hasReadme = lowerNames.some((n) => n.startsWith("readme"));
  const hasGitignore = lowerNames.includes(".gitignore");
  const envFiles = names.filter((n) => n === ".env" || n.startsWith(".env.")).filter((n) => n !== ".env.example");

  const problems: string[] = [];
  if (pkgError) problems.push(pkgError);
  if (!hasReadme) problems.push("No README file found.");
  if (!hasGitignore) problems.push("No .gitignore file found - secrets or dependencies could be committed.");
  if (nodeModulesPresent) problems.push("node_modules is present - keep it ignored and out of commits/zips.");
  if (envFiles.length) problems.push(`Environment files present (${envFiles.join(", ")}) - never commit secrets.`);
  if (!tests.detected) problems.push("No tests or test script detected.");
  if (!pkg && !isPython && files.length > 0 && !lowerNames.some((n) => ["go.mod", "cargo.toml", "pom.xml", "composer.json", "gemfile"].includes(n))) {
    if (!entryPoints.length) problems.push("No package manifest detected.");
  }
  if (files.length === 0) problems.push("Project folder is empty.");

  const base: Omit<ProjectAnalysis, "summary"> = {
    kind: "project",
    name: path.basename(root),
    path: root,
    fileCount: files.length,
    totalBytes,
    techStack,
    languages,
    frameworks,
    packageManager: detectPackageManager(names, pkg),
    entryPoints,
    tests,
    scripts,
    dependencies: deps.sort(),
    structure: structureLines(files),
    problems,
    hasReadme,
    hasGitignore,
    envFiles,
    nodeModulesPresent,
  };
  return { ...base, summary: summarizeProject(base) };
}

async function analyzeZip(file: string): Promise<ZipAnalysis> {
  const abs = path.resolve(file);
  const bytes = fs.statSync(abs).size;
  const zip = await JSZip.loadAsync(fs.readFileSync(abs));
  const allNames = Object.values(zip.files).map((e) => e.name.replace(/\\/g, "/"));
  const files = allNames.filter(
    (n) => !n.endsWith("/") && !n.startsWith("__MACOSX/") && !n.includes("/__MACOSX/") && !n.endsWith(".DS_Store"),
  );
  const pkgEntry = Object.values(zip.files).find(
    (e) => !e.dir && /^(?:[^/]+\/)?package\.json$/.test(e.name.replace(/\\/g, "/")),
  );
  let pkg: Record<string, any> | null = null;
  let pkgError: string | undefined;
  if (pkgEntry) {
    try {
      pkg = JSON.parse(await pkgEntry.async("string"));
    } catch (err: any) {
      pkgError = `package.json in zip is not valid JSON: ${err?.message ?? err}`;
    }
  }
  const names = files.map((f) => path.basename(f));
  const deps = pkg ? [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})] : [];
  const techStack: string[] = [];
  const frameworks: string[] = [];
  stackFromPackage(pkg, deps, frameworks, techStack);
  if (files.some((f) => /\.(ts|tsx)$/.test(f)) && !techStack.includes("TypeScript")) techStack.push("TypeScript");
  if (files.some((f) => /\.py$/.test(f))) techStack.push("Python");
  if (names.includes("go.mod")) techStack.push("Go");
  if (names.includes("Cargo.toml")) techStack.push("Rust");
  const testFiles = testFilesOf(files);
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const testScripts = Object.keys(scripts).filter((k) => /test/i.test(k));
  const entryPoints = files
    .filter((f) => /(^|\/)(index|main|app|server)\.(ts|tsx|js|jsx|py|go|rs|html)$/.test(f))
    .slice(0, 8);
  const problems: string[] = [];
  if (pkgError) problems.push(pkgError);
  if (!names.some((n) => n.toLowerCase().startsWith("readme"))) problems.push("No README file found.");
  if (!names.includes(".gitignore")) problems.push("No .gitignore file found.");
  if (files.some((f) => f.split("/").includes(".env") || f.split("/").some((s) => s.startsWith(".env.")))) {
    problems.push("Environment files are inside the zip - never commit secrets.");
  }
  if (files.length === 0) problems.push("Zip archive is empty.");
  const base: Omit<ZipAnalysis, "summary"> = {
    kind: "zip",
    name: path.basename(abs),
    path: abs,
    bytes,
    entryCount: files.length,
    techStack,
    frameworks,
    packageManager: detectPackageManager(names, pkg),
    entryPoints,
    tests: { detected: testFiles.length > 0 || testScripts.length > 0, files: testFiles.slice(0, 20), scripts: testScripts },
    structure: structureLines(files),
    problems,
  };
  const summary = [
    `Archive: ${base.name} (${(bytes / 1024).toFixed(1)} KB, ${files.length} files)`,
    `Tech stack: ${techStack.length ? techStack.join(", ") : "Unknown / not detected"}`,
    `Frameworks & tools: ${frameworks.length ? frameworks.join(", ") : "none detected"}`,
    `Package manager: ${base.packageManager ?? "none detected"}`,
    `Entry points: ${entryPoints.length ? entryPoints.join(", ") : "none detected"}`,
    `Tests: ${base.tests.detected ? "yes" : "not detected"}`,
    `Structure: ${base.structure.slice(0, 16).join("  ")}`,
    ...(problems.length ? ["Potential problems:", ...problems.map((p) => `  - ${p}`)] : ["Potential problems: none found"]),
  ].join("\n");
  return { ...base, summary };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

async function readDocxText(file: string): Promise<string> {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const entry = zip.file("word/document.xml");
  if (!entry) return "";
  const xml = await entry.async("string");
  const withBreaks = xml.replace(/<\/w:p>/g, "\n").replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>/g, "\n");
  const text = withBreaks.replace(/<[^>]+>/g, "");
  return decodeXmlEntities(text).replace(/\n{3,}/g, "\n\n").trim();
}

const TEXT_FILE_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".yml", ".yaml", ".xml", ".html", ".htm",
  ".css", ".js", ".ts", ".tsx", ".jsx", ".py", ".log", ".ini", ".toml", ".sql", ".sh", ".env",
]);

async function analyzeFile(file: string): Promise<FileAnalysis> {
  const abs = path.resolve(file);
  const stat = fs.statSync(abs);
  const ext = path.extname(abs).toLowerCase();
  const name = path.basename(abs);
  const base: FileAnalysis = {
    kind: "file",
    name,
    path: abs,
    ext,
    bytes: stat.size,
    type: "file",
    preview: "",
    summary: "",
  };

  if (ext === ".docx") {
    const text = await readDocxText(abs);
    const lines = text ? text.trimEnd().split(/\r?\n/).length : 0;
    base.type = "docx";
    base.lines = lines;
    base.preview = text.slice(0, 800);
    base.summary = `Word document (${name}): ${lines} lines, ${(stat.size / 1024).toFixed(1)} KB.`;
    return base;
  }

  if (ext === ".csv" || ext === ".tsv") {
    const text = fs.readFileSync(abs, "utf8");
    const sep = ext === ".tsv" ? "\t" : ",";
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const columns = lines[0] ? lines[0].split(sep).length : 0;
    base.type = ext.slice(1);
    base.lines = lines.length;
    base.rows = Math.max(0, lines.length - 1);
    base.columns = columns;
    base.preview = text.slice(0, 800);
    base.summary = `${ext.slice(1).toUpperCase()} table (${name}): ${base.rows} rows, ${columns} columns, ${(stat.size / 1024).toFixed(1)} KB.`;
    return base;
  }

  const isText = TEXT_FILE_EXTENSIONS.has(ext) || ext === "" || ext === ".gitignore";
  if (isText) {
    const text = fs.readFileSync(abs, "utf8");
    const lines = text.trimEnd().split(/\r?\n/);
    base.type = ext === ".json" ? "json" : ext === ".md" || ext === ".markdown" ? "markdown" : "text";
    base.lines = text.length === 0 ? 0 : lines.length;
    base.preview = text.slice(0, 800);
    if (base.type === "json") {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base.keys = Object.keys(parsed).slice(0, 30);
      } catch {
        /* not valid json */
      }
    }
    base.summary = `${base.type.toUpperCase()} file (${name}): ${lines.length} lines, ${(stat.size / 1024).toFixed(1)} KB.`;
    return base;
  }

  base.type = "binary";
  base.summary = `Binary file (${name}): ${(stat.size / 1024).toFixed(1)} KB.`;
  return base;
}

/** Analyze a folder, a zip archive or a single file. */
export async function analyze(target: string): Promise<Analysis> {
  const abs = path.resolve(target);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`Path does not exist: ${abs}`);
  }
  if (stat.isDirectory()) return analyzeProject(abs);
  if (stat.isFile() && path.extname(abs).toLowerCase() === ".zip") return analyzeZip(abs);
  if (stat.isFile()) return analyzeFile(abs);
  throw new Error(`Cannot analyze this path: ${abs}`);
}

export function formatAnalysis(analysis: Analysis): string {
  return analysis.summary;
}
