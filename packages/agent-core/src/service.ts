import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  DEFAULT_FAST_MODEL,
  DEFAULT_MODEL,
  DEFAULT_QUALITY_MODEL,
  MissingTokenError,
  ReplicateClient,
  type AiClient,
  type AiRole,
} from "@beuden/ai-client";
import { analyze, type Analysis } from "@beuden/analyzer";
import { createZip, extractZip, listFiles } from "@beuden/file-system";
import { GitManager } from "@beuden/git-manager";
import {
  TEMPLATES,
  detectTemplates,
  ensureGitignore,
  isForbiddenPath,
  isProtectedPath,
  listHardRules,
  HARD_PATTERNS,
  normalizeRulePath,
  normalizeRelPath,
  removeGitignoreLines,
  type IgnoreOptions,
} from "@beuden/ignore-manager";
import { BeudenStore } from "./store";
import { ensureRuntimeDirs, getPaths, type BeudenPaths } from "./paths";
import { isLockStale, readLock, type LockInfo } from "./locks";
import type { Instruction, Project, Task } from "./types";

export class ProjectNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectNotFoundError";
  }
}

export class NoActiveTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoActiveTaskError";
  }
}

export interface AgentEvent {
  type: string;
  message: string;
  projectId?: string;
  taskId?: string | null;
  data?: unknown;
  time: string;
}

export interface CoreContext {
  paths: BeudenPaths;
  store: BeudenStore;
  ai?: AiClient;
  onEvent?: (event: AgentEvent) => void;
  pollMs?: number;
  confirmCommit?: (message: string) => Promise<boolean> | boolean;
  lockStaleMs?: number;
}

export interface CreateContextOptions {
  home?: string;
  store?: BeudenStore;
  ai?: AiClient;
  onEvent?: (event: AgentEvent) => void;
  pollMs?: number;
  confirmCommit?: (message: string) => Promise<boolean> | boolean;
  lockStaleMs?: number;
}

export function createContext(opts: CreateContextOptions = {}): CoreContext {
  const paths = getPaths(opts.home);
  ensureRuntimeDirs(paths);
  const store = opts.store ?? new BeudenStore(paths.dbPath);
  return {
    paths,
    store,
    ai: opts.ai,
    onEvent: opts.onEvent,
    pollMs: opts.pollMs,
    confirmCommit: opts.confirmCommit,
    lockStaleMs: opts.lockStaleMs,
  };
}

export const DEFAULT_SETTINGS: Record<string, string> = {
  auto_commit: "on",
  mode: "default",
  model_default: DEFAULT_MODEL,
  model_quality: DEFAULT_QUALITY_MODEL,
  model_fast: DEFAULT_FAST_MODEL,
  max_fix_attempts: "3",
  check_timeout_ms: "120000",
  instruction_poll_ms: "200",
  final_checks: "on",
};

export function getSettingWithDefault(ctx: CoreContext, key: string): string {
  const value = ctx.store.getSetting(key);
  if (value !== null && value !== "") return value;
  return DEFAULT_SETTINGS[key] ?? "";
}

export function settingNumber(ctx: CoreContext, key: string, fallback: number): number {
  const raw = getSettingWithDefault(ctx, key);
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

export function isSecretSettingKey(key: string): boolean {
  return /token|secret|api_key|apikey|password/i.test(key);
}

export function listSettingsMasked(store: BeudenStore): Record<string, string> {
  const all = store.listSettings();
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(all)) {
    out[key] = isSecretSettingKey(key) ? (value ? "********" : "") : value;
  }
  return out;
}

export function resolveModels(store: BeudenStore): Record<AiRole, string> {
  const mode = store.getSetting("mode") || "default";
  const modeModel =
    mode === "quality"
      ? store.getSetting("model_quality") || DEFAULT_QUALITY_MODEL
      : mode === "fast"
        ? store.getSetting("model_fast") || DEFAULT_FAST_MODEL
        : store.getSetting("model_default") || DEFAULT_MODEL;
  return {
    plan: store.getSetting("model_plan") || modeModel,
    implement: store.getSetting("model_implement") || modeModel,
    fix: store.getSetting("model_fix") || modeModel,
    review: store.getSetting("model_review") || modeModel,
  };
}

/** Resolve the AI client (injected test client, or Replicate with token from env/settings). */
export function resolveAi(ctx: CoreContext): AiClient {
  if (ctx.ai) return ctx.ai;
  const token =
    (process.env.REPLICATE_API_TOKEN || "").trim() || (ctx.store.getSetting("replicate_token") || "").trim();
  if (!token) {
    throw new MissingTokenError(
      "Replicate API token is missing. Set REPLICATE_API_TOKEN or run `bdn settings set replicate_token <token>`.\nGet a token at https://replicate.com/account/api-tokens",
    );
  }
  return new ReplicateClient({ token, models: resolveModels(ctx.store) });
}

export function emit(
  ctx: CoreContext,
  project: Project,
  task: Task | null,
  type: string,
  message: string,
  data?: unknown,
): AgentEvent {
  const event: AgentEvent = {
    type,
    message,
    projectId: project.id,
    taskId: task?.id ?? null,
    data,
    time: new Date().toISOString(),
  };
  try {
    ctx.store.logActivity(project.id, task?.id ?? null, type, message, data);
  } catch {
    /* activity logging must never crash the agent */
  }
  try {
    ctx.onEvent?.(event);
  } catch {
    /* UI callbacks must never crash the agent */
  }
  return event;
}

// ---------------------------------------------------------------- projects

export function canonicalPath(p: string): string {
  return path.resolve(p);
}

export function slugify(input: string, maxLen = 32): string {
  const base = String(input ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cut = base.slice(0, maxLen).replace(/-+$/g, "");
  return cut || "project";
}

function shortHash(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 6);
}

function randomSuffix(bytes = 2): string {
  return randomBytes(bytes).toString("hex");
}

function uniqueWorkspaceId(ctx: CoreContext, base: string): string {
  const slug = slugify(base, 28);
  for (let i = 0; i < 20; i++) {
    const id = `${slug}-${randomSuffix(2)}`;
    if (!ctx.store.getProject(id) && !fs.existsSync(path.join(ctx.paths.workspaceDir, id))) return id;
  }
  return `${slug}-${randomSuffix(6)}`;
}

export function findProjectByRef(ctx: CoreContext, ref: string): Project {
  const clean = String(ref ?? "").trim();
  if (!clean) throw new ProjectNotFoundError("Project id cannot be empty.");
  const projects = ctx.store.listProjects();
  const byId = projects.find((p) => p.id === clean);
  if (byId) return byId;
  const lower = clean.toLowerCase();
  const byName = projects.filter((p) => p.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  const byFolder = projects.filter((p) => path.basename(p.path).toLowerCase() === lower);
  if (byFolder.length === 1) return byFolder[0];
  const byPrefix = projects.filter((p) => p.id.toLowerCase().startsWith(lower));
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new ProjectNotFoundError(
      `Project "${clean}" is ambiguous. Matches: ${byPrefix.map((p) => p.id).join(", ")}`,
    );
  }
  throw new ProjectNotFoundError(
    `Project not found: "${clean}". Run \`bdn ls\` to list projects or \`bdn open <path>\` to add one.`,
  );
}

/** Resolve the current project: explicit ref > cwd inside a project > switched project. */
export function resolveProject(ctx: CoreContext, opts: { project?: string; cwd?: string } = {}): Project | null {
  if (opts.project) return findProjectByRef(ctx, opts.project);
  const cwd = canonicalPath(opts.cwd ?? process.cwd());
  const byCwd = ctx.store.findProjectForDir(cwd);
  if (byCwd) return byCwd;
  const currentId = ctx.store.getSetting("current_project");
  if (currentId) {
    const current = ctx.store.getProject(currentId);
    if (current) return current;
  }
  return null;
}

export function requireProject(ctx: CoreContext, opts: { project?: string; cwd?: string } = {}): Project {
  const project = resolveProject(ctx, opts);
  if (!project) {
    throw new ProjectNotFoundError(
      "No project selected. Run `bdn open <path>` or `bdn new <name>`, or pass --project <id>.",
    );
  }
  return project;
}

export function switchProject(ctx: CoreContext, ref: string): Project {
  const project = findProjectByRef(ctx, ref);
  ctx.store.setSetting("current_project", project.id);
  ctx.store.touchProject(project.id);
  return project;
}

export interface OpenResult {
  project: Project;
  created: boolean;
  kind: "directory" | "zip";
  extracted?: { files: string[]; skipped: string[] };
}

/** Open an existing folder (local mode) or a zip archive (extracted to workspace/<id>). */
export async function openProject(ctx: CoreContext, target: string): Promise<OpenResult> {
  const abs = canonicalPath(target);
  if (!fs.existsSync(abs)) {
    throw new Error(`Path does not exist: ${abs}\nUse \`bdn new <name>\` to create a project, or \`bdn open <existing folder or zip>\`.`);
  }
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    let project = ctx.store.getProjectByPath(abs);
    const created = !project;
    if (!project) {
      const id = `${slugify(path.basename(abs), 28)}-${shortHash(abs.toLowerCase())}`;
      project = ctx.store.createProject({ id, name: path.basename(abs) || id, path: abs, mode: "local" });
      ctx.store.logActivity(project.id, null, "project_opened", `Opened local folder ${abs}`, { path: abs });
    }
    ctx.store.setSetting("current_project", project.id);
    ctx.store.touchProject(project.id);
    return { project, created, kind: "directory" };
  }
  if (stat.isFile() && path.extname(abs).toLowerCase() === ".zip") {
    const baseName = path.basename(abs, path.extname(abs)) || "project";
    const id = uniqueWorkspaceId(ctx, baseName);
    const dest = path.join(ctx.paths.workspaceDir, id);
    const extracted = await extractZip(abs, dest);
    const project = ctx.store.createProject({ id, name: baseName, path: dest, mode: "workspace" });
    ctx.store.setSetting("current_project", project.id);
    ctx.store.logActivity(
      project.id,
      null,
      "project_opened",
      `Opened zip ${path.basename(abs)} into workspace/${id} (${extracted.files.length} files)`,
      { extracted: extracted.files.length, skipped: extracted.skipped.length, source: abs },
    );
    return { project, created: true, kind: "zip", extracted };
  }
  throw new Error(`Cannot open path: ${abs}. Provide a folder or a .zip archive.`);
}

/** Create a new dedicated workspace project folder (workspace/<project-id>). */
export function newProject(ctx: CoreContext, name: string): Project {
  const cleanName = String(name ?? "").trim();
  if (!cleanName) throw new Error("Project name cannot be empty.");
  const id = uniqueWorkspaceId(ctx, cleanName);
  const dir = path.join(ctx.paths.workspaceDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const project = ctx.store.createProject({ id, name: cleanName, path: dir, mode: "workspace" });
  ctx.store.setSetting("current_project", project.id);
  ctx.store.logActivity(project.id, null, "project_created", `Created workspace project "${cleanName}" at workspace/${id}`, {
    path: dir,
  });
  return project;
}

export interface ProjectInfo {
  project: Project;
  activeTask: Task | null;
  lock: LockInfo | null;
  isCurrent: boolean;
}

export function listProjectsInfo(ctx: CoreContext): ProjectInfo[] {
  const currentId = ctx.store.getSetting("current_project");
  return ctx.store.listProjects().map((project) => ({
    project,
    activeTask: ctx.store.getActiveTask(project.id),
    lock: readLock(ctx.paths.locksDir, project.id),
    isCurrent: project.id === currentId,
  }));
}

// ------------------------------------------------------------------ ignore

export function templateSettingKey(projectId: string): string {
  return `templates:${projectId}`;
}

export function getProjectTemplates(ctx: CoreContext, project: Project): string[] {
  const raw = ctx.store.getSetting(templateSettingKey(project.id));
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((id) => typeof id === "string" && TEMPLATES[id]);
        if (valid.length) return [...new Set(valid)];
      }
    } catch {
      /* fall back to detection */
    }
  }
  return detectTemplates(project.path);
}

export function ensureProjectGitignore(
  ctx: CoreContext,
  project: Project,
): ReturnType<typeof ensureGitignore> {
  const templates = getProjectTemplates(ctx, project);
  const extraPatterns = ctx.store.listIgnoreRules(project.id).map((r) => r.path);
  return ensureGitignore(project.path, { templates, extraPatterns });
}

export function setProjectTemplates(ctx: CoreContext, project: Project, templates: string[]): string[] {
  const valid = [...new Set(templates.map((t) => String(t).trim()).filter((t) => TEMPLATES[t]))];
  if (!valid.length) {
    throw new Error(`No valid templates given. Available: ${Object.keys(TEMPLATES).join(", ")}`);
  }
  ctx.store.setSetting(templateSettingKey(project.id), JSON.stringify(valid));
  const res = ensureProjectGitignore(ctx, project);
  emit(ctx, project, null, "ignore_templates_updated", `Ignore templates set to: ${valid.join(", ")}`, { templates: valid });
  return res.templates;
}

/** Effective ignore options: .gitignore + templates + protected paths. */
export function getIgnoreOptions(ctx: CoreContext, project: Project): IgnoreOptions {
  let existing = "";
  try {
    existing = fs.readFileSync(path.join(project.path, ".gitignore"), "utf8");
  } catch {
    existing = "";
  }
  const templates = getProjectTemplates(ctx, project);
  const templateLines = templates.flatMap((id) => TEMPLATES[id]?.lines ?? []);
  const protectedRules = ctx.store.listIgnoreRules(project.id).map((r) => r.path);
  const parts = [existing, existing ? "# Beuden template safety rules" : "", ...templateLines, ...protectedRules];
  return { protectedRules, gitignoreContent: parts.filter(Boolean).join("\n") };
}

export function addIgnoreRule(ctx: CoreContext, project: Project, rulePath: string): string {
  const normalized = normalizeRulePath(rulePath);
  ctx.store.addIgnoreRule(project.id, normalized, "protect");
  ensureProjectGitignore(ctx, project);
  emit(ctx, project, null, "ignore_rule_added", `Protected path added: ${normalized}`, { path: normalized });
  return normalized;
}

export function removeIgnoreRule(ctx: CoreContext, project: Project, rulePath: string): boolean {
  const normalized = normalizeRelPath(rulePath);
  const removed = ctx.store.removeIgnoreRule(project.id, normalized);
  if (removed) {
    removeGitignoreLines(project.path, [normalized]);
    emit(ctx, project, null, "ignore_rule_removed", `Protected path removed: ${normalized}`, { path: normalized });
  }
  return removed;
}

export interface IgnoreInfo {
  hardRules: string[];
  hardPatterns: string[];
  templates: string[];
  allTemplates: { id: string; title: string; description: string; lines: string[] }[];
  protectedRules: { path: string; type: string; createdAt: string }[];
  gitignore: string;
}

export function getIgnoreInfo(ctx: CoreContext, project: Project): IgnoreInfo {
  return {
    hardRules: listHardRules(),
    hardPatterns: HARD_PATTERNS,
    templates: getProjectTemplates(ctx, project),
    allTemplates: Object.values(TEMPLATES).map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      lines: t.lines,
    })),
    protectedRules: ctx.store.listIgnoreRules(project.id),
    gitignore: (() => {
      try {
        return fs.readFileSync(path.join(project.path, ".gitignore"), "utf8");
      } catch {
        return "";
      }
    })(),
  };
}

// -------------------------------------------------------------------- git

export function isSafeCommitPath(relInput: string, ignoreOptions: IgnoreOptions): boolean {
  const rel = normalizeRelPath(relInput);
  if (!rel) return false;
  if (isForbiddenPath(rel)) return false;
  if (isProtectedPath(rel, ignoreOptions.protectedRules ?? [])) return false;
  return true;
}

/** Filter candidate files: hard rules + protected paths + git check-ignore. */
export async function filterSafeCommitFiles(
  git: GitManager,
  candidates: string[],
  ignoreOptions: IgnoreOptions,
): Promise<string[]> {
  const safe = [...new Set(candidates.map(normalizeRelPath).filter(Boolean))].filter((rel) =>
    isSafeCommitPath(rel, ignoreOptions),
  );
  if (!safe.length) return [];
  const ignored = await git.checkIgnored(safe);
  return safe.filter((rel) => !ignored.has(rel));
}

/** Remove any staged forbidden/ignored/protected files from the git index (never commit secrets). */
export async function sanitizeGitIndex(
  git: GitManager,
  ignoreOptions: IgnoreOptions,
): Promise<string[]> {
  const status = await git.status();
  if (!status.isRepo) return [];
  const staged = [...new Set(status.staged.map(normalizeRelPath).filter(Boolean))];
  if (!staged.length) return [];
  const forbidden = staged.filter((rel) => !isSafeCommitPath(rel, ignoreOptions));
  const safeStaged = staged.filter((rel) => isSafeCommitPath(rel, ignoreOptions));
  const ignoredSet = await git.checkIgnored(safeStaged);
  const unsafe = [...new Set([...forbidden, ...safeStaged.filter((rel) => ignoredSet.has(rel))])];
  if (unsafe.length) await git.unstageFiles(unsafe);
  return unsafe;
}

export function getGit(project: Project): GitManager {
  return new GitManager(project.path);
}

export async function getGitStatus(ctx: CoreContext, project: Project) {
  return getGit(project).status();
}

export async function getGitLog(ctx: CoreContext, project: Project, limit = 20) {
  return getGit(project).log(limit);
}

/** Manual commit (`bdn git commit -m`): stages all safe changes and never commits secrets. */
export async function commitProjectChanges(
  ctx: CoreContext,
  project: Project,
  message: string,
): Promise<{ committed: boolean; hash: string | null; files: string[]; unstagedUnsafe: string[]; message: string }> {
  const msg = String(message ?? "").trim();
  if (!msg) throw new Error("Commit message cannot be empty.");
  const git = getGit(project);
  if (!(await git.isRepo())) {
    throw new Error("Not a git repository yet. Beuden initializes git on the first auto-commit.");
  }
  const ignoreOptions = getIgnoreOptions(ctx, project);
  const unstagedUnsafe = await sanitizeGitIndex(git, ignoreOptions);
  const status = await git.status();
  const candidates = [...new Set([...status.staged, ...status.modified, ...status.untracked])];
  const safe = await filterSafeCommitFiles(git, candidates, ignoreOptions);
  if (!safe.length) {
    return { committed: false, hash: null, files: [], unstagedUnsafe, message: msg };
  }
  const res = await git.commit(msg, safe);
  if (res.committed) {
    emit(ctx, project, null, "commit", `Committed ${res.hash?.slice(0, 7)}: ${msg}`, {
      hash: res.hash,
      message: msg,
      files: safe,
    });
  }
  return { committed: res.committed, hash: res.hash, files: safe, unstagedUnsafe, message: msg };
}

// -------------------------------------------------------------------- zip

export async function zipProject(
  ctx: CoreContext,
  project: Project,
  outPath?: string,
): Promise<{ zipPath: string; fileCount: number; bytes: number }> {
  ensureProjectGitignore(ctx, project);
  const ignoreOptions = getIgnoreOptions(ctx, project);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = outPath
    ? canonicalPath(outPath)
    : path.join(ctx.paths.zipsDir, `${project.id}-${stamp}.zip`);
  const res = await createZip(project.path, target, ignoreOptions);
  emit(ctx, project, null, "zip_created", `Created clean zip: ${res.zipPath} (${res.fileCount} files, ${(res.bytes / 1024).toFixed(1)} KB)`, {
    zipPath: res.zipPath,
    fileCount: res.fileCount,
    bytes: res.bytes,
  });
  return res;
}

export async function analyzeProject(ctx: CoreContext, project: Project): Promise<Analysis> {
  return analyze(project.path);
}

export function previewTree(ctx: CoreContext, project: Project, max = 150): string[] {
  return listFiles(project.path, getIgnoreOptions(ctx, project), { maxFiles: max });
}

// ------------------------------------------------------------ instructions

/** True when a live message is a status question (for example "any issue?" or "what is left?"). */
export function isStatusQuestion(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (/\?\s*$/.test(t)) return true;
  return /^(any|is|are|was|were|do|does|did|can|could|would|should|have|has|what|how|why|when|where|who|which|status|progress|tell me|show me)\b/i.test(t);
}

/** Answer a status question about the task from local state. Never adds a plan step. */
export function answerTaskQuestion(ctx: CoreContext, project: Project, task: Task, question: string): string {
  const steps = ctx.store.listSteps(task.id);
  const total = steps.length;
  const done = steps.filter((s) => s.status === "completed").length;
  const running = steps.find((s) => s.status === "running");
  const failed = [...steps].reverse().find((s) => s.status === "failed");
  const firstLine = (s: string) => (String(s ?? "").split(/\r?\n/).find((l) => l.trim()) ?? "").slice(0, 200);
  let state: string;
  if (task.status === "completed") state = `Task is complete (${done}/${total} steps).`;
  else if (task.status === "stopped") state = `Task is stopped after ${done}/${total} steps. Run \`bdn continue\` to resume it.`;
  else if (task.status === "paused") state = `Task is paused after ${done}/${total} steps. Reason: ${firstLine(task.error ?? "") || "unknown"}.`;
  else if (running) state = `Task is running: ${done}/${total} steps done; current step is "${running.title}".`;
  else state = `Task is ${task.status} (${done}/${total} steps done).`;
  const issue = failed && failed.error ? ` Last failure: step "${failed.title}": ${firstLine(failed.error)}` : " No failed step.";
  const message = `Answer to "${question.trim().replace(/\s+/g, " ").slice(0, 140)}": ${state}${issue}`;
  emit(ctx, project, task, "answer", message, { question });
  return message;
}

/** Mark a task stop flag so a running agent loop stops after the current call. */
export function stopFlagKey(taskId: string): string {
  return `stop:${taskId}`;
}

export function isStopRequested(ctx: CoreContext, taskId: string): boolean {
  return ctx.store.getSetting(stopFlagKey(taskId)) === "1";
}

/** Stop the active task. A running task stops at the next poll; a paused task stops at once. */
export function stopProject(ctx: CoreContext, project: Project, taskRef?: string): Task {
  let task: Task | null;
  if (taskRef) {
    task = ctx.store.getTask(taskRef);
    if (!task || task.projectId !== project.id) {
      throw new Error(`Task not found for project "${project.name}": ${taskRef}`);
    }
  } else {
    task = ctx.store.getActiveTask(project.id);
  }
  if (!task) {
    throw new NoActiveTaskError(
      `No active task for project "${project.name}" to stop. Start one with \`bdn build "...\` or \`bdn fix "...\`.`,
    );
  }
  if (task.status === "completed") {
    throw new Error(`Task ${task.id} is already completed.`);
  }
  if (task.status === "stopped") return task;
  const lock = readLock(ctx.paths.locksDir, project.id);
  const lockLive = Boolean(lock && lock.taskId === task.id && !isLockStale(lock, ctx.lockStaleMs ?? 90_000));
  const runningNow = task.status === "running" || task.status === "pending" || lockLive;
  if (runningNow) {
    ctx.store.setSetting(stopFlagKey(task.id), "1");
    emit(ctx, project, task, "stop_requested", `Stop requested for task ${task.id}. The agent will stop after the current call.`, {
      taskId: task.id,
    });
    return ctx.store.getTask(task.id) as Task;
  }
  for (const step of ctx.store.listSteps(task.id)) {
    if (step.status === "running") ctx.store.updateStep(step.id, { status: "pending", error: null });
  }
  ctx.store.updateTask(task.id, { status: "stopped", error: "Stopped by user." });
  const updated = ctx.store.getTask(task.id) as Task;
  emit(ctx, project, updated, "task_stopped", `Task stopped: ${task.id}. Run \`bdn continue\` to resume it.`, { taskId: task.id });
  return updated;
}

export interface TellResult {
  task: Task;
  instruction: Instruction;
}

/** Queue a live instruction for the project's active task (safe to call from another process). */
export function tellProject(ctx: CoreContext, project: Project, content: string): TellResult {
  const clean = String(content ?? "").trim();
  if (!clean) throw new Error("Instruction cannot be empty.");
  const task = ctx.store.getActiveTask(project.id);
  if (!task) {
    throw new NoActiveTaskError(
      `No active task for project "${project.name}". Start one with \`bdn build "..."\`, \`bdn fix "..."\` or \`bdn continue\`.`,
    );
  }
  const instruction = ctx.store.addInstruction({ taskId: task.id, projectId: project.id, content: clean });
  emit(ctx, project, task, "instruction_queued", `Instruction queued for task ${task.id}: "${clean.replace(/\s+/g, " ").slice(0, 140)}"`, {
    instructionId: instruction.id,
  });
  return { task, instruction };
}

