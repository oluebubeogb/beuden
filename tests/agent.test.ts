import { describe, it, expect, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import JSZip from "jszip";
import {
  ProjectBusyError,
  buildProject,
  continueProject,
  createContext,
  fixProject,
  getGitLog,
  newProject,
  openProject,
  tellProject,
  zipProject,
  type AgentEvent,
  type CoreContext,
  type Project,
} from "@beuden/agent-core";
import { ScriptedAi, currentStepOf, jsonReply, makeTempDir, rmDir, sleep, waitFor } from "./helpers";

const homes: string[] = [];
function tempHome(): string {
  const dir = makeTempDir("beuden-agent-");
  homes.push(dir);
  return dir;
}

function cleanupContext(ctx: CoreContext): void {
  try {
    ctx.store.close();
  } catch {
    /* ignore */
  }
}

afterEach(() => {
  while (homes.length) rmDir(homes.pop() as string);
});

function gitLines(project: Project, args: string[]): string[] {
  const res = spawnSync("git", args, { cwd: project.path, encoding: "utf8" });
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/).filter(Boolean);
}

const PLAN_STEPS = [
  {
    title: "Scaffold calculator project",
    description: "Create package.json, index.html, styles.css and script.js",
    files: ["package.json", "index.html", "styles.css", "script.js"],
    commitMessage: "chore: initialize project structure",
  },
  {
    title: "Add calculator logic",
    description: "Implement arithmetic logic in script.js",
    files: ["script.js"],
    commitMessage: "feat: add calculator logic",
  },
  {
    title: "Add calculator UI",
    description: "Build the calculator interface in index.html and styles.css",
    files: ["index.html", "styles.css"],
    commitMessage: "feat: add calculator UI",
  },
];

const WHITE_CSS = ".calc { background: white; color: black; }\n";
const GRAY_CSS = ".calc { background: #808080; color: black; }\n";
const WHITE_HTML = '<div class="calc" style="background: white">0</div>\n<script src="script.js"></script>\n';
const GRAY_HTML = '<div class="calc" data-color="gray">0</div>\n<script src="script.js"></script>\n';
const GRAY_UI_HTML = '<div class="calc" data-color="gray">0</div>\n<button>7</button>\n<script src="script.js"></script>\n';
const LOGIC_JS = 'function add(a, b) { return a + b; }\nfunction press(v) { return v; }\n';

describe("Beuden agent", () => {
  it("builds a calculator with related commits, blocks secrets, and applies a live instruction sent mid-build before finishing", async () => {
    const home = tempHome();
    const events: AgentEvent[] = [];
    let injectInstruction = true;
    let ctx!: CoreContext;
    let project!: Project;

    const fake = new ScriptedAi(async (req) => {
      if (req.role === "plan") return jsonReply({ steps: PLAN_STEPS });
      const current = currentStepOf(req.prompt);
      if (current.startsWith("Apply live instruction")) {
        return jsonReply({
          files: [
            { path: "styles.css", content: GRAY_CSS },
            { path: "index.html", content: GRAY_HTML },
          ],
          commitMessage: "style: make the calculator color gray",
          note: "calculator color changed to gray",
        });
      }
      if (current.includes("Add calculator logic")) {
        if (injectInstruction) {
          injectInstruction = false;
          // The user sends an instruction while the model is still generating this step.
          tellProject(ctx, project, "make the calculator color gray");
          await sleep(40);
          // This reply is stale: it must not be written once the instruction arrives.
          return jsonReply({
            files: [{ path: "script.js", content: "// STALE REPLY - must be discarded\n" }],
            note: "stale generation",
          });
        }
        return jsonReply({
          files: [{ path: "script.js", content: LOGIC_JS }],
          commitMessage: "feat: add calculator logic",
        });
      }
      if (current.includes("Scaffold calculator project")) {
        return jsonReply({
          files: [
            { path: "package.json", content: JSON.stringify({ name: "calculator", version: "1.0.0", private: true }, null, 2) },
            { path: "index.html", content: WHITE_HTML },
            { path: "styles.css", content: WHITE_CSS },
            { path: "script.js", content: "// placeholder\n" },
            { path: "node_modules/evil/index.js", content: "module.exports = 'evil';\n" },
            { path: ".env", content: "SECRET=topsecret\n" },
            { path: "../escape.txt", content: "should be skipped\n" },
          ],
          commitMessage: "chore: initialize project structure",
        });
      }
      if (current.includes("Add calculator UI")) {
        // Later steps must keep honoring live instructions already received.
        const honorGray = req.prompt.includes("make the calculator color gray");
        return jsonReply({
          files: [
            { path: "index.html", content: honorGray ? GRAY_UI_HTML : WHITE_HTML },
            { path: "styles.css", content: honorGray ? GRAY_CSS : WHITE_CSS },
          ],
          commitMessage: "feat: add calculator UI",
        });
      }
      throw new Error("Unexpected AI prompt for step: " + current);
    });

    ctx = createContext({ home, ai: fake, onEvent: (e) => events.push(e), pollMs: 30 });
    project = newProject(ctx, "Calculator");

    try {
      const result = await buildProject(ctx, project, "Build a calculator app");

      // Task completed with all steps committed
      expect(result.task.status).toBe("completed");
      expect(result.steps.length).toBe(4);
      expect(result.steps.every((s) => s.status === "completed")).toBe(true);
      expect(result.steps.every((s) => Boolean(s.commitHash))).toBe(true);

      // Live instruction became its own step, processed before the task finished
      const instructionStep = result.steps.find((s) => s.instructionId);
      expect(instructionStep).toBeDefined();
      expect(instructionStep!.title).toContain("Apply live instruction: make the calculator color gray");
      const stepTitles = result.steps.map((s) => s.title);
      expect(stepTitles[0]).toBe("Scaffold calculator project");
      expect(stepTitles[1]).toBe("Add calculator logic");
      expect(stepTitles[stepTitles.length - 1]).toBe("Add calculator UI");
      expect(instructionStep!.idx).toBeGreaterThan(1);
      expect(instructionStep!.idx).toBeLessThan(result.steps.length - 1);

      // The instruction is applied, linked to its step, and the final files are gray
      expect(result.instructions.length).toBe(1);
      expect(result.instructions[0].status).toBe("applied");
      expect(result.instructions[0].stepId).toBe(instructionStep!.id);
      expect(fs.readFileSync(path.join(project.path, "styles.css"), "utf8")).toBe(GRAY_CSS);
      // Later UI step kept the instruction (gray) instead of reverting it.
      expect(fs.readFileSync(path.join(project.path, "index.html"), "utf8")).toBe(GRAY_UI_HTML);
      expect(fs.readFileSync(path.join(project.path, "script.js"), "utf8")).toBe(LOGIC_JS);
      expect(fs.readFileSync(path.join(project.path, "script.js"), "utf8")).not.toContain("STALE");

      // Event order: instruction received & applied before task completed, queued before received
      const types = events.map((e) => e.type);
      const queuedIdx = types.indexOf("instruction_queued");
      const receivedIdx = types.indexOf("instruction_received");
      const appliedIdx = types.indexOf("instruction_applied");
      const completedIdx = types.lastIndexOf("task_completed");
      expect(queuedIdx).toBeGreaterThanOrEqual(0);
      expect(receivedIdx).toBeGreaterThan(queuedIdx);
      expect(appliedIdx).toBeGreaterThan(receivedIdx);
      expect(completedIdx).toBeGreaterThan(appliedIdx);

      // Forbidden / escaping paths were skipped, not written
      expect(fs.existsSync(path.join(project.path, "node_modules", "evil", "index.js"))).toBe(false);
      expect(fs.existsSync(path.join(project.path, ".env"))).toBe(false);
      expect(fs.existsSync(path.join(project.path, "..", "escape.txt"))).toBe(false);

      // .gitignore is strong and committed; secrets are not tracked
      const gitignore = fs.readFileSync(path.join(project.path, ".gitignore"), "utf8");
      expect(gitignore).toContain("node_modules/");
      expect(gitignore).toContain(".env");
      const tracked = gitLines(project, ["ls-files"]);
      expect(tracked).toContain("styles.css");
      expect(tracked).toContain(".gitignore");
      expect(tracked.some((f) => f.includes("node_modules"))).toBe(false);
      expect(tracked.some((f) => f === ".env" || f.startsWith(".env."))).toBe(false);

      // Smart git: one related conventional commit per step
      const commits = await getGitLog(ctx, project, 20);
      expect(commits.length).toBe(4);
      const subjects = commits.map((c) => c.subject).reverse();
      expect(subjects[0]).toBe("chore: initialize project structure");
      expect(subjects[1]).toBe("feat: add calculator logic");
      expect(subjects[2]).toBe("style: make the calculator color gray");
      expect(subjects[3]).toBe("feat: add calculator UI");
      for (const c of commits) expect(c.subject).toMatch(/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\(.+\))?!?: /);

      // Clean zip excludes secrets, forbidden and ignored files
      const zip = await zipProject(ctx, project);
      expect(fs.existsSync(zip.zipPath)).toBe(true);
      expect(zip.zipPath.startsWith(ctx.paths.zipsDir)).toBe(true);
      const archive = await JSZip.loadAsync(fs.readFileSync(zip.zipPath));
      const zipNames = Object.keys(archive.files).sort();
      expect(zipNames).toEqual([".gitignore", "index.html", "package.json", "script.js", "styles.css"]);

      // Lock released after completion
      expect(fs.existsSync(path.join(ctx.paths.locksDir, `${project.id}.lock`))).toBe(false);
    } finally {
      cleanupContext(ctx);
    }
  }, 30_000);

  it("runs several projects at the same time in dedicated workspace folders", async () => {
    const home = tempHome();
    let active = 0;
    let maxActive = 0;
    const fake = new ScriptedAi(async (req) => {
      const isAlpha = req.prompt.includes("ALPHA_GOAL");
      if (req.role === "plan") {
        return jsonReply({
          steps: [
            { title: "Scaffold app", description: "Create index.html", files: ["index.html"], commitMessage: "chore: initialize app" },
            {
              title: "Add app feature",
              description: "Create app.js",
              files: ["app.js"],
              commitMessage: isAlpha ? "feat: add alpha feature" : "feat: add beta feature",
            },
          ],
        });
      }
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(140);
      active--;
      const tag = isAlpha ? "alpha" : "beta";
      const current = currentStepOf(req.prompt);
      if (current === "Scaffold app") {
        return jsonReply({ files: [{ path: "index.html", content: `<h1>${tag}</h1><script src="app.js"></script>\n` }] });
      }
      return jsonReply({ files: [{ path: "app.js", content: `console.log("${tag}");\n` }] });
    });
    const ctx = createContext({ home, ai: fake });
    try {
      const alpha = newProject(ctx, "Alpha Project");
      const beta = newProject(ctx, "Beta Project");
      expect(alpha.id).not.toBe(beta.id);
      expect(alpha.path).not.toBe(beta.path);
      expect(path.resolve(alpha.path).startsWith(path.resolve(ctx.paths.workspaceDir))).toBe(true);
      expect(path.resolve(beta.path).startsWith(path.resolve(ctx.paths.workspaceDir))).toBe(true);
      expect(path.basename(alpha.path)).toBe(alpha.id);
      expect(path.basename(beta.path)).toBe(beta.id);

      const [alphaRes, betaRes] = await Promise.all([
        buildProject(ctx, alpha, "ALPHA_GOAL build the alpha app"),
        buildProject(ctx, beta, "BETA_GOAL build the beta app"),
      ]);

      expect(alphaRes.task.status).toBe("completed");
      expect(betaRes.task.status).toBe("completed");
      expect(maxActive).toBeGreaterThanOrEqual(2);

      expect(fs.readFileSync(path.join(alpha.path, "index.html"), "utf8")).toContain("alpha");
      expect(fs.readFileSync(path.join(beta.path, "index.html"), "utf8")).toContain("beta");
      expect(fs.readFileSync(path.join(alpha.path, "app.js"), "utf8")).toContain("alpha");
      expect(fs.readFileSync(path.join(beta.path, "app.js"), "utf8")).toContain("beta");

      const alphaCommits = await getGitLog(ctx, alpha, 10);
      const betaCommits = await getGitLog(ctx, beta, 10);
      expect(alphaCommits.length).toBe(2);
      expect(betaCommits.length).toBe(2);
      expect(alphaCommits.map((c) => c.subject)).toContain("feat: add alpha feature");
      expect(betaCommits.map((c) => c.subject)).toContain("feat: add beta feature");

      expect(ctx.store.listTasks(alpha.id).length).toBe(1);
      expect(ctx.store.listTasks(beta.id).length).toBe(1);
      expect(ctx.store.listTasks(alpha.id)[0].projectId).toBe(alpha.id);
      expect(ctx.store.listTasks(beta.id)[0].projectId).toBe(beta.id);
      expect(fs.existsSync(path.join(ctx.paths.locksDir, `${alpha.id}.lock`))).toBe(false);
      expect(fs.existsSync(path.join(ctx.paths.locksDir, `${beta.id}.lock`))).toBe(false);
    } finally {
      cleanupContext(ctx);
    }
  }, 30_000);

  it("blocks a second agent run on the same project while allowing instructions", async () => {
    const home = tempHome();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseGate = resolve));
    const fake = new ScriptedAi(async (req) => {
      if (req.role === "plan") {
        await gate;
        return jsonReply({
          steps: [{ title: "Scaffold app", description: "Create index.html", files: ["index.html"], commitMessage: "chore: initialize app" }],
        });
      }
      return jsonReply({ files: [{ path: "index.html", content: "<h1>ok</h1>\n" }] });
    });
    const ctx = createContext({ home, ai: fake, pollMs: 30 });
    try {
      const project = newProject(ctx, "Busy Project");
      const first = buildProject(ctx, project, "build the busy app");
      const lockPath = path.join(ctx.paths.locksDir, `${project.id}.lock`);
      await waitFor(() => fs.existsSync(lockPath), 3000);

      let err: any = null;
      try {
        await buildProject(ctx, project, "another build");
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ProjectBusyError);
      expect(String(err.message)).toContain("already being worked on");

      const told = tellProject(ctx, project, "make the header blue");
      expect(told.instruction.content).toBe("make the header blue");
      expect(told.task.id).toBeTruthy();

      releaseGate();
      const res = await first;
      // The queued instruction is handled before completion, even though it arrived during planning.
      expect(res.task.status).toBe("completed");
      expect(res.instructions.length).toBe(1);
      expect(res.instructions[0].status).toBe("applied");
      expect(res.steps.some((s) => s.title.includes("Apply live instruction: make the header blue"))).toBe(true);
    } finally {
      releaseGate();
      cleanupContext(ctx);
    }
  });

  it("survives a crash and resumes with bdn continue without redoing completed steps", async () => {
    const home = tempHome();
    let failSecondStep = true;
    const scaffoldCalls: string[] = [];
    const fake = new ScriptedAi(async (req) => {
      if (req.role === "plan") {
        return jsonReply({
          steps: [
            { title: "Create first file", description: "Create first.txt", files: ["first.txt"], commitMessage: "feat: add first file" },
            { title: "Create second file", description: "Create second.txt", files: ["second.txt"], commitMessage: "feat: add second file" },
          ],
        });
      }
      const current = currentStepOf(req.prompt);
      if (current.startsWith("Apply live instruction")) {
        return jsonReply({
          files: [{ path: "footer.txt", content: "footer from live instruction\n" }],
          commitMessage: "feat: add footer from live instruction",
        });
      }
      if (current.includes("Create first file")) {
        scaffoldCalls.push(current);
        return jsonReply({ files: [{ path: "first.txt", content: "first\n" }] });
      }
      if (current.includes("Create second file")) {
        if (failSecondStep) throw new Error("Simulated network loss");
        return jsonReply({ files: [{ path: "second.txt", content: "second\n" }] });
      }
      throw new Error("Unexpected step: " + current);
    });
    const ctx = createContext({ home, ai: fake, pollMs: 30 });
    try {
      const project = newProject(ctx, "Crash Recovery");
      const firstRun = await buildProject(ctx, project, "Create two files");
      expect(firstRun.task.status).toBe("paused");
      expect(firstRun.task.error).toContain("Simulated network loss");
      expect(firstRun.steps[0].status).toBe("completed");
      expect(firstRun.steps[1].status).toBe("failed");
      expect(fs.existsSync(path.join(ctx.paths.locksDir, `${project.id}.lock`))).toBe(false);

      // Simulate a hard crash: running task + running step + stale lock from a dead process + orphan instruction.
      failSecondStep = false;
      const taskId = firstRun.task.id;
      ctx.store.updateTask(taskId, { status: "running", error: null });
      ctx.store.updateStep(firstRun.steps[1].id, { status: "running", error: null });
      const staleLock = {
        projectId: project.id,
        taskId,
        pid: 999999,
        host: os.hostname(),
        startedAt: new Date(Date.now() - 60000).toISOString(),
        heartbeatAt: new Date(Date.now() - 60000).toISOString(),
      };
      fs.writeFileSync(path.join(ctx.paths.locksDir, `${project.id}.lock`), JSON.stringify(staleLock));
      const orphan = ctx.store.addInstruction({ taskId, projectId: project.id, content: "add a footer" });
      ctx.store.takePendingInstructions(taskId); // claimed but never turned into a step (crash window)

      const resumed = await continueProject(ctx, project);
      expect(resumed.task.status).toBe("completed");
      expect(resumed.task.id).toBe(taskId);
      expect(fs.existsSync(path.join(ctx.paths.locksDir, `${project.id}.lock`))).toBe(false);

      // Completed step was not redone
      expect(scaffoldCalls.length).toBe(1);
      const steps = resumed.steps;
      expect(steps.find((s) => s.title === "Create first file")!.status).toBe("completed");
      expect(steps.find((s) => s.title === "Create second file")!.status).toBe("completed");
      const insStep = steps.find((s) => s.instructionId === orphan.id);
      expect(insStep).toBeDefined();
      expect(insStep!.status).toBe("completed");
      expect(steps.every((s) => s.status === "completed")).toBe(true);

      expect(fs.readFileSync(path.join(project.path, "first.txt"), "utf8")).toBe("first\n");
      expect(fs.readFileSync(path.join(project.path, "second.txt"), "utf8")).toBe("second\n");
      expect(fs.readFileSync(path.join(project.path, "footer.txt"), "utf8")).toBe("footer from live instruction\n");

      const commits = await getGitLog(ctx, project, 10);
      expect(commits.length).toBe(3);
      expect(commits.map((c) => c.subject)).toContain("feat: add footer from live instruction");
      expect(resumed.instructions.find((i) => i.id === orphan.id)!.status).toBe("applied");
    } finally {
      cleanupContext(ctx);
    }
  }, 30_000);

  it("checks, fixes and commits with a fix loop (bdn fix on an existing project)", async () => {
    const home = tempHome();
    const fixture = makeTempDir("beuden-fixture-");
    homes.push(fixture);
    fs.mkdirSync(path.join(fixture, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture, "package.json"),
      JSON.stringify({ name: "calc-fix", version: "1.0.0", scripts: { test: "bun test" } }, null, 2),
    );
    fs.writeFileSync(path.join(fixture, "bun.lock"), "");
    const broken = "export function add(a, b) { return a - b; }\n";
    const fixed = "export function add(a, b) { return a + b; }\n";
    fs.writeFileSync(path.join(fixture, "src", "calc.js"), broken);
    fs.writeFileSync(
      path.join(fixture, "src", "calc.test.ts"),
      'import { expect, test } from "bun:test";\nimport { add } from "./calc.js";\ntest("adds", () => { expect(add(2, 3)).toBe(5); });\n',
    );

    let implementCalls = 0;
    const events: AgentEvent[] = [];
    const fake = new ScriptedAi(async (req) => {
      if (req.role === "plan") {
        return jsonReply({
          steps: [
            {
              title: "Correct the add function",
              description: "Fix add() so it returns a + b",
              files: ["src/calc.js"],
              commitMessage: "fix: correct add function",
            },
          ],
        });
      }
      const current = currentStepOf(req.prompt);
      if (current.includes("Correct the add function")) {
        if (req.role === "fix") {
          return jsonReply({
            files: [{ path: "src/calc.js", content: fixed }],
            commitMessage: "fix: correct add function",
            note: "use addition instead of subtraction",
          });
        }
        implementCalls++;
        return jsonReply({
          files: [{ path: "src/calc.js", content: "export function add(a, b) { return a - b; } // still broken\n" }],
          note: "first attempt",
        });
      }
      throw new Error("Unexpected step: " + current);
    });
    const ctx = createContext({ home, ai: fake, onEvent: (e) => events.push(e) });
    try {
      const opened = await openProject(ctx, fixture);
      const project = opened.project;
      expect(opened.kind).toBe("directory");
      expect(project.mode).toBe("local");

      const result = await fixProject(ctx, project, "add(2, 3) returns the wrong result");
      expect(result.task.status).toBe("completed");
      expect(result.task.kind).toBe("fix");
      expect(fs.readFileSync(path.join(project.path, "src", "calc.js"), "utf8")).toBe(fixed);

      const planCall = fake.calls.find((c) => c.role === "plan");
      expect(planCall).toBeDefined();
      expect(planCall!.prompt).toContain("CURRENT CHECK FAILURES");
      expect(planCall!.prompt).toContain("add(2, 3)");
      const fixCall = fake.calls.find((c) => c.role === "fix");
      expect(fixCall).toBeDefined();
      expect(fixCall!.prompt).toContain("Some checks failed");
      expect(fixCall!.prompt).toContain("Check results:");

      const types = events.map((e) => e.type);
      expect(types).toContain("checks_failed");
      expect(types).toContain("checks_passed");
      expect(types.indexOf("checks_failed")).toBeLessThan(types.lastIndexOf("checks_passed"));

      const commits = await getGitLog(ctx, project, 10);
      expect(commits.length).toBe(1);
      expect(commits[0].subject).toBe("fix: correct add function");
      expect(result.steps[0].commitHash).toBeTruthy();
      expect(result.steps[0].commitMessage).toBe("fix: correct add function");
    } finally {
      cleanupContext(ctx);
    }
  }, 30_000);
});
