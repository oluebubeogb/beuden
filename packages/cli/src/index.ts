#!/usr/bin/env bun
import { Command } from "commander";
import { createInterface } from "node:readline/promises";
import {
  RELEASE_NAME,
  addIgnoreRule,
  buildProject,
  commitProjectChanges,
  continueProject,
  createContext,
  detectChecks,
  ensureProjectGitignore,
  fixProject,
  getGitLog,
  getGitStatus,
  getIgnoreInfo,
  getSettingWithDefault,
  listProjectsInfo,
  listSettingsMasked,
  newProject,
  openProject,
  readLock,
  removeIgnoreRule,
  requireProject,
  resolveAi,
  resolveProject,
  runChecks,
  setProjectTemplates,
  settingNumber,
  stopProject,
  switchProject,
  tellProject,
  zipProject,
  type AgentEvent,
  type CoreContext,
  type Project,
} from "@beuden/agent-core";
import { analyze, formatAnalysis } from "@beuden/analyzer";
import { TEMPLATES } from "@beuden/ignore-manager";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string, text: string): string => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (s: string) => paint("1", s);
const dim = (s: string) => paint("2", s);
const red = (s: string) => paint("31", s);
const green = (s: string) => paint("32", s);
const yellow = (s: string) => paint("33", s);
const cyan = (s: string) => paint("36", s);
const magenta = (s: string) => paint("35", s);

function eventColor(type: string): (s: string) => string {
  if (["task_completed", "checks_passed"].includes(type)) return green;
  if (["error", "task_paused", "checks_failed", "apply_failed", "commit_failed"].includes(type)) return red;
  if (["instruction_queued", "instruction_received", "instruction_applied", "plan_updated", "answer"].includes(type)) return magenta;
  if (["stop_requested", "task_stopped"].includes(type)) return yellow;
  if (["commit", "git_init"].includes(type)) return cyan;
  if (["step_started", "task_started", "task_resumed", "files_written"].includes(type)) return bold;
  if (["ai_retry", "commit_skipped"].includes(type)) return yellow;
  if (["ai_call", "analyzing", "checks_running"].includes(type)) return dim;
  return (s) => s;
}

function eventSymbol(type: string): string {
  switch (type) {
    case "task_started":
    case "task_resumed":
      return "▶";
    case "task_completed":
    case "checks_passed":
    case "commit":
      return "✓";
    case "task_stopped":
    case "stop_requested":
      return "■";
    case "answer":
      return "?";
    case "task_paused":
    case "error":
    case "checks_failed":
    case "apply_failed":
    case "commit_failed":
      return "✗";
    case "instruction_queued":
    case "instruction_received":
    case "instruction_applied":
    case "plan_updated":
      return "✦";
    case "step_started":
      return "◆";
    case "files_written":
      return "✎";
    case "ai_call":
      return "…";
    case "ai_retry":
      return "↻";
    case "gitignore_updated":
      return "⚑";
    case "git_init":
      return "⑂";
    case "analyzing":
      return "◎";
    case "checks_running":
      return "⏳";
    case "commit_skipped":
      return "·";
    default:
      return "•";
  }
}

function printEvent(event: AgentEvent): void {
  const time = dim(event.time.slice(11, 19));
  const color = eventColor(event.type);
  console.log(`${time} ${color(eventSymbol(event.type))} ${event.message}`);
}

async function confirmInteractive(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

function cliContext(opts: { events?: boolean } = {}): CoreContext {
  if (opts.events) {
    return createContext({ onEvent: printEvent, confirmCommit: confirmInteractive });
  }
  return createContext({});
}

function optProject(cmd: Command): string | undefined {
  return cmd.opts().project as string | undefined;
}

function requireCliProject(ctx: CoreContext, cmd: Command): Project {
  return requireProject(ctx, { project: optProject(cmd), cwd: process.cwd() });
}

function projectNameFromGoal(goal: string): string {
  const words = goal
    .replace(/["'`]/g, "")
    .split(/\s+/)
    .filter(Boolean);
  while (
    words.length > 1 &&
    /^(build|create|make|develop|write|implement|code|design|add|setup|set|up|generate|a|an|the|me|please|for|using|app|application|project)$/i.test(
      words[0],
    )
  ) {
    words.shift();
  }
  const name = words.slice(0, 4).join(" ").replace(/[.,;:!?]+$/, "");
  return name || "beuden-project";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function stepMark(status: string): string {
  if (status === "completed") return green("✓");
  if (status === "failed") return red("✗");
  if (status === "running") return yellow("»");
  return dim("·");
}

function printRunResult(result: Awaited<ReturnType<typeof buildProject>>): void {
  console.log("");
  console.log(result.summary);
  if (result.task.status !== "completed") {
    process.exitCode = 1;
  }
}

function buildProgram(): Command {
  const program = new Command();
  program
    .name("bdn")
    .description("Beuden (bdn) – a smart, lightweight AI coding agent that builds, analyzes, improves and manages software projects.")
    .version(RELEASE_NAME, "-v, --version", "Show version")
    .helpOption("-h, --help", "Show help")
    .showHelpAfterError("(run with --help for usage)");

  // ---------------------------------------------------------------- open
  program
    .command("open <path>")
    .description("Open an existing folder (local mode) or a .zip archive (extracted to workspace/)")
    .action(async (target: string) => {
      const ctx = cliContext();
      const res = await openProject(ctx, target);
      const a = await analyze(res.project.path);
      console.log(`${green("✓")} ${res.created ? "Opened" : "Already registered"}: ${bold(res.project.name)} ${dim(`(${res.project.id})`)}`);
      console.log(`  Folder: ${res.project.path} ${dim(`[${res.project.mode}]`)}`);
      if (res.kind === "zip" && res.extracted) {
        console.log(`  Extracted ${res.extracted.files.length} file(s) into workspace/${res.project.id}`);
      }
      console.log("");
      console.log(a.summary);
    });

  // ----------------------------------------------------------------- new
  program
    .command("new <name>")
    .description("Create a new project in its own dedicated folder under workspace/")
    .action((name: string) => {
      const ctx = cliContext();
      const project = newProject(ctx, name);
      console.log(`${green("✓")} Created project ${bold(project.name)} ${dim(`(${project.id})`)}`);
      console.log(`  Folder: ${project.path}`);
      console.log(`  Next: bdn build "describe what to build"`);
    });

  // ------------------------------------------------------------- analyze
  program
    .command("analyze [target]")
    .description("Analyze the current project, or a folder / zip / single file (txt, csv, docx, ...)")
    .option("-p, --project <project>", "Project id or name")
    .option("--json", "Print raw JSON")
    .action(async (target: string | undefined, opts: { json?: boolean }, cmd: Command) => {
      const ctx = cliContext();
      let analysis;
      if (target) {
        analysis = await analyze(target);
      } else {
        const project = requireCliProject(ctx, cmd);
        analysis = await analyze(project.path);
      }
      if (opts.json) console.log(JSON.stringify(analysis, null, 2));
      else console.log(analysis.summary);
    });

  // --------------------------------------------------------------- build
  program
    .command("build <instruction>")
    .description("Build or change the current project from an instruction (creates a workspace project if none is selected)")
    .option("-p, --project <project>", "Project id or name")
    .action(async (instruction: string, _opts: unknown, cmd: Command) => {
      const ctx = cliContext({ events: true });
      let project = resolveProject(ctx, { project: optProject(cmd), cwd: process.cwd() });
      if (!project) {
        resolveAi(ctx); // fail early (before creating a folder) when the token is missing
        project = newProject(ctx, projectNameFromGoal(instruction));
        console.log(`${cyan("◆")} Created dedicated project folder: ${project.path}`);
      }
      console.log(`${bold("Project:")} ${project.name} ${dim(`(${project.id})`)} — ${project.path}`);
      const result = await buildProject(ctx, project, instruction);
      printRunResult(result);
    });

  // --------------------------------------------------------------- fix
  program
    .command("fix <issue>")
    .description("Fix an issue in the current project (uses failing checks as context)")
    .option("-p, --project <project>", "Project id or name")
    .action(async (issue: string, _opts: unknown, cmd: Command) => {
      const ctx = cliContext({ events: true });
      const project = requireCliProject(ctx, cmd);
      console.log(`${bold("Project:")} ${project.name} ${dim(`(${project.id})`)}`);
      const result = await fixProject(ctx, project, issue);
      printRunResult(result);
    });

  // --------------------------------------------------------------- continue
  program
    .command("continue")
    .description("Resume the last unfinished (paused, interrupted or crashed) task of the current project")
    .option("-p, --project <project>", "Project id or name")
    .option("--task <taskId>", "Specific task id to resume")
    .action(async (opts: { task?: string }, cmd: Command) => {
      const ctx = cliContext({ events: true });
      const project = requireCliProject(ctx, cmd);
      const result = await continueProject(ctx, project, opts.task);
      printRunResult(result);
    });

  // --------------------------------------------------------------- stop
  program
    .command("stop")
    .description("Stop the active task for the current project (resume later with `bdn continue`)")
    .option("-p, --project <project>", "Project id or name")
    .option("--task <taskId>", "Specific task id to stop")
    .action((opts: { task?: string }, cmd: Command) => {
      const ctx = cliContext({ events: true });
      const project = requireCliProject(ctx, cmd);
      const task = stopProject(ctx, project, opts.task);
      if (task.status === "stopped") {
        console.log(`${green("✓")} Task ${bold(task.id)} is stopped. Run \`bdn continue\` to resume it.`);
      } else {
        console.log(`${yellow("■")} Stop requested for task ${bold(task.id)}. The agent will stop after the current call.`);
      }
    });

  // ---------------------------------------------------------------- test
  program
    .command("test")
    .description("Run the project's test / typecheck / lint checks")
    .option("-p, --project <project>", "Project id or name")
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const checks = await detectChecks(project.path);
      if (!checks.length) {
        console.log(`${yellow("!")} No test, typecheck or lint checks detected in ${project.name}.`);
        return;
      }
      const timeoutMs = Math.max(1000, settingNumber(ctx, "check_timeout_ms", 120_000));
      const results = await runChecks(project.path, { timeoutMs });
      for (const r of results) {
        const mark = r.ok ? green("✓") : red("✗");
        console.log(`${mark} ${bold(r.name)} ${dim(`(${r.display}, ${r.durationMs} ms)`)}`);
        if (!r.ok && r.output) console.log(dim(r.output.split(/\r?\n/).map((l) => `    ${l}`).join("\n")));
      }
      if (results.some((r) => !r.ok)) process.exitCode = 1;
    });

  // -------------------------------------------------------------- status
  program
    .command("status")
    .description("Show project, git, task and instruction status")
    .option("-p, --project <project>", "Project id or name")
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      console.log(bold(`Project: ${project.name}`) + ` ${dim(`(${project.id})`)} [${project.mode}]`);
      console.log(`  Folder: ${project.path}`);

      const gitStatus = await getGitStatus(ctx, project);
      if (gitStatus.isRepo) {
        const state = gitStatus.clean ? green("clean") : yellow(`${gitStatus.files.length} change(s)`);
        console.log(`  Git: branch ${gitStatus.branch || "?"} — ${state}`);
        if (!gitStatus.clean) {
          console.log(
            `       ${gitStatus.staged.length} staged, ${gitStatus.modified.length} modified, ${gitStatus.untracked.length} untracked`,
          );
        }
      } else {
        console.log("  Git: not initialized yet (Beuden runs git init on the first auto-commit)");
      }
      console.log(`  Auto-commit: ${getSettingWithDefault(ctx, "auto_commit")}  |  AI mode: ${getSettingWithDefault(ctx, "mode")}`);

      const lock = readLock(ctx.paths.locksDir, project.id);
      if (lock) console.log(`  Running now: task ${lock.taskId} ${dim(`(pid ${lock.pid})`)}`);

      const latest = ctx.store.getLatestTask(project.id);
      if (!latest) {
        console.log("  Tasks: none yet");
        return;
      }
      const task = ctx.store.getActiveTask(project.id) ?? latest;
      const steps = ctx.store.listSteps(task.id);
      console.log(`  Task: ${bold(task.id)} [${task.status}] ${task.goal}`);
      for (const s of steps) {
        console.log(`    ${stepMark(s.status)} ${s.idx + 1}. ${s.title}${s.commitHash ? dim(` [${s.commitHash.slice(0, 7)}]`) : ""}`);
      }
      if (task.error) console.log(`    ${red("Error:")} ${task.error.split(/\r?\n/)[0]}`);
      const instructions = ctx.store.listInstructions(task.id);
      if (instructions.length) {
        console.log(`  Live instructions: ${instructions.filter((i) => i.status === "applied").length} applied, ${instructions.filter((i) => i.status === "pending").length} pending`);
        for (const ins of instructions) {
          console.log(`    ${ins.status === "applied" ? green("✓") : yellow("…")} [${ins.status}] ${ins.content}`);
        }
      }
    });

  // ----------------------------------------------------------------- zip
  program
    .command("zip")
    .description("Create a clean zip of the current project (respects .gitignore, templates and protected paths)")
    .option("-p, --project <project>", "Project id or name")
    .option("-o, --out <path>", "Output zip path")
    .action(async (opts: { out?: string }, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const res = await zipProject(ctx, project, opts.out);
      console.log(`${green("✓")} Clean zip created: ${bold(res.zipPath)}`);
      console.log(`  ${res.fileCount} file(s), ${formatBytes(res.bytes)}`);
    });

  // ----------------------------------------------------------------- git
  const git = program.command("git").description("Git commands for the current project");
  git.action(() => git.help());

  git
    .command("status")
    .description("Show git status")
    .option("-p, --project <project>", "Project id or name")
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const st = await getGitStatus(ctx, project);
      if (!st.isRepo) {
        console.log("Not a git repository yet. Beuden runs git init on the first auto-commit.");
        return;
      }
      console.log(`On branch ${bold(st.branch || "?")}${st.clean ? ` — ${green("working tree clean")}` : ""}`);
      if (st.ahead) console.log(`  ahead of remote by ${st.ahead} commit(s)`);
      if (st.behind) console.log(`  behind remote by ${st.behind} commit(s)`);
      for (const f of st.files) {
        const tag = f.status.includes("?") ? yellow("untracked") : f.status.includes("A") ? green("added") : f.status.includes("D") ? red("deleted") : yellow("modified");
        console.log(`  ${f.status}  ${f.path}  ${dim(`(${tag})`)}`);
      }
    });

  git
    .command("log")
    .description("Show recent commits")
    .option("-p, --project <project>", "Project id or name")
    .option("-n, --limit <n>", "Number of commits", "15")
    .action(async (opts: { limit: string }, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const commits = await getGitLog(ctx, project, Math.max(1, Number(opts.limit) || 15));
      if (!commits.length) {
        console.log("No commits yet.");
        return;
      }
      for (const c of commits) {
        console.log(`${yellow(c.shortHash)} ${c.subject} ${dim(`— ${c.author}, ${c.date.slice(0, 10)}`)}`);
      }
    });

  git
    .command("commit")
    .description("Manually commit all safe changes (never stages secrets, ignored or protected paths)")
    .requiredOption("-m, --message <message>", "Commit message")
    .option("-p, --project <project>", "Project id or name")
    .action(async (opts: { message: string }, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const res = await commitProjectChanges(ctx, project, opts.message);
      if (res.unstagedUnsafe.length) {
        console.log(`${yellow("!")} Removed protected path(s) from the git index: ${res.unstagedUnsafe.join(", ")}`);
      }
      if (!res.committed) {
        console.log(`${yellow("!")} Nothing safe to commit.`);
        return;
      }
      console.log(`${green("✓")} Committed ${yellow(res.hash?.slice(0, 7) ?? "")}: ${res.message}`);
      console.log(`  ${res.files.length} file(s): ${res.files.join(", ")}`);
    });

  // -------------------------------------------------------------- ignore
  const ignore = program.command("ignore").description("Manage .gitignore templates and protected paths");
  ignore.action(() => ignore.help());

  ignore
    .command("list")
    .description("Show hard rules, templates, protected paths and current .gitignore")
    .option("-p, --project <project>", "Project id or name")
    .action((_opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const info = getIgnoreInfo(ctx, project);
      console.log(bold("Hard rules (always enforced):"));
      for (const r of info.hardRules) console.log(`  ${green("✓")} ${r}`);
      console.log(`  Patterns: ${info.hardPatterns.join(", ")}`);
      console.log(bold("Templates:") + ` ${info.templates.map((t) => cyan(t)).join(", ")}`);
      console.log(bold("Protected paths:"));
      if (!info.protectedRules.length) console.log(dim("  (none)"));
      for (const r of info.protectedRules) console.log(`  ${r.path} ${dim(`(${r.type})`)}`);
      console.log(bold(".gitignore:"));
      console.log(info.gitignore ? info.gitignore.split(/\r?\n/).map((l) => `  ${l}`).join("\n") : dim("  (not created yet — run `bdn ignore apply`)"));
    });

  ignore
    .command("templates")
    .description("List available ignore templates and which ones are active")
    .option("-p, --project <project>", "Project id or name")
    .action((_opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const info = getIgnoreInfo(ctx, project);
      for (const t of info.allTemplates) {
        const active = info.templates.includes(t.id);
        console.log(`${active ? green("✓") : dim("·")} ${bold(t.id)} ${dim(`— ${t.title}: ${t.description}`)}`);
      }
    });

  ignore
    .command("add <path>")
    .description("Add a protected path (never committed, zipped or written by the agent)")
    .option("-p, --project <project>", "Project id or name")
    .action((rulePath: string, _opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const normalized = addIgnoreRule(ctx, project, rulePath);
      console.log(`${green("✓")} Protected path added: ${bold(normalized)}`);
    });

  ignore
    .command("remove <path>")
    .description("Remove a protected path")
    .option("-p, --project <project>", "Project id or name")
    .action((rulePath: string, _opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const removed = removeIgnoreRule(ctx, project, rulePath);
      if (removed) console.log(`${green("✓")} Protected path removed: ${rulePath}`);
      else {
        console.log(`${yellow("!")} Protected path was not found: ${rulePath}`);
        process.exitCode = 1;
      }
    });

  ignore
    .command("use <templates...>")
    .description("Choose ignore templates (comma separated, e.g. node,bun) and update .gitignore")
    .option("-p, --project <project>", "Project id or name")
    .action((templatesIn: string[], _opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const ids = templatesIn.flatMap((t) => t.split(",")).map((t) => t.trim()).filter(Boolean);
      for (const id of ids) {
        if (!TEMPLATES[id]) throw new Error(`Unknown template "${id}". Available: ${Object.keys(TEMPLATES).join(", ")}`);
      }
      const used = setProjectTemplates(ctx, project, ids);
      console.log(`${green("✓")} Templates set: ${used.join(", ")}`);
      console.log("  .gitignore updated.");
    });

  ignore
    .command("apply")
    .description("Create or update .gitignore from templates and protected paths")
    .option("-p, --project <project>", "Project id or name")
    .action((_opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const res = ensureProjectGitignore(ctx, project);
      console.log(res.changed ? `${green("✓")} .gitignore updated (+${res.added.length} rule(s))` : `${green("✓")} .gitignore is already up to date`);
      console.log(`  Templates: ${res.templates.join(", ")}`);
    });

  // ------------------------------------------------------------------ ls
  program
    .command("ls")
    .description("List all projects")
    .action(() => {
      const ctx = cliContext();
      const list = listProjectsInfo(ctx);
      if (!list.length) {
        console.log("No projects yet. Run `bdn open <path>`, `bdn new <name>` or `bdn build \"...\"`.");
        return;
      }
      for (const info of list) {
        const p = info.project;
        const mark = info.isCurrent ? green("*") : " ";
        const lock = info.lock || info.activeTask?.status === "running" ? yellow(`[running ${info.lock?.taskId ?? info.activeTask?.id ?? ""}]`) : "";
        const task = info.activeTask ? yellow(`[${info.activeTask.status}]`) : dim("[idle]");
        console.log(`${mark} ${bold(p.id)}  ${p.name}  ${dim(`[${p.mode}]`)} ${task} ${lock}`);
        console.log(`    ${p.path}`);
      }
    });

  // -------------------------------------------------------------- switch
  program
    .command("switch <project>")
    .description("Switch the current project")
    .action((ref: string) => {
      const ctx = cliContext();
      const project = switchProject(ctx, ref);
      console.log(`${green("✓")} Switched to ${bold(project.name)} ${dim(`(${project.id})`)}`);
      console.log(`  Folder: ${project.path}`);
    });

  // ---------------------------------------------------------------- tell
  program
    .command("tell <instruction>")
    .aliases(["say", "instruct", "steer"])
    .description("Send a live instruction to the running agent (processed before the task finishes)")
    .option("-p, --project <project>", "Project id or name")
    .action((instruction: string, _opts: unknown, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const res = tellProject(ctx, project, instruction);
      console.log(`${magenta("✦")} Instruction queued for task ${bold(res.task.id)} ${dim(`(${res.task.status})`)}`);
      console.log(`  "${res.instruction.content}"`);
      if (res.task.status === "running") {
        console.log("  The agent will pick it up now and apply it before the task finishes.");
      } else if (res.task.status === "paused") {
        console.log("  The task is paused. Run `bdn continue` to resume and apply this instruction.");
      } else {
        console.log("  The agent will pick it up before the task finishes.");
      }
    });

  // --------------------------------------------------------------- tasks
  program
    .command("tasks")
    .description("Show task history for the current project")
    .option("-p, --project <project>", "Project id or name")
    .option("-n, --limit <n>", "Number of tasks", "15")
    .action((opts: { limit: string }, cmd: Command) => {
      const ctx = cliContext();
      const project = requireCliProject(ctx, cmd);
      const tasks = ctx.store.listTasks(project.id, Math.max(1, Number(opts.limit) || 15));
      if (!tasks.length) {
        console.log("No tasks yet.");
        return;
      }
      for (const t of tasks) {
        const steps = ctx.store.listSteps(t.id);
        const done = steps.filter((s) => s.status === "completed").length;
        const color = t.status === "completed" ? green : t.status === "paused" || t.status === "failed" ? yellow : cyan;
        console.log(`${bold(t.id)} ${color(`[${t.status}]`)} ${t.kind}  ${dim(`${done}/${steps.length} steps, ${t.createdAt.slice(0, 16).replace("T", " ")}`)}`);
        console.log(`    ${t.goal}`);
      }
    });

  // ------------------------------------------------------------ settings
  const settings = program.command("settings").aliases(["config"]).description("View or change settings (auto-commit, AI mode/models, token, limits)");
  settings.action(() => {
    const ctx = cliContext();
    printSettings(ctx);
  });

  settings
    .command("list", { isDefault: true })
    .description("List settings")
    .action(() => {
      const ctx = cliContext();
      printSettings(ctx);
    });

  settings
    .command("get <key>")
    .description("Get a setting value")
    .action((key: string) => {
      const ctx = cliContext();
      const masked = listSettingsMasked(ctx.store);
      if (masked[key] !== undefined) console.log(masked[key]);
      else if (key in { auto_commit: 1, mode: 1, model_default: 1, model_quality: 1, model_fast: 1, max_fix_attempts: 1, check_timeout_ms: 1, instruction_poll_ms: 1, final_checks: 1 }) {
        console.log(getSettingWithDefault(ctx, key));
      } else {
        console.log("(not set)");
      }
    });

  settings
    .command("set <key> <value>")
    .description("Change a setting, e.g. auto_commit=on|off|ask, mode=default|quality|fast, replicate_token=..., model_implement=owner/name")
    .action((key: string, value: string) => {
      const ctx = cliContext();
      if (key === "auto_commit" && !["on", "off", "ask"].includes(value)) {
        throw new Error("auto_commit must be one of: on, off, ask");
      }
      if (key === "mode" && !["default", "quality", "fast"].includes(value)) {
        throw new Error("mode must be one of: default, quality, fast");
      }
      if (["max_fix_attempts", "check_timeout_ms", "instruction_poll_ms"].includes(key)) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) throw new Error(`${key} must be a number.`);
      }
      if (key === "final_checks" && !["on", "off"].includes(value)) {
        throw new Error("final_checks must be on or off.");
      }
      ctx.store.setSetting(key, value);
      if (key === "replicate_token") console.log(`${green("✓")} replicate_token saved (hidden).`);
      else console.log(`${green("✓")} ${key} = ${value}`);
    });

  settings
    .command("unset <key>")
    .description("Remove a stored setting")
    .action((key: string) => {
      const ctx = cliContext();
      ctx.store.deleteSetting(key);
      console.log(`${green("✓")} Removed setting: ${key}`);
    });

  // ------------------------------------------------------------------ ui
  program
    .command("ui")
    .description("Start the Beuden web UI (clean local UI at http://127.0.0.1:4317)")
    .option("--port <port>", "Port to listen on", "4317")
    .action(async (opts: { port: string }) => {
      const port = Number(opts.port) || 4317;
      const mod = await import("../../../apps/web/server.ts");
      const { url } = mod.startServer({ port });
      console.log(`${green("✓")} Beuden UI running at ${bold(url)}`);
      console.log("  Press Ctrl+C to stop.");
    });

  return program;
}

function printSettings(ctx: CoreContext): void {
  const stored = listSettingsMasked(ctx.store);
  const shown: Record<string, string> = { ...stored };
  for (const key of ["auto_commit", "mode", "model_default", "model_quality", "model_fast", "max_fix_attempts", "check_timeout_ms", "final_checks"]) {
    if (shown[key] === undefined) shown[key] = getSettingWithDefault(ctx, key) + dim(" (default)");
  }
  console.log(bold("Beuden settings:"));
  for (const [key, value] of Object.entries(shown).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${key} = ${value}`);
  }
  if (!process.env.REPLICATE_API_TOKEN) console.log(dim("  (REPLICATE_API_TOKEN is not set in the environment)"));
}

export async function main(argv: string[] = process.argv): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(argv);
}

if (import.meta.main) {
  main().catch((err: any) => {
    const name = err?.name;
    if (name === "ProjectBusyError" || name === "ProjectNotFoundError" || name === "NoActiveTaskError" || name === "MissingTokenError") {
      console.error(`${red("✗")} ${err.message}`);
    } else {
      console.error(`${red("✗")} ${err?.message ?? err}`);
    }
    process.exitCode = 1;
  });
}

