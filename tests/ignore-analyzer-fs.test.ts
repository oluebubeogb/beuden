import { describe, it, expect, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import {
  detectTemplates,
  ensureGitignore,
  isForbiddenPath,
  isIgnoredByGitignore,
  isProtectedPath,
  normalizeRulePath,
  removeGitignoreLines,
  shouldExclude,
} from "@beuden/ignore-manager";
import { createZip, extractZip, listFiles, PathEscapeError, resolveInside } from "./fs-helpers";
import { analyze } from "@beuden/analyzer";
import { makeTempDir, rmDir } from "./helpers";

const dirs: string[] = [];
function tempDir(prefix?: string): string {
  const dir = makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmDir(dirs.pop() as string);
});

describe("ignore-manager", () => {
  it("detects templates and writes a safe .gitignore without losing user lines", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" }, devDependencies: { typescript: "5.9.0" } }),
    );
    fs.writeFileSync(path.join(dir, ".gitignore"), "# my rules\ncustom-output/\n");
    expect(detectTemplates(dir)).toEqual(["generic", "nextjs"]);

    const first = ensureGitignore(dir, { extraPatterns: ["secrets/", "config/keys.json"] });
    expect(first.changed).toBe(true);
    expect(first.content).toContain("# my rules");
    expect(first.content).toContain("custom-output/");
    expect(first.content).toContain("node_modules/");
    expect(first.content).toContain(".next/");
    expect(first.content).toContain(".env");
    expect(first.content).toContain(".env.*");
    expect(first.content.split(/\r?\n/)).toContain("secrets");
    expect(first.content).toContain("config/keys.json");

    const second = ensureGitignore(dir, { extraPatterns: ["secrets/", "config/keys.json"] });
    expect(second.changed).toBe(false);
    expect(second.added).toEqual([]);

    removeGitignoreLines(dir, ["secrets/"]);
    const afterRemove = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(afterRemove).not.toContain("secrets/");
    expect(afterRemove).toContain("custom-output/");
  });

  it("enforces hard rules and protected paths", () => {
    expect(isForbiddenPath("node_modules/pkg/index.js")).toBe(true);
    expect(isForbiddenPath("src/node_modules/x.js")).toBe(true);
    expect(isForbiddenPath(".env")).toBe(true);
    expect(isForbiddenPath(".env.local")).toBe(true);
    expect(isForbiddenPath("src/.env.production")).toBe(true);
    expect(isForbiddenPath(".git/config")).toBe(true);
    expect(isForbiddenPath(".gitignore")).toBe(false);
    expect(isForbiddenPath("src/app.ts")).toBe(false);

    expect(isProtectedPath("secrets/keys.txt", ["secrets"])).toBe(true);
    expect(isProtectedPath("secrets", ["secrets/"])).toBe(true);
    expect(isProtectedPath("src/private/token.txt", ["src/private"])).toBe(true);
    expect(isProtectedPath("src/public/a.txt", ["src/private"])).toBe(false);
    expect(isProtectedPath("config/prod.json", ["config/*.json"])).toBe(true);

    expect(() => normalizeRulePath("../outside")).toThrow();
    expect(() => normalizeRulePath("")).toThrow();
    expect(normalizeRulePath("./secrets/")).toBe("secrets");

    // Hard rules cannot be undone by a negation in .gitignore.
    const opts = { gitignoreContent: "node_modules/\n!.env\n*.log\n!keep.log", protectedRules: ["secrets"] };
    expect(shouldExclude(".env", opts)).toBe(true);
    expect(shouldExclude("node_modules/a.js", opts)).toBe(true);
    expect(shouldExclude("secrets/a.txt", opts)).toBe(true);
    expect(shouldExclude("logs/app.log", opts)).toBe(true);
    expect(shouldExclude("logs/keep.log", opts)).toBe(false);
    expect(isIgnoredByGitignore("logs/keep.log", "*.log\n!keep.log")).toBe(false);
  });
});

describe("file-system", () => {
  it("blocks path escapes and protects write/zip targets", async () => {
    const root = tempDir();
    const outside = tempDir();
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "bundle.js"), "ignored");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "ignored");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(root, "secret.txt"), "top secret");
    fs.mkdirSync(path.join(root, "cache"), { recursive: true });
    fs.writeFileSync(path.join(root, "cache", "c.txt"), "cached");

    expect(() => resolveInside(root, "../outside.txt")).toThrow(PathEscapeError);
    expect(() => resolveInside(root, outside)).toThrow(PathEscapeError);

    const ignore = { gitignoreContent: fs.readFileSync(path.join(root, ".gitignore"), "utf8"), protectedRules: ["secret.txt", "cache"] };
    const files = listFiles(root, ignore);
    expect(files).toEqual([".gitignore", "src/index.ts"]);

    const zipPath = path.join(tempDir(), "clean.zip");
    const res = await createZip(root, zipPath, ignore);
    expect(res.fileCount).toBe(2);
    const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const names = Object.keys(zip.files)
      .filter((n) => !zip.files[n].dir)
      .sort();
    expect(names).toEqual([".gitignore", "src/index.ts"]);

    // Upload/extract zip-slip protection: a crafted archive with "../" entries never escapes dest.
    const evilZip = new JSZip();
    evilZip.file("good/hello.txt", "hello");
    evilZip.file("../evil.txt", "evil");
    evilZip.file("../../evil2.txt", "evil");
    const evilPath = path.join(tempDir(), "evil.zip");
    fs.writeFileSync(evilPath, await evilZip.generateAsync({ type: "nodebuffer" }));
    const extractParent = tempDir();
    const dest = path.join(extractParent, "extract");
    const extracted = await extractZip(evilPath, dest);
    expect(extracted.files).toContain("good/hello.txt");
    expect(extracted.files.every((f) => !f.includes("..") && !path.isAbsolute(f))).toBe(true);
    expect(fs.existsSync(path.join(dest, "good", "hello.txt"))).toBe(true);
    expect(fs.existsSync(path.join(extractParent, "evil.txt"))).toBe(false);
    expect(fs.existsSync(path.join(extractParent, "evil2.txt"))).toBe(false);
    // Every extracted file is inside dest.
    for (const f of extracted.files) {
      const abs = path.resolve(dest, f);
      expect(abs.startsWith(path.resolve(dest) + path.sep)).toBe(true);
    }
  });
});

describe("analyzer", () => {
  it("analyzes a project folder, a zip, and single files (txt, csv, docx)", async () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "demo-app",
        scripts: { dev: "next dev", test: "jest" },
        dependencies: { next: "15.0.0", react: "19.0.0" },
        devDependencies: { typescript: "5.9.0", jest: "30.0.0" },
      }),
    );
    fs.writeFileSync(path.join(dir, "bun.lock"), "");
    fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
    fs.mkdirSync(path.join(dir, "app"), { recursive: true });
    fs.writeFileSync(path.join(dir, "app", "page.tsx"), "export default function Page(){ return <div>hi</div>; }\n");
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "tests", "page.test.tsx"), "test('x', () => {});\n");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n");

    const project = await analyze(dir);
    expect(project.kind).toBe("project");
    if (project.kind !== "project") return;
    expect(project.techStack).toContain("Next.js");
    expect(project.techStack).toContain("React");
    expect(project.techStack).toContain("TypeScript");
    expect(project.packageManager).toBe("bun");
    expect(project.entryPoints).toContain("app/page.tsx");
    expect(project.tests.detected).toBe(true);
    expect(project.tests.scripts).toContain("test");
    expect(project.structure).toContain("app/");
    expect(project.problems.some((p) => /README/i.test(p))).toBe(true);
    expect(project.problems.some((p) => /\.gitignore/i.test(p))).toBe(true);
    expect(project.problems.some((p) => /Environment files/i.test(p))).toBe(true);

    // Zip archive analysis
    const zipPath = path.join(tempDir(), "demo.zip");
    const clean = await createZip(dir, zipPath, { gitignoreContent: ".env\n" });
    expect(clean.fileCount).toBeGreaterThan(2);
    const zipAnalysis = await analyze(zipPath);
    expect(zipAnalysis.kind).toBe("zip");
    if (zipAnalysis.kind === "zip") {
      expect(zipAnalysis.entryCount).toBeGreaterThan(2);
      expect(zipAnalysis.techStack).toContain("Next.js");
      expect(zipAnalysis.tests.detected).toBe(true);
    }

    // Single files
    const txt = path.join(dir, "notes.txt");
    fs.writeFileSync(txt, "line one\nline two\nline three\n");
    const txtAnalysis = await analyze(txt);
    expect(txtAnalysis.kind).toBe("file");
    if (txtAnalysis.kind === "file") {
      expect(txtAnalysis.lines).toBe(3);
      expect(txtAnalysis.preview).toContain("line one");
    }

    const csv = path.join(dir, "data.csv");
    fs.writeFileSync(csv, "name,age\nAda,36\nLinus,55\n");
    const csvAnalysis = await analyze(csv);
    if (csvAnalysis.kind === "file") {
      expect(csvAnalysis.rows).toBe(2);
      expect(csvAnalysis.columns).toBe(2);
    }

    const docx = new JSZip();
    docx.file(
      "word/document.xml",
      '<w:document><w:body><w:p><w:r><w:t>Hello docx world</w:t></w:r></w:p><w:p><w:r><w:t>Second line &amp; more</w:t></w:r></w:p></w:body></w:document>',
    );
    const docxPath = path.join(dir, "report.docx");
    fs.writeFileSync(docxPath, await docx.generateAsync({ type: "nodebuffer" }));
    const docxAnalysis = await analyze(docxPath);
    expect(docxAnalysis.kind).toBe("file");
    if (docxAnalysis.kind === "file") {
      expect(docxAnalysis.type).toBe("docx");
      expect(docxAnalysis.preview).toContain("Hello docx world");
      expect(docxAnalysis.preview).toContain("Second line & more");
    }
  });
});
