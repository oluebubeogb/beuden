import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import type {
  Activity,
  IgnoreRule,
  Instruction,
  NewStepInput,
  Project,
  ProjectMode,
  StepPatch,
  Task,
  TaskKind,
  TaskPatch,
  TaskStep,
} from "./types";

function nowIso(): string {
  return new Date().toISOString();
}

function mapProject(row: any): Project {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    mode: row.mode as ProjectMode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTask(row: any): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    goal: row.goal,
    kind: row.kind as TaskKind,
    status: row.status,
    currentStep: row.current_step,
    summary: row.summary ?? null,
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseFiles(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function mapStep(row: any): TaskStep {
  return {
    id: row.id,
    taskId: row.task_id,
    idx: row.idx,
    title: row.title,
    description: row.description,
    files: parseFiles(row.files),
    commitMessage: row.commit_message ?? null,
    status: row.status,
    commitHash: row.commit_hash ?? null,
    instructionId: row.instruction_id ?? null,
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapInstruction(row: any): Instruction {
  return {
    id: row.id,
    taskId: row.task_id,
    projectId: row.project_id,
    content: row.content,
    status: row.status,
    stepId: row.step_id ?? null,
    createdAt: row.created_at,
    processedAt: row.processed_at ?? null,
  };
}

function mapActivity(row: any): Activity {
  return {
    id: Number(row.id),
    projectId: row.project_id,
    taskId: row.task_id ?? null,
    type: row.type,
    message: row.message,
    data: row.data ?? null,
    createdAt: row.created_at,
  };
}

export class BeudenStore {
  readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL DEFAULT 'local',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        goal TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'build',
        status TEXT NOT NULL DEFAULT 'pending',
        current_step INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '[]',
        commit_message TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        commit_hash TEXT,
        instruction_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ignore_rules (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'protect',
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, path)
      );

      CREATE TABLE IF NOT EXISTS instructions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        step_id TEXT,
        created_at TEXT NOT NULL,
        processed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        task_id TEXT,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        data TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_steps_task ON task_steps(task_id, idx);
      CREATE INDEX IF NOT EXISTS idx_instructions_task ON instructions(task_id, status);
      CREATE INDEX IF NOT EXISTS idx_activity_project ON activity(project_id, id);
    `);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- projects

  createProject(input: { id: string; name: string; path: string; mode: ProjectMode }): Project {
    const now = nowIso();
    this.db
      .query("INSERT INTO projects (id, name, path, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(input.id, input.name, input.path, input.mode, now, now);
    return this.getProject(input.id) as Project;
  }

  getProject(id: string): Project | null {
    const row = this.db.query("SELECT * FROM projects WHERE id = ?").get(id) as any;
    return row ? mapProject(row) : null;
  }

  getProjectByPath(p: string): Project | null {
    const row = this.db.query("SELECT * FROM projects WHERE lower(path) = lower(?) LIMIT 1").get(p) as any;
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    const rows = this.db.query("SELECT * FROM projects ORDER BY created_at ASC, name ASC").all() as any[];
    return rows.map(mapProject);
  }

  /** Find the registered project whose folder contains cwd (or equals it). */
  findProjectForDir(dir: string): Project | null {
    const target = path.resolve(dir);
    const targetCmp = process.platform === "win32" ? target.toLowerCase() : target;
    const sep = path.sep;
    let best: { project: Project; len: number } | null = null;
    for (const project of this.listProjects()) {
      const p = path.resolve(project.path);
      const pCmp = process.platform === "win32" ? p.toLowerCase() : p;
      const inside = targetCmp === pCmp || targetCmp.startsWith(pCmp.endsWith(sep) ? pCmp : pCmp + sep);
      if (inside && (!best || p.length > best.len)) best = { project, len: p.length };
    }
    return best?.project ?? null;
  }

  touchProject(id: string): void {
    this.db.query("UPDATE projects SET updated_at = ? WHERE id = ?").run(nowIso(), id);
  }

  // ---------------------------------------------------------------- settings

  getSetting(key: string): string | null {
    const row = this.db.query("SELECT value FROM settings WHERE key = ?").get(key) as any;
    return row ? (row.value as string) : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  deleteSetting(key: string): void {
    this.db.query("DELETE FROM settings WHERE key = ?").run(key);
  }

  listSettings(): Record<string, string> {
    const rows = this.db.query("SELECT key, value FROM settings ORDER BY key ASC").all() as any[];
    const out: Record<string, string> = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  // ------------------------------------------------------------ ignore rules

  listIgnoreRules(projectId: string): IgnoreRule[] {
    const rows = this.db.query("SELECT * FROM ignore_rules WHERE project_id = ? ORDER BY path ASC").all(projectId) as any[];
    return rows.map((r) => ({ projectId: r.project_id, path: r.path, type: r.type, createdAt: r.created_at }));
  }

  addIgnoreRule(projectId: string, rulePath: string, type = "protect"): void {
    this.db
      .query("INSERT OR IGNORE INTO ignore_rules (project_id, path, type, created_at) VALUES (?, ?, ?, ?)")
      .run(projectId, rulePath, type, nowIso());
  }

  removeIgnoreRule(projectId: string, rulePath: string): boolean {
    const res = this.db.query("DELETE FROM ignore_rules WHERE project_id = ? AND path = ?").run(projectId, rulePath);
    return res.changes > 0;
  }

  // ------------------------------------------------------------------- tasks

  createTask(input: { id: string; projectId: string; goal: string; kind: TaskKind }): Task {
    const now = nowIso();
    this.db
      .query(
        "INSERT INTO tasks (id, project_id, goal, kind, status, current_step, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)",
      )
      .run(input.id, input.projectId, input.goal, input.kind, now, now);
    return this.getTask(input.id) as Task;
  }

  getTask(id: string): Task | null {
    const row = this.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as any;
    return row ? mapTask(row) : null;
  }

  listTasks(projectId: string, limit = 20): Task[] {
    const rows = this.db
      .query("SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(projectId, limit) as any[];
    return rows.map(mapTask);
  }

  getLatestTask(projectId: string): Task | null {
    const row = this.db
      .query("SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(projectId) as any;
    return row ? mapTask(row) : null;
  }

  /** Active = pending, running, paused or stopped (not completed). */
  getActiveTask(projectId: string): Task | null {
    const row = this.db
      .query(
        "SELECT * FROM tasks WHERE project_id = ? AND status IN ('pending', 'running', 'paused', 'stopped') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(projectId) as any;
    return row ? mapTask(row) : null;
  }

  updateTask(id: string, patch: TaskPatch): void {
    const sets: string[] = [];
    const params: any[] = [];
    const add = (col: string, value: any) => {
      sets.push(`${col} = ?`);
      params.push(value);
    };
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.currentStep !== undefined) add("current_step", patch.currentStep);
    if (patch.summary !== undefined) add("summary", patch.summary);
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.goal !== undefined) add("goal", patch.goal);
    add("updated_at", nowIso());
    params.push(id);
    this.db.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  }

  // ------------------------------------------------------------------- steps

  private insertStepRow(taskId: string, idx: number, step: NewStepInput): TaskStep {
    const id = `stp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO task_steps (id, task_id, idx, title, description, files, commit_message, status, instruction_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        taskId,
        idx,
        step.title,
        step.description,
        JSON.stringify(step.files ?? []),
        step.commitMessage ?? null,
        step.instructionId ?? null,
        now,
        now,
      );
    return this.getStep(id) as TaskStep;
  }

  /** Append steps at the end of the task plan. */
  addSteps(taskId: string, steps: NewStepInput[]): TaskStep[] {
    if (!steps.length) return [];
    const tx = this.db.transaction(() => {
      const row = this.db.query("SELECT COALESCE(MAX(idx), -1) AS m FROM task_steps WHERE task_id = ?").get(taskId) as any;
      let nextIdx = Number(row?.m ?? -1) + 1;
      return steps.map((step) => this.insertStepRow(taskId, nextIdx++, step));
    });
    return tx();
  }

  /** Insert steps at atIdx, shifting existing steps at or after atIdx to the right. */
  insertStepsAt(taskId: string, atIdx: number, steps: NewStepInput[]): TaskStep[] {
    if (!steps.length) return [];
    const tx = this.db.transaction(() => {
      this.db
        .query("UPDATE task_steps SET idx = idx + ? WHERE task_id = ? AND idx >= ?")
        .run(steps.length, taskId, atIdx);
      return steps.map((step, i) => this.insertStepRow(taskId, atIdx + i, step));
    });
    return tx();
  }

  listSteps(taskId: string): TaskStep[] {
    const rows = this.db.query("SELECT * FROM task_steps WHERE task_id = ? ORDER BY idx ASC").all(taskId) as any[];
    return rows.map(mapStep);
  }

  getStep(id: string): TaskStep | null {
    const row = this.db.query("SELECT * FROM task_steps WHERE id = ?").get(id) as any;
    return row ? mapStep(row) : null;
  }

  getNextPendingStep(taskId: string): TaskStep | null {
    const row = this.db
      .query("SELECT * FROM task_steps WHERE task_id = ? AND status = 'pending' ORDER BY idx ASC LIMIT 1")
      .get(taskId) as any;
    return row ? mapStep(row) : null;
  }

  updateStep(id: string, patch: StepPatch): void {
    const sets: string[] = [];
    const params: any[] = [];
    const add = (col: string, value: any) => {
      sets.push(`${col} = ?`);
      params.push(value);
    };
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.title !== undefined) add("title", patch.title);
    if (patch.description !== undefined) add("description", patch.description);
    if (patch.files !== undefined) add("files", JSON.stringify(patch.files));
    if (patch.commitMessage !== undefined) add("commit_message", patch.commitMessage);
    if (patch.commitHash !== undefined) add("commit_hash", patch.commitHash);
    if (patch.instructionId !== undefined) add("instruction_id", patch.instructionId);
    if (patch.error !== undefined) add("error", patch.error);
    add("updated_at", nowIso());
    params.push(id);
    this.db.query(`UPDATE task_steps SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  }

  /** Resume helper: steps left running/failed become pending again (error kept for context). */
  resetStepsForResume(taskId: string): number {
    const res = this.db
      .query("UPDATE task_steps SET status = 'pending', updated_at = ? WHERE task_id = ? AND status IN ('running', 'failed')")
      .run(nowIso(), taskId);
    return res.changes;
  }

  // ------------------------------------------------------------ instructions

  addInstruction(input: { taskId: string; projectId: string; content: string }): Instruction {
    const id = `ins_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.db
      .query("INSERT INTO instructions (id, task_id, project_id, content, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run(id, input.taskId, input.projectId, input.content, nowIso());
    return this.getInstruction(id) as Instruction;
  }

  getInstruction(id: string): Instruction | null {
    const row = this.db.query("SELECT * FROM instructions WHERE id = ?").get(id) as any;
    return row ? mapInstruction(row) : null;
  }

  listInstructions(taskId: string): Instruction[] {
    const rows = this.db
      .query("SELECT * FROM instructions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(taskId) as any[];
    return rows.map(mapInstruction);
  }

  listPendingInstructions(taskId: string): Instruction[] {
    const rows = this.db
      .query("SELECT * FROM instructions WHERE task_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC")
      .all(taskId) as any[];
    return rows.map(mapInstruction);
  }

  hasPendingInstructions(taskId: string): boolean {
    const row = this.db
      .query("SELECT COUNT(*) AS c FROM instructions WHERE task_id = ? AND status = 'pending'")
      .get(taskId) as any;
    return Number(row?.c ?? 0) > 0;
  }

  /** Atomically claim pending instructions for processing. */
  takePendingInstructions(taskId: string): Instruction[] {
    const tx = this.db.transaction(() => {
      const pending = this.listPendingInstructions(taskId);
      if (!pending.length) return [];
      const stmt = this.db.query("UPDATE instructions SET status = 'processing' WHERE id = ?");
      for (const ins of pending) stmt.run(ins.id);
      return pending.map((ins) => ({ ...ins, status: "processing" as const }));
    });
    return tx();
  }

  bindInstructionToStep(instructionId: string, stepId: string): void {
    this.db
      .query("UPDATE instructions SET step_id = ?, status = 'processing' WHERE id = ?")
      .run(stepId, instructionId);
  }

  markInstructionApplied(id: string): void {
    this.db.query("UPDATE instructions SET status = 'applied', processed_at = ? WHERE id = ?").run(nowIso(), id);
  }

  /** Crash recovery: claimed instructions that never got a step go back to pending. */
  resetOrphanInstructions(taskId: string): number {
    const res = this.db
      .query("UPDATE instructions SET status = 'pending' WHERE task_id = ? AND status = 'processing' AND step_id IS NULL")
      .run(taskId);
    return res.changes;
  }

  // --------------------------------------------------------------- activity

  logActivity(projectId: string, taskId: string | null, type: string, message: string, data?: unknown): number {
    const payload = data === undefined ? null : JSON.stringify(data);
    const res = this.db
      .query("INSERT INTO activity (project_id, task_id, type, message, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(projectId, taskId, type, message, payload, nowIso());
    return Number(res.lastInsertRowid);
  }

  listActivity(projectId: string, opts: { limit?: number; afterId?: number } = {}): Activity[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
    if (opts.afterId && opts.afterId > 0) {
      const rows = this.db
        .query("SELECT * FROM activity WHERE project_id = ? AND id > ? ORDER BY id ASC LIMIT ?")
        .all(projectId, opts.afterId, limit) as any[];
      return rows.map(mapActivity);
    }
    const rows = this.db
      .query("SELECT * FROM (SELECT * FROM activity WHERE project_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC")
      .all(projectId, limit) as any[];
    return rows.map(mapActivity);
  }
}
