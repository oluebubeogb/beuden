import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface LockInfo {
  projectId: string;
  taskId: string;
  pid: number;
  host: string;
  startedAt: string;
  heartbeatAt: string;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function lockFile(locksDir: string, projectId: string): string {
  return path.join(locksDir, `${projectId}.lock`);
}

export function readLock(locksDir: string, projectId: string): LockInfo | null {
  try {
    const raw = fs.readFileSync(lockFile(locksDir, projectId), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.pid === "number") return parsed as LockInfo;
    return null;
  } catch {
    return null;
  }
}

export function isLockStale(owner: LockInfo, staleMs = 90_000): boolean {
  if (owner.host === os.hostname()) return !isProcessAlive(owner.pid);
  const t = Date.parse(owner.heartbeatAt || owner.startedAt);
  return !Number.isFinite(t) || Date.now() - t > staleMs;
}

/**
 * Per-project lock file so several projects can run agents at the same time,
 * while one project never has two agents working on it at once.
 * Locks from dead processes are detected and replaced (crash recovery).
 */
export class ProjectLock {
  private readonly file: string;

  constructor(
    private readonly locksDir: string,
    private readonly projectId: string,
    private readonly taskId: string,
    private readonly staleMs = 90_000,
  ) {
    this.file = lockFile(locksDir, projectId);
  }

  acquire(): { ok: true } | { ok: false; owner: LockInfo | null } {
    fs.mkdirSync(this.locksDir, { recursive: true });
    const now = new Date().toISOString();
    const info: LockInfo = {
      projectId: this.projectId,
      taskId: this.taskId,
      pid: process.pid,
      host: os.hostname(),
      startedAt: now,
      heartbeatAt: now,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.file, JSON.stringify(info, null, 2), { flag: "wx" });
        return { ok: true };
      } catch (err: any) {
        if (err?.code !== "EEXIST") throw err;
        const owner = readLock(this.locksDir, this.projectId);
        if (!owner || isLockStale(owner, this.staleMs)) {
          try {
            fs.unlinkSync(this.file);
          } catch {
            /* another process removed it */
          }
          continue;
        }
        return { ok: false, owner };
      }
    }
    return { ok: false, owner: readLock(this.locksDir, this.projectId) };
  }

  heartbeat(): void {
    try {
      const current = readLock(this.locksDir, this.projectId);
      if (!current) return;
      if (current.taskId !== this.taskId || current.pid !== process.pid) return;
      fs.writeFileSync(this.file, JSON.stringify({ ...current, heartbeatAt: new Date().toISOString() }, null, 2));
    } catch {
      /* ignore heartbeat errors */
    }
  }

  release(): void {
    try {
      const current = readLock(this.locksDir, this.projectId);
      if (!current || (current.taskId === this.taskId && current.pid === process.pid)) {
        fs.unlinkSync(this.file);
      }
    } catch {
      /* already gone */
    }
  }
}
