import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AiAbortedError, type AiClient, type AiRole } from "@beuden/ai-client";
import { analyze } from "@beuden/analyzer";
import { listFiles } from "@beuden/file-system";
import { GitManager } from "@beuden/git-manager";
import { isForbiddenPath, normalizeRelPath } from "@beuden/ignore-manager";
import { applyChanges, normalizeChanges } from "./changes";
import { detectChecks, formatCheckResults, runChecks, type CheckResult } from "./checks";
import { extractJson } from "./json";
import { ProjectLock, type LockInfo } from "./locks";
import {
  FIX_SYSTEM,
  IMPLEMENT_SYSTEM,
  PLAN_SYSTEM,
  buildContext,
  buildPlanPrompt,
  buildStepPrompt,
  deriveCommitMessage,
  shorten,
} from "./prompts";
import {
  answerTaskQuestion,
  emit,
  ensureProjectGitignore,
  getIgnoreOptions,
  getSettingWithDefault,
  isSafeCommitPath,
  isStatusQuestion,
  isStopRequested,
  resolveAi,
  settingNumber,
  stopFlagKey,
  type CoreContext,
} from "./service";
import type { Instruction, Project, Task, TaskStep } from "./types";

class StopRequestedError extends Error {
  constructor() {
    super("Stopped by user.");
    this.name = "StopRequestedError";
  }
}

export class ProjectBusyError extends Error {
  constructor(
    public readonly project: Project,
    public readonly owner: LockInfo | null,
  ) {
    super(
      `Project "${project.name}" (${project.id}) is already being worked on${
        owner?.taskId ? ` by task ${owner.taskId}` : ""
      }. Wait for it to finish, or send instructions with \`bdn tell "..."\` (or \`bdn say "..."\`).`,
    );
    this.name = "ProjectBusyError";
  }
}

export interface RunResult {
  task: Task;
  steps: TaskStep[];
  instructions: Instruction[];
  summary: string;
}

function newTaskId(): string {
  return `tsk_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

/** "continue", "resume" and similar words are resume commands, not real project instructions. */
export function isResumeCommand(text: string): boolean {
  return /^(?:please\s+)?(?:continue|resume|go\s+on|keep\s+going|carry\s+on)(?:\s+please)?[.!]?$/i.test(
    String(text ?? "").trim(),
  );
}

/** Mark resume-command instructions as handled so they never become plan steps. */
function dropResumeCommands(ctx: CoreContext, items: Instruction[]): Instruction[] {
  const real: Instruction[] = [];
  for (const ins of items) {
    if (isResumeCommand(ins.content)) ctx.store.markInstructionApplied(ins.id);
    else real.push(ins);
  }
  return real;
}

/** Answer status questions locally and drop resume words; only real instructions become plan steps. */
function splitActionable(
  ctx: CoreContext,
  project: Project,
  task: Task,
  items: Instruction[],
): Instruction[] {
  const real: Instruction[] = [];
  for (const ins of dropResumeCommands(ctx, items)) {
    if (isStatusQuestion(ins.content)) {
      answerTaskQuestion(ctx, project, task, ins.content);
      ctx.store.markInstructionApplied(ins.id);
    } else {
      real.push(ins);
    }
  }
  return real;
}

interface PlannedStep {
  title: string;
  description: string;
  files: string[];
  commitMessage: string;
}

function normalizePlan(raw: any): PlannedStep[] {
  const rawSteps = Array.isArray(raw) ? raw : raw && Array.isArray(raw.steps) ? raw.steps : null;
  if (!rawSteps || !rawSteps.length) {
    throw new Error('Planner response is missing a non-empty "steps" array.');
  }
  const steps: PlannedStep[] = [];
  for (const [i, s] of rawSteps.slice(0, 12).entries()) {
    if (!s || typeof s !== "object") continue;
    const title = typeof s.title === "string" && s.title.trim() ? shorten(s.title, 120) : `Step ${i + 1}`;
    const description =
      typeof s.description === "string" && s.description.trim() ? s.description.trim() : title;
    let files: string[] = [];
    if (Array.isArray(s.files)) {
      files = (s.files as unknown[])
        .filter((f): f is string => typeof f === "string")
        .map((f: string) => normalizeRelPath(f))
        .filter((f: string) => f && !isForbiddenPath(f) && f !== ".gitignore");
    }
    const commitRaw =
      typeof s.commitMessage === "string"
        ? s.commitMessage.trim()
        : typeof s.commit_message === "string"
          ? s.commit_message.trim()
          : "";
    steps.push({
      title,
      description,
      files: [...new Set(files)],
      commitMessage: commitRaw || deriveCommitMessage(title),
    });
  }
  if (!steps.length) throw new Error("Planner did not return any usable steps.");
  return steps;
}

function instructionStepInput(ins: Instruction) {
  const short = shorten(ins.content, 60);
  return {
    title: `Apply live instruction: ${short}`,
    description:
      `The user sent this instruction while the task was running:\n"${ins.content}"\n\n` +
      `Apply this instruction to the current project now, completely and cleanly. Do not undo or revert work that is already done. ` +
      `If the instruction changes earlier work (for example a color, label, layout or behaviour), update the relevant files so the change is visible.`,
    files: [] as string[],
    commitMessage: deriveCommitMessage(`apply user instruction: ${shorten(ins.content, 70)}`),
    instructionId: ins.id,
  };
}

function hasActionablePending(ctx: CoreContext, taskId: string): boolean {
  return ctx.store
    .listPendingInstructions(taskId)
    .some((ins) => !isResumeCommand(ins.content) && !isStatusQuestion(ins.content));
}

/**
 * Run one AI request while watching the instruction queue.
 * If a new instruction arrives, the request is aborted and its result is
 * discarded (stale=true) so the agent handles the instruction first.
 */
async function callAiWithWatch(
  ctx: CoreContext,
  project: Project,
  task: Task,
  ai: AiClient,
  req: { role: AiRole; system: string; prompt: string },
  allowInstructionAbort = true,
): Promise<{ text: string; stale: boolean }> {
  if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
  const controller = new AbortController();
  const pollMs = Math.max(20, ctx.pollMs ?? settingNumber(ctx, "instruction_poll_ms", 200));
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopSeen = false;
  if (allowInstructionAbort) {
    timer = setInterval(() => {
      try {
        if (isStopRequested(ctx, task.id)) {
          stopSeen = true;
          controller.abort();
          return;
        }
        if (hasActionablePending(ctx, task.id)) controller.abort();
      } catch {
        /* ignore polling errors */
      }
    }, pollMs);
    if ((timer as any).unref) (timer as any).unref();
  }
  try {
    const text = await ai.complete({
      ...req,
      signal: controller.signal,
      onRetry: (info) => {
        const waitSec = Math.max(1, Math.round(info.delayMs / 1000));
        const what =
          info.status === 429
            ? "Replicate rate limit reached (429)"
            : info.status
              ? `Replicate request failed (${info.status})`
              : "Replicate request failed";
        emit(
          ctx,
          project,
          task,
          "ai_retry",
          `${what}: ${info.reason}. Waiting ${waitSec}s, then retry ${info.attempt}/${info.maxAttempts}...`,
          info,
        );
      },
    });
    if (stopSeen || isStopRequested(ctx, task.id)) throw new StopRequestedError();
    const stale = allowInstructionAbort ? hasActionablePending(ctx, task.id) : false;
    return { text, stale };
  } catch (err: any) {
    if (stopSeen || isStopRequested(ctx, task.id)) throw new StopRequestedError();
    if (controller.signal.aborted && hasActionablePending(ctx, task.id)) {
      return { text: "", stale: true };
    }
    if (err instanceof AiAbortedError && hasActionablePending(ctx, task.id)) {
      return { text: "", stale: true };
    }
    throw err;
  } finally {
    if (timer) clearInterval(timer);
  }
}

/** Claim pending instructions and turn each one into its own plan step. */
function absorbPending(
  ctx: CoreContext,
  project: Project,
  task: Task,
  insertAt: number | "end",
): Instruction[] {
  const items = splitActionable(ctx, project, task, ctx.store.takePendingInstructions(task.id));
  if (!items.length) return [];
  for (const ins of items) {
    emit(ctx, project, task, "instruction_received", `Live instruction received: "${shorten(ins.content, 140)}"`, {
      instructionId: ins.id,
    });
  }
  const inputs = items.map(instructionStepInput);
  const created =
    insertAt === "end"
      ? ctx.store.addSteps(task.id, inputs)
      : ctx.store.insertStepsAt(task.id, insertAt, inputs);
  created.forEach((step, i) => ctx.store.bindInstructionToStep(items[i].id, step.id));
  emit(ctx, project, task, "plan_updated", `Added ${created.length} live instruction step(s) to the plan.`, {
    instructionIds: items.map((i) => i.id),
    stepIds: created.map((s) => s.id),
  });
  return items;
}

/** Build the initial plan (AI planner) and persist it. */
async function ensurePlan(ctx: CoreContext, project: Project, task: Task, ai: AiClient): Promise<void> {
  if (ctx.store.listSteps(task.id).length > 0) return;
  emit(ctx, project, task, "analyzing", "Analyzing project...");
  const gi = ensureProjectGitignore(ctx, project);
  if (gi.changed) {
    emit(ctx, project, task, "gitignore_updated", `.gitignore updated (+${gi.added.length} rule(s)).`, {
      added: gi.added,
      templates: gi.templates,
    });
  }
  const analysis = await analyze(project.path);
  const ignoreOptions = getIgnoreOptions(ctx, project);
  const tree = listFiles(project.path, ignoreOptions, { maxFiles: 200 });
  const context = buildContext(project.path, ignoreOptions, [], 45_000);

  let checkOutput: string | null = null;
  if (task.kind === "fix") {
    const timeoutMs = Math.max(1000, settingNumber(ctx, "check_timeout_ms", 120_000));
    const checks = await detectChecks(project.path);
    if (checks.length) {
      emit(ctx, project, task, "checks_running", `Running checks before planning the fix: ${checks.map((c) => c.name).join(", ")}...`);
      const results = await runChecks(project.path, { timeoutMs });
      if (results.some((r) => !r.ok)) checkOutput = formatCheckResults(results.filter((r) => !r.ok));
    }
  }

  const early: Instruction[] = [];
  let liveTexts: string[] = [];
  while (true) {
    const prompt = buildPlanPrompt({
      goal: task.goal,
      kind: task.kind,
      analysis: analysis.summary,
      tree,
      context: context.text,
      liveInstructions: liveTexts,
      checkOutput,
    });
    emit(ctx, project, task, "ai_call", "Planning the steps...");
    const { text, stale } = await callAiWithWatch(ctx, project, task, ai, {
      role: "plan",
      system: PLAN_SYSTEM,
      prompt,
    });
    if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
    if (stale) {
      const more = splitActionable(ctx, project, task, ctx.store.takePendingInstructions(task.id));
      if (more.length) {
        early.push(...more);
        for (const ins of more) {
          emit(ctx, project, task, "instruction_received", `Live instruction received while planning: "${shorten(ins.content, 140)}"`, {
            instructionId: ins.id,
          });
        }
        liveTexts = early.map((i) => i.content);
      }
      continue;
    }
    let raw: unknown;
    try {
      raw = extractJson(text);
    } catch (err: any) {
      throw new Error(`Planner returned invalid JSON: ${err?.message ?? err}`);
    }
    const plan = normalizePlan(raw);
    ctx.store.addSteps(task.id, plan);
    if (early.length) {
      const created = ctx.store.addSteps(task.id, early.map(instructionStepInput));
      created.forEach((step, i) => ctx.store.bindInstructionToStep(early[i].id, step.id));
    }
    const all = ctx.store.listSteps(task.id);
    emit(ctx, project, task, "plan_created", `Plan created (${all.length} step(s)): ${all.map((s) => s.title).join(" → ")}`, {
      steps: all.map((s) => ({ idx: s.idx, title: s.title })),
    });
    return;
  }
}

function normalizeCommitMessage(msg: string | null | undefined, step: TaskStep): string {
  const clean = String(msg ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return deriveCommitMessage(step.title);
  return deriveCommitMessage(clean);
}

function summarizeResults(results: CheckResult[]) {
  return results.map((r) => ({
    name: r.name,
    ok: r.ok,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    output: r.ok ? "" : r.output.slice(0, 1500),
  }));
}

/** Auto-commit one coherent unit of work (a completed step), never secrets. */
async function commitStepForStep(
  ctx: CoreContext,
  project: Project,
  task: Task,
  step: TaskStep,
  touchedFiles: string[],
  message: string,
): Promise<{ committed: boolean; hash: string | null }> {
  const mode = getSettingWithDefault(ctx, "auto_commit");
  if (mode === "off") {
    emit(ctx, project, task, "commit_skipped", `Auto-commit is off; changes for "${step.title}" stay in the working tree.`, {
      stepId: step.id,
    });
    return { committed: false, hash: null };
  }
  if (mode === "ask") {
    if (!ctx.confirmCommit) {
      emit(ctx, project, task, "commit_skipped", `Auto-commit is set to ask, but no prompt is available; changes for "${step.title}" stay uncommitted.`, {
        stepId: step.id,
      });
      return { committed: false, hash: null };
    }
    let ok = false;
    try {
      ok = await ctx.confirmCommit(`Commit step "${step.title}"?\nMessage: ${message}`);
    } catch {
      ok = false;
    }
    if (!ok) {
      emit(ctx, project, task, "commit_skipped", `Commit skipped by user for "${step.title}".`, { stepId: step.id });
      return { committed: false, hash: null };
    }
  }

  const git = new GitManager(project.path);
  let freshRepo = false;
  if (!fs.existsSync(path.join(project.path, ".git"))) {
    await git.init();
    freshRepo = true;
    emit(ctx, project, task, "git_init", "Initialized git repository.", { stepId: step.id });
  }
  const ignoreOptions = getIgnoreOptions(ctx, project);
  const touchedRels = [...new Set(touchedFiles.map((rel) => normalizeRelPath(rel)).filter(Boolean))];
  if (freshRepo) touchedRels.push(".gitignore");
  const safeCandidates = touchedRels.filter((rel) => isSafeCommitPath(rel, ignoreOptions));
  if (!safeCandidates.length) {
    emit(ctx, project, task, "info", "No committable file changes for this step.", { stepId: step.id });
    return { committed: false, hash: null };
  }
  // One status call and one check-ignore call run in parallel to keep git fast.
  const [status, ignoredSet] = await Promise.all([git.status(), git.checkIgnored(safeCandidates)]);
  const staged = [...new Set(status.staged.map((rel) => normalizeRelPath(rel)).filter(Boolean))];
  if (staged.length) {
    const stagedForbidden = staged.filter((rel) => !isSafeCommitPath(rel, ignoreOptions));
    const stagedSafe = staged.filter((rel) => isSafeCommitPath(rel, ignoreOptions));
    const stagedIgnored = stagedSafe.length ? await git.checkIgnored(stagedSafe) : new Set<string>();
    const unsafe = [...new Set([...stagedForbidden, ...stagedSafe.filter((rel) => stagedIgnored.has(rel))])];
    if (unsafe.length) {
      await git.unstageFiles(unsafe);
      emit(ctx, project, task, "info", `Removed protected path(s) from the git index: ${unsafe.join(", ")}`, {
        stepId: step.id,
        paths: unsafe,
      });
    }
  }
  const changedSet = new Set(status.files.map((f) => normalizeRelPath(f.path)));
  const safe = safeCandidates.filter(
    (rel) => !ignoredSet.has(rel) && (fs.existsSync(path.join(project.path, rel)) || changedSet.has(rel)),
  );
  if (!safe.length) {
    emit(ctx, project, task, "info", "No committable file changes for this step.", { stepId: step.id });
    return { committed: false, hash: null };
  }
  try {
    const res = await git.commit(message, safe, { partial: !freshRepo });
    if (res.committed) {
      ctx.store.touchProject(project.id);
      emit(ctx, project, task, "commit", `Committed ${res.hash?.slice(0, 7)}: ${message}`, {
        stepId: step.id,
        hash: res.hash,
        message,
        files: safe,
      });
    } else {
      emit(ctx, project, task, "info", "Nothing new to commit for this step.", { stepId: step.id });
    }
    return res;
  } catch (err: any) {
    emit(ctx, project, task, "commit_failed", `Commit failed: ${err?.message ?? err}`, { stepId: step.id });
    throw err;
  }
}

interface StepOutcome {
  ok: boolean;
  feedback: string;
}

/** Generate, apply, check, fix and commit one step. */
async function runStep(
  ctx: CoreContext,
  project: Project,
  task: Task,
  step: TaskStep,
  ai: AiClient,
  maxFix: number,
  timeoutMs: number,
  runTouched: Set<string>,
): Promise<StepOutcome> {
  const stepTouched = new Set<string>();
  let attempts = 0;
  let feedback: string | null = step.error
    ? `A previous attempt at this step failed. Continue from the current project files and fix it:\n${step.error.slice(0, 6000)}`
    : null;

  while (true) {
    if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
    const maxGenerations = maxFix + 1;
    if (attempts >= maxGenerations) {
      return { ok: false, feedback: feedback ?? "Step failed." };
    }
    // Instructions that arrived while idle between steps are placed next in the plan.
    if (attempts === 0 && feedback === null && ctx.store.hasPendingInstructions(task.id)) {
      absorbPending(ctx, project, task, step.idx + 1);
    }

    const stepsNow = ctx.store.listSteps(task.id);
    const ignoreOptions = getIgnoreOptions(ctx, project);
    const tree = listFiles(project.path, ignoreOptions, { maxFiles: 150 });
    const requested = [...step.files, ...stepTouched];
    const context = buildContext(project.path, ignoreOptions, requested, 60_000);
    const liveInstructions = ctx.store.listInstructions(task.id).map((i) => i.content);
    const role: "implement" | "fix" = feedback ? "fix" : "implement";
    const prompt = buildStepPrompt({
      goal: task.goal,
      kind: task.kind,
      steps: stepsNow,
      step,
      tree,
      context: context.text,
      liveInstructions,
      previousFeedback: feedback,
      role,
    });
    emit(
      ctx,
      project,
      task,
      "ai_call",
      `Generating changes for "${step.title}"${feedback ? " (repair attempt)" : ""}...`,
      { stepId: step.id },
    );
    const { text, stale } = await callAiWithWatch(ctx, project, task, ai, {
      role,
      system: role === "fix" ? FIX_SYSTEM : IMPLEMENT_SYSTEM,
      prompt,
    });
    if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
    if (stale) {
      // A live instruction arrived mid-generation: drop this reply and handle the instruction next.
      absorbPending(ctx, project, task, step.idx + 1);
      continue;
    }

    let changes;
    try {
      changes = normalizeChanges(extractJson(text));
    } catch (err: any) {
      attempts++;
      const msg = err?.message ?? String(err);
      feedback = `Your previous response could not be used: ${msg}\nReturn ONLY valid JSON with the required "files", "patches" or "delete" fields.`;
      emit(ctx, project, task, "apply_failed", `AI response could not be applied: ${msg}`, { stepId: step.id });
      continue;
    }

    let applied;
    try {
      applied = applyChanges(project.path, changes, getIgnoreOptions(ctx, project));
    } catch (err: any) {
      attempts++;
      const msg = err?.message ?? String(err);
      feedback = `Applying your changes failed: ${msg}\nCurrent project files are shown above. Return corrected changes (full "files" content or exact "find" text in "patches").`;
      emit(ctx, project, task, "apply_failed", `Could not apply changes: ${msg}`, { stepId: step.id });
      continue;
    }
    for (const rel of applied.touched) {
      stepTouched.add(rel);
      runTouched.add(rel);
    }
    if (applied.skipped.length) {
      emit(ctx, project, task, "info", `Skipped protected or forbidden path(s): ${applied.skipped.map((s) => s.path).join(", ")}`, {
        stepId: step.id,
        skipped: applied.skipped,
      });
    }
    const changedFiles = [...new Set(applied.touched)];
    emit(
      ctx,
      project,
      task,
      "files_written",
      changedFiles.length
        ? `Updated ${changedFiles.length} file(s): ${changedFiles.slice(0, 8).join(", ")}${changedFiles.length > 8 ? " …" : ""}${changes.note ? ` — ${shorten(changes.note, 140)}` : ""}`
        : "No file changes were needed.",
      { stepId: step.id, files: changedFiles },
    );

    // Add any newly detected dangerous-folder rules (and .gitignore if missing).
    const gi = ensureProjectGitignore(ctx, project);
    if (gi.changed) {
      emit(ctx, project, task, "gitignore_updated", `.gitignore updated (+${gi.added.length} rule(s)).`, {
        stepId: step.id,
        added: gi.added,
      });
    }

    const checks = await detectChecks(project.path);
    if (checks.length) {
      emit(ctx, project, task, "checks_running", `Running checks: ${checks.map((c) => c.name).join(", ")}...`, {
        stepId: step.id,
      });
      const results = await runChecks(project.path, { timeoutMs });
      if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
      const passed = results.every((r) => r.ok);
      emit(
        ctx,
        project,
        task,
        passed ? "checks_passed" : "checks_failed",
        passed
          ? `Checks passed: ${results.map((r) => r.name).join(", ")}`
          : `Checks failed: ${results.filter((r) => !r.ok).map((r) => r.name).join(", ")}`,
        { stepId: step.id, results: summarizeResults(results) },
      );
      if (!passed) {
        attempts++;
        feedback = `Some checks failed after your changes. Fix the root cause so every check passes. Do not weaken or delete tests.\n\n${formatCheckResults(results)}`;
        if (attempts < maxGenerations && ctx.store.hasPendingInstructions(task.id)) {
          absorbPending(ctx, project, task, step.idx + 1);
        }
        continue;
      }
    }

    // Step passed: commit this coherent unit of work.
    if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
    const message = normalizeCommitMessage(changes.commitMessage ?? step.commitMessage, step);
    const commit = await commitStepForStep(ctx, project, task, step, [...stepTouched], message);
    ctx.store.updateStep(step.id, {
      status: "completed",
      commitHash: commit.hash,
      commitMessage: message,
      error: null,
    });
    ctx.store.updateTask(task.id, { currentStep: step.idx });
    if (step.instructionId) {
      ctx.store.markInstructionApplied(step.instructionId);
      const ins = ctx.store.getInstruction(step.instructionId);
      emit(ctx, project, task, "instruction_applied", `Applied live instruction: "${shorten(ins?.content ?? "", 140)}"`, {
        instructionId: step.instructionId,
        stepId: step.id,
      });
    }
    return { ok: true, feedback: "" };
  }
}

async function mainLoop(
  ctx: CoreContext,
  project: Project,
  task: Task,
  ai: AiClient,
  maxFix: number,
  timeoutMs: number,
  finalChecksEnabled: boolean,
  touched: Set<string>,
): Promise<{ paused: boolean; error?: string }> {
  let finalVerified = false;
  while (true) {
    if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
    // Absorb instructions that arrived since the last step: put them before the next pending step.
    if (ctx.store.hasPendingInstructions(task.id)) {
      const nextBefore = ctx.store.getNextPendingStep(task.id);
      absorbPending(ctx, project, task, nextBefore ? nextBefore.idx : "end");
    }
    const next = ctx.store.getNextPendingStep(task.id);
    if (!next) {
      if (ctx.store.hasPendingInstructions(task.id)) continue;
      if (finalChecksEnabled && !finalVerified) {
        finalVerified = true;
        const checks = await detectChecks(project.path);
        if (checks.length) {
          emit(ctx, project, task, "checks_running", `Final verification: ${checks.map((c) => c.name).join(", ")}...`);
          const results = await runChecks(project.path, { timeoutMs });
          const passed = results.every((r) => r.ok);
          emit(
            ctx,
            project,
            task,
            passed ? "checks_passed" : "checks_failed",
            passed ? "Final checks passed." : `Final checks failed: ${results.filter((r) => !r.ok).map((r) => r.name).join(", ")}`,
            { results: summarizeResults(results) },
          );
          if (!passed) {
            ctx.store.addSteps(task.id, [
              {
                title: "Fix final check failures",
                description: `Final verification failed. Fix these failures without breaking other work:\n\n${formatCheckResults(
                  results.filter((r) => !r.ok),
                ).slice(0, 6000)}`,
                files: [],
                commitMessage: "fix: resolve final check failures",
              },
            ]);
            continue;
          }
        }
      }
      break;
    }

    const total = ctx.store.listSteps(task.id).length;
    ctx.store.updateStep(next.id, { status: "running", error: null });
    ctx.store.updateTask(task.id, { status: "running", currentStep: next.idx, error: null });
    emit(ctx, project, task, "step_started", `Step ${next.idx + 1}/${total}: ${next.title}`, {
      stepId: next.id,
      idx: next.idx,
    });
    const outcome = await runStep(ctx, project, task, next, ai, maxFix, timeoutMs, touched);
    if (isStopRequested(ctx, task.id)) throw new StopRequestedError();
    if (!outcome.ok) {
      ctx.store.updateStep(next.id, { status: "failed", error: outcome.feedback });
      const firstLine = outcome.feedback.split(/\r?\n/).find((l) => l.trim()) ?? "Step did not pass.";
      return {
        paused: true,
        error: `Step "${next.title}" did not pass after ${maxFix + 1} attempt(s): ${shorten(firstLine, 200)}`,
      };
    }
  }
  return { paused: false };
}

/** Short feed message that says what was done, not the raw task input. */
function formatCompletionMessage(ctx: CoreContext, task: Task, touchedFiles: string[] = []): string {
  const steps = ctx.store.listSteps(task.id);
  const done = steps.filter((s) => s.status === "completed");
  const commits = steps.filter((s) => s.commitHash);
  const lines: string[] = [];
  lines.push(`Task completed — ${done.length} of ${steps.length} step(s) done.`);
  for (const s of done.slice(0, 8)) {
    lines.push(`✓ ${s.title}`);
  }
  if (done.length > 8) lines.push(`… and ${done.length - 8} more step(s).`);
  if (touchedFiles.length) {
    lines.push(`Files changed: ${touchedFiles.slice(0, 12).join(", ")}${touchedFiles.length > 12 ? " …" : ""}`);
  }
  if (commits.length) lines.push(`${commits.length} commit(s) created.`);
  return lines.join("\n");
}

function formatRunSummary(ctx: CoreContext, project: Project, task: Task, touchedFiles: string[] = []): string {
  const steps = ctx.store.listSteps(task.id);
  const instructions = ctx.store.listInstructions(task.id);
  const commitSteps = steps.filter((s) => s.commitHash);
  const completed = steps.filter((s) => s.status === "completed").length;
  const applied = instructions.filter((i) => i.status === "applied");
  const notApplied = instructions.filter((i) => i.status !== "applied");
  const lines: string[] = [];
  lines.push(`Task: ${task.goal}`);
  lines.push(`Status: ${task.status}`);
  if (task.error) lines.push(`Error: ${task.error.split(/\r?\n/)[0]}`);
  lines.push(`Project: ${project.name} (${project.id}) — ${project.path}`);
  lines.push(`Steps: ${completed}/${steps.length} completed`);
  for (const s of steps) {
    const mark = s.status === "completed" ? "✓" : s.status === "failed" ? "✗" : s.status === "running" ? "»" : "·";
    lines.push(`  ${mark} ${s.idx + 1}. ${s.title}${s.commitHash ? ` [${s.commitHash.slice(0, 7)}]` : ""}`);
  }
  if (commitSteps.length) {
    lines.push("Commits:");
    for (const s of commitSteps) {
      lines.push(`  ${s.commitHash!.slice(0, 7)} ${s.commitMessage ?? deriveCommitMessage(s.title)}`);
    }
  }
  if (instructions.length) {
    lines.push(
      `Live instructions: ${applied.length} applied${notApplied.length ? `, ${notApplied.length} not applied yet` : ""}`,
    );
    for (const ins of instructions) {
      lines.push(`  ${ins.status === "applied" ? "✓" : "…"} "${shorten(ins.content, 140)}"`);
    }
  }
  if (touchedFiles.length) {
    lines.push(
      `Files changed in this run: ${touchedFiles.slice(0, 20).join(", ")}${touchedFiles.length > 20 ? " …" : ""}`,
    );
  }
  if (task.status === "completed") {
    lines.push(`Next: \`bdn zip --project ${project.id}\` (clean zip) and \`bdn git log --project ${project.id}\` (commits).`);
  } else if (task.status === "paused" || task.status === "stopped") {
    lines.push(`Resume: \`bdn continue --project ${project.id}\`.`);
  }
  return lines.join("\n");
}

async function executeTask(ctx: CoreContext, project: Project, task: Task, ai: AiClient): Promise<RunResult> {
  const maxFix = Math.max(0, Math.floor(settingNumber(ctx, "max_fix_attempts", 3)));
  const timeoutMs = Math.max(1000, settingNumber(ctx, "check_timeout_ms", 120_000));
  const finalChecksEnabled = getSettingWithDefault(ctx, "final_checks") !== "off";
  try {
    emit(ctx, project, task, "task_started", `Task ${task.id} started: ${task.goal}`, {
      goal: task.goal,
      kind: task.kind,
    });
    ensureProjectGitignore(ctx, project);
    await ensurePlan(ctx, project, task, ai);
    ctx.store.updateTask(task.id, { status: "running", error: null });
    const touched = new Set<string>();
    let result: { paused: boolean; error?: string } = { paused: false };
    while (true) {
      result = await mainLoop(ctx, project, task, ai, maxFix, timeoutMs, finalChecksEnabled, touched);
      if (result.paused) break;
      if (ctx.store.hasPendingInstructions(task.id)) {
        absorbPending(ctx, project, task, "end");
        continue;
      }
      break;
    }
    if (result.paused) {
      const err = result.error || "Task paused.";
      ctx.store.updateTask(task.id, { status: "paused", error: err });
      const updated = ctx.store.getTask(task.id) as Task;
      emit(ctx, project, updated, "task_paused", `Task paused: ${shorten(err, 300)}`, { error: err });
      return {
        task: updated,
        steps: ctx.store.listSteps(task.id),
        instructions: ctx.store.listInstructions(task.id),
        summary: formatRunSummary(ctx, project, updated, [...touched]),
      };
    }
    const summary = formatRunSummary(ctx, project, { ...task, status: "completed", error: null }, [...touched]);
    ctx.store.updateTask(task.id, { status: "completed", summary, error: null });
    ctx.store.touchProject(project.id);
    const finalTask = ctx.store.getTask(task.id) as Task;
    emit(ctx, project, finalTask, "task_completed", formatCompletionMessage(ctx, task, [...touched]), { summary });
    return {
      task: finalTask,
      steps: ctx.store.listSteps(task.id),
      instructions: ctx.store.listInstructions(task.id),
      summary,
    };
  } catch (err: any) {
    if (err instanceof StopRequestedError) {
      ctx.store.deleteSetting(stopFlagKey(task.id));
      const steps = ctx.store.listSteps(task.id);
      const running = steps.find((s) => s.status === "running");
      if (running) ctx.store.updateStep(running.id, { status: "pending", error: null });
      ctx.store.updateTask(task.id, { status: "stopped", error: "Stopped by user." });
      const stopped = ctx.store.getTask(task.id) as Task;
      const summaryStopped = formatRunSummary(ctx, project, stopped, []);
      ctx.store.updateTask(task.id, { summary: summaryStopped });
      emit(ctx, project, stopped, "task_stopped", `Task stopped by user: ${task.id}. Run \`bdn continue\` to resume it.`, {
        taskId: task.id,
      });
      return {
        task: ctx.store.getTask(task.id) as Task,
        steps: ctx.store.listSteps(task.id),
        instructions: ctx.store.listInstructions(task.id),
        summary: summaryStopped,
      };
    }
    const message = err?.message ?? String(err);
    const steps = ctx.store.listSteps(task.id);
    const running = steps.find((s) => s.status === "running");
    if (running) ctx.store.updateStep(running.id, { status: "failed", error: message });
    ctx.store.updateTask(task.id, { status: "paused", error: message });
    const updated = ctx.store.getTask(task.id) as Task;
    emit(ctx, project, updated, "error", `Task paused with error: ${shorten(message, 300)}`, { error: message });
    return {
      task: updated,
      steps: ctx.store.listSteps(task.id),
      instructions: ctx.store.listInstructions(task.id),
      summary: formatRunSummary(ctx, project, updated, []),
    };
  }
}

async function withProjectLock<T>(
  ctx: CoreContext,
  project: Project,
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = new ProjectLock(ctx.paths.locksDir, project.id, taskId, ctx.lockStaleMs ?? 90_000);
  const res = lock.acquire();
  if (!res.ok) throw new ProjectBusyError(project, res.owner);
  const heartbeat = setInterval(() => lock.heartbeat(), 2000);
  if ((heartbeat as any).unref) (heartbeat as any).unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    lock.release();
  }
}

/** Start a new build/change task on a project. Throws ProjectBusyError if another task is running on it. */
export async function buildProject(ctx: CoreContext, project: Project, goal: string): Promise<RunResult> {
  const cleanGoal = String(goal ?? "").trim();
  if (!cleanGoal) throw new Error("Instruction cannot be empty.");
  const ai = resolveAi(ctx);
  const taskId = newTaskId();
  return withProjectLock(ctx, project, taskId, async () => {
    ctx.store.createTask({ id: taskId, projectId: project.id, goal: cleanGoal, kind: "build" });
    ctx.store.updateTask(taskId, { status: "running" });
    ctx.store.touchProject(project.id);
    return executeTask(ctx, project, ctx.store.getTask(taskId) as Task, ai);
  });
}

/** Start a focused fix task (issue text + current failing checks are given to the planner). */
export async function fixProject(ctx: CoreContext, project: Project, issue: string): Promise<RunResult> {
  const cleanIssue = String(issue ?? "").trim();
  if (!cleanIssue) throw new Error("Issue description cannot be empty.");
  const ai = resolveAi(ctx);
  const taskId = newTaskId();
  return withProjectLock(ctx, project, taskId, async () => {
    ctx.store.createTask({ id: taskId, projectId: project.id, goal: `Fix: ${cleanIssue}`, kind: "fix" });
    ctx.store.updateTask(taskId, { status: "running" });
    ctx.store.touchProject(project.id);
    return executeTask(ctx, project, ctx.store.getTask(taskId) as Task, ai);
  });
}

/** Resume the active (paused/running) task of a project after a crash, pause or stop. */
export async function continueProject(ctx: CoreContext, project: Project, taskRef?: string): Promise<RunResult> {
  const ai = resolveAi(ctx);
  let task: Task | null;
  if (taskRef) {
    const found = ctx.store.getTask(taskRef);
    if (!found || found.projectId !== project.id) {
      throw new Error(`Task not found for project "${project.name}": ${taskRef}`);
    }
    task = found;
  } else {
    task = ctx.store.getActiveTask(project.id) ?? ctx.store.getLatestTask(project.id);
  }
  if (!task) throw new Error(`No task found for project "${project.name}". Start one with \`bdn build "..."\`.`);
  if (task.status === "completed") {
    throw new Error(`Task ${task.id} is already completed. Start a new task with \`bdn build "..."\` or \`bdn fix "..."\`.`);
  }
  const taskId = task.id;
  return withProjectLock(ctx, project, taskId, async () => {
    const resetSteps = ctx.store.resetStepsForResume(taskId);
    const resetIns = ctx.store.resetOrphanInstructions(taskId);
    // A queued "continue"/"resume" word is a resume command, not a project change.
    const pendingBefore = ctx.store.listPendingInstructions(taskId);
    const dismissed = pendingBefore.length - dropResumeCommands(ctx, pendingBefore).length;
    ctx.store.updateTask(taskId, { status: "running", error: null });
    const fresh = ctx.store.getTask(taskId) as Task;
    emit(
      ctx,
      project,
      fresh,
      "task_resumed",
      `Resuming task ${taskId}${resetSteps ? ` (${resetSteps} unfinished step(s) reset)` : ""}${
        resetIns ? `, ${resetIns} instruction(s) re-queued` : ""
      }${dismissed ? `, ${dismissed} resume command(s) ignored` : ""}.`,
      { resetSteps, resetIns, dismissed },
    );
    return executeTask(ctx, project, fresh, ai);
  });
}
