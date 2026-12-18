import { spawn } from "node:child_process";

export class GitError extends Error {
  constructor(
    message: string,
    public readonly args: string[] = [],
  ) {
    super(message);
    this.name = "GitError";
  }
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runGit(cwd: string, args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }, opts.timeoutMs)
      : null;
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new GitError(`Could not run git: ${err.message}`, args));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export interface GitFileStatus {
  path: string;
  index: string;
  worktree: string;
  status: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch: string;
  clean: boolean;
  ahead: number;
  behind: number;
  staged: string[];
  modified: string[];
  untracked: string[];
  files: GitFileStatus[];
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

function parseBranchHeader(header: string): { branch: string; ahead: number; behind: number } {
  // ## main...origin/main [ahead 1, behind 2]   or  ## No commits yet on main  or  ## HEAD (no branch)
  let branch = "";
  let ahead = 0;
  let behind = 0;
  const raw = header.replace(/^##\s*/, "").trim();
  const bracket = raw.match(/\[(.+)\]\s*$/);
  const mainPart = bracket ? raw.slice(0, bracket.index).trim() : raw;
  const dots = mainPart.match(/^(.+?)(?:\.\.\.(.+))?$/);
  if (/^No commits yet on /.test(mainPart)) {
    branch = mainPart.replace(/^No commits yet on /, "").trim();
  } else if (/^Initial commit on /.test(mainPart)) {
    branch = mainPart.replace(/^Initial commit on /, "").trim();
  } else if (mainPart.startsWith("HEAD")) {
    branch = "HEAD";
  } else if (dots) {
    branch = dots[1];
  }
  if (bracket) {
    const a = bracket[1].match(/ahead (\d+)/);
    const b = bracket[1].match(/behind (\d+)/);
    if (a) ahead = Number(a[1]);
    if (b) behind = Number(b[1]);
  }
  return { branch, ahead, behind };
}

export function isDefaultTestScript(script: string | undefined): boolean {
  if (!script) return false;
  return /no test specified/i.test(script);
}

export class GitManager {
  constructor(public readonly cwd: string) {}

  private raw(args: string[], opts: { input?: string; timeoutMs?: number } = {}) {
    return runGit(this.cwd, args, opts);
  }

  async isRepo(): Promise<boolean> {
    const res = await this.raw(["rev-parse", "--is-inside-work-tree"]);
    return res.code === 0 && res.stdout.trim() === "true";
  }

  async init(): Promise<void> {
    const res = await this.raw(["init"]);
    if (res.code !== 0) throw new GitError(res.stderr.trim() || "git init failed", ["init"]);
    await this.ensureIdentity();
  }

  /** True when git can resolve an author identity (local or global config). */
  async hasIdentity(): Promise<boolean> {
    const res = await this.raw(["var", "GIT_AUTHOR_IDENT"]);
    return res.code === 0 && res.stdout.trim().length > 0;
  }

  /** Set a local fallback identity only when none exists at all. */
  async ensureIdentity(): Promise<void> {
    if (await this.hasIdentity()) return;
    await Promise.all([
      this.raw(["config", "user.name", "Beuden Agent"]),
      this.raw(["config", "user.email", "agent@beuden.local"]),
    ]);
  }

  async status(): Promise<GitStatus> {
    const empty: GitStatus = {
      isRepo: false,
      branch: "",
      clean: true,
      ahead: 0,
      behind: 0,
      staged: [],
      modified: [],
      untracked: [],
      files: [],
    };
    if (!(await this.isRepo())) return empty;
    const res = await this.raw(["status", "--porcelain=v1", "-b"]);
    if (res.code !== 0) return empty;
    const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
    const status: GitStatus = { ...empty, isRepo: true };
    for (const line of lines) {
      if (line.startsWith("## ")) {
        const header = parseBranchHeader(line);
        status.branch = header.branch;
        status.ahead = header.ahead;
        status.behind = header.behind;
        continue;
      }
      const index = line[0] ?? " ";
      const worktree = line[1] ?? " ";
      let filePath = line.slice(3).trim();
      if (filePath.includes(" -> ")) filePath = filePath.split(" -> ").pop() as string;
      filePath = filePath.replace(/^"|"$/g, "");
      const isStaged = index !== " " && index !== "?";
      const isUntracked = index === "?" && worktree === "?";
      const isModified = worktree !== " " && worktree !== "?";
      status.files.push({ path: filePath, index, worktree, status: `${index}${worktree}` });
      if (isUntracked) status.untracked.push(filePath);
      else {
        if (isStaged) status.staged.push(filePath);
        if (isModified) status.modified.push(filePath);
      }
    }
    status.clean = status.files.length === 0;
    return status;
  }

  async currentBranch(): Promise<string> {
    const res = await this.raw(["rev-parse", "--abbrev-ref", "HEAD"]);
    return res.code === 0 ? res.stdout.trim() : "";
  }

  async head(): Promise<string | null> {
    const res = await this.raw(["rev-parse", "HEAD"]);
    return res.code === 0 ? res.stdout.trim() : null;
  }

  async log(limit = 20): Promise<GitCommit[]> {
    if (!(await this.isRepo())) return [];
    const res = await this.raw([
      "log",
      `-n`,
      String(Math.max(1, limit)),
      "--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%cI",
    ]);
    if (res.code !== 0) return [];
    const commits: GitCommit[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, shortHash, subject, author, date] = line.split("\x1f");
      if (!hash) continue;
      commits.push({ hash, shortHash: shortHash ?? hash.slice(0, 7), subject: subject ?? "", author: author ?? "", date: date ?? "" });
    }
    return commits;
  }

  /** Return the subset of paths ignored by git (respects .gitignore, no force-add). */
  async checkIgnored(paths: string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    if (!(await this.isRepo())) return new Set();
    const res = await this.raw(["check-ignore", "--no-index", "--stdin", "-z"], {
      input: paths.join("\0") + "\0",
    });
    const ignored = new Set<string>();
    if (res.stdout) {
      for (const p of res.stdout.split("\0")) {
        if (p) ignored.add(p.replace(/\\/g, "/"));
      }
    }
    return ignored;
  }

  async stageFiles(paths: string[]): Promise<void> {
    const clean = [...new Set(paths.map((p) => p.replace(/\\/g, "/")).filter(Boolean))];
    const chunkSize = 40;
    for (let i = 0; i < clean.length; i += chunkSize) {
      const chunk = clean.slice(i, i + chunkSize);
      const res = await this.raw(["add", "-A", "--", ...chunk]);
      if (res.code !== 0) throw new GitError(res.stderr.trim() || `git add failed for ${chunk.join(", ")}`, ["add"]);
    }
  }

  async hasStagedChanges(): Promise<boolean> {
    const res = await this.raw(["diff", "--cached", "--quiet"]);
    return res.code !== 0;
  }

  /** Unstage files without touching the working tree (safe for protected files). */
  async unstageFiles(paths: string[]): Promise<void> {
    const clean = [...new Set(paths.map((p) => p.replace(/\\/g, "/")).filter(Boolean))];
    if (!clean.length) return;
    const res = await this.raw(["reset", "-q", "HEAD", "--", ...clean]);
    if (res.code !== 0) {
      // Unborn branch (no HEAD yet): remove the entries from the index only.
      await this.raw(["rm", "--cached", "-q", "--", ...clean]);
    }
  }

  async commit(
    message: string,
    files?: string[],
    opts: { partial?: boolean } = {},
  ): Promise<{ committed: boolean; hash: string | null }> {
    if (files && files.length) await this.stageFiles(files);
    const args = ["commit", "-m", message];
    if (opts.partial && files && files.length) args.push("--", ...files);
    const res = await this.raw(args);
    if (res.code !== 0) {
      const combined = `${res.stdout}\n${res.stderr}`;
      if (/nothing (added )?to commit|no changes added to commit|nothing to commit/i.test(combined)) {
        return { committed: false, hash: null };
      }
      throw new GitError(res.stderr.trim() || res.stdout.trim() || "git commit failed", ["commit"]);
    }
    const combined = `${res.stdout}\n${res.stderr}`;
    const parsed = /\s([0-9a-f]{7,40})\]/.exec(combined);
    const hash = parsed ? parsed[1] : await this.head();
    return { committed: true, hash };
  }

  async diffCachedStat(): Promise<string> {
    const res = await this.raw(["diff", "--cached", "--stat"]);
    return res.code === 0 ? res.stdout.trim() : "";
  }
}
