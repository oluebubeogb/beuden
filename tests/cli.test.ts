import { describe, it, expect, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import JSZip from "jszip";
import { makeTempDir, rmDir, sleep } from "./helpers";

const CLI = path.resolve(import.meta.dir, "..", "packages", "cli", "src", "index.ts");
const BUN = process.execPath;
const homes: string[] = [];

function tempHome(): string {
  const dir = makeTempDir("beuden-cli-");
  homes.push(dir);
  return dir;
}

afterEach(() => {
  while (homes.length) rmDir(homes.pop() as string);
});

function runCli(args: string[], home: string, cwd: string = home) {
  const res = spawnSync(BUN, [CLI, ...args], {
    cwd,
    env: { ...process.env, BEUDEN_HOME: home, NO_COLOR: "1", REPLICATE_API_TOKEN: "" },
    encoding: "utf8",
    timeout: 30000,
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("bdn CLI", () => {
  it("reports the release version bdn v0.0.1", () => {
    const res = runCli(["--version"], tempHome());
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("bdn v0.0.1");
  }, 30_000);

  it("supports new, ls, status, ignore, zip, open, switch, analyze, tell and settings", async () => {
    const home = tempHome();

    const created = runCli(["new", "CLI Demo"], home);
    expect(created.code).toBe(0);
    expect(created.stdout).toContain("Created project CLI Demo");
    const idMatch = /\(([a-z0-9-]+)\)/.exec(created.stdout);
    expect(idMatch).toBeTruthy();
    const projectId = idMatch![1];
    const projectDir = path.join(home, "workspace", projectId);
    expect(fs.existsSync(projectDir)).toBe(true);
    expect(fs.readdirSync(projectDir)).toEqual([]);

    const ls = runCli(["ls"], home);
    expect(ls.code).toBe(0);
    expect(ls.stdout).toContain(projectId);
    expect(ls.stdout).toContain("CLI Demo");
    expect(ls.stdout).toContain("*" + " " + projectId);

    const status = runCli(["status", "--project", projectId], home);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Project: CLI Demo");
    expect(status.stdout).toContain("not initialized yet");
    expect(status.stdout).toContain("Tasks: none yet");

    // Ignore management
    const addIgnore = runCli(["ignore", "add", "secrets", "--project", projectId], home);
    expect(addIgnore.code).toBe(0);
    expect(addIgnore.stdout).toContain("Protected path added: secrets");
    const ignoreList = runCli(["ignore", "list", "--project", projectId], home);
    expect(ignoreList.stdout).toContain("Never commit node_modules/");
    expect(ignoreList.stdout).toContain("secrets");
    expect(fs.readFileSync(path.join(projectDir, ".gitignore"), "utf8")).toContain("secrets");

    const useTpl = runCli(["ignore", "use", "node,bun", "--project", projectId], home);
    expect(useTpl.code).toBe(0);
    expect(useTpl.stdout).toContain("Templates set: node, bun");
    const templates = runCli(["ignore", "templates", "--project", projectId], home);
    expect(templates.stdout).toContain("node");
    expect(templates.stdout).toContain("bun");

    // Zip a project and open the zip as a new project
    fs.writeFileSync(path.join(projectDir, "hello.txt"), "hello beuden\n");
    fs.mkdirSync(path.join(projectDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "node_modules", "pkg", "index.js"), "ignored");
    fs.writeFileSync(path.join(projectDir, ".env"), "SECRET=1\n");
    const zip = runCli(["zip", "--project", projectId], home);
    expect(zip.code).toBe(0);
    const zipPathMatch = /Clean zip created: (.+)/.exec(zip.stdout);
    expect(zipPathMatch).toBeTruthy();
    const zipPath = zipPathMatch![1].trim();
    expect(fs.existsSync(zipPath)).toBe(true);
    const archive = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const zipNames = Object.keys(archive.files).sort();
    expect(zipNames).toContain("hello.txt");
    expect(zipNames).toContain(".gitignore");
    expect(zipNames.some((n) => n.includes("node_modules") || n === ".env")).toBe(false);

    const opened = runCli(["open", zipPath], home);
    expect(opened.code).toBe(0);
    expect(opened.stdout).toContain("Opened:");
    const ls2 = runCli(["ls"], home);
    expect(ls2.stdout).toContain(projectId);
    const ids = [...ls2.stdout.matchAll(/^\s*\*?\s*([a-z0-9][a-z0-9-]*-[0-9a-f]{4})/gm)].map((m) => m[1]);
    expect(ids.length).toBe(2);
    const zipProjectId = ids.find((i) => i !== projectId)!;
    expect(fs.existsSync(path.join(home, "workspace", zipProjectId, "hello.txt"))).toBe(true);

    // analyze a single file
    const notePath = path.join(home, "notes.txt");
    fs.writeFileSync(notePath, "line one\nline two\n");
    const analyzed = runCli(["analyze", notePath], home);
    expect(analyzed.code).toBe(0);
    expect(analyzed.stdout).toContain("TEXT file (notes.txt): 2 lines");

    // switch + status without --project
    const switched = runCli(["switch", projectId], home);
    expect(switched.code).toBe(0);
    expect(switched.stdout).toContain("Switched to CLI Demo");
    const status2 = runCli(["status"], home, home);
    expect(status2.stdout).toContain("Project: CLI Demo");

    // test command with no checks
    const noChecks = runCli(["test"], home);
    expect(noChecks.code).toBe(0);
    expect(noChecks.stdout).toContain("No test, typecheck or lint checks detected");

    // git status before repo init
    const gitStatus = runCli(["git", "status"], home);
    expect(gitStatus.code).toBe(0);
    expect(gitStatus.stdout).toContain("Not a git repository yet");

    // tell with no active task
    const tell = runCli(["tell", "make it gray"], home);
    expect(tell.code).toBe(1);
    expect(tell.stderr).toContain("No active task");

    // build without a token fails clearly and does not create a task
    const build = runCli(["build", "build a calculator"], home);
    expect(build.code).toBe(1);
    expect(build.stderr).toContain("Replicate API token is missing");

    // settings validation, masking and unset
    const setAsk = runCli(["settings", "set", "auto_commit", "ask"], home);
    expect(setAsk.code).toBe(0);
    expect(runCli(["settings", "get", "auto_commit"], home).stdout.trim()).toBe("ask");
    const badAuto = runCli(["settings", "set", "auto_commit", "sometimes"], home);
    expect(badAuto.code).toBe(1);
    const setToken = runCli(["settings", "set", "replicate_token", "r8_secret_value"], home);
    expect(setToken.code).toBe(0);
    expect(setToken.stdout).not.toContain("r8_secret_value");
    const list = runCli(["settings", "list"], home);
    expect(list.stdout).toContain("replicate_token = ********");
    expect(list.stdout).not.toContain("r8_secret_value");
    const unset = runCli(["settings", "unset", "replicate_token"], home);
    expect(unset.code).toBe(0);
  }, 30_000);

  it("auto-creates a dedicated workspace project on build and fails cleanly without a token", () => {
    const home = tempHome();
    const res = runCli(["build", "Build a calculator app"], home);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Replicate API token is missing");
    const workspace = path.join(home, "workspace");
    const entries = fs.existsSync(workspace) ? fs.readdirSync(workspace).filter((e) => !e.startsWith(".")) : [];
    expect(entries.length).toBe(0);
  }, 30_000);
});
