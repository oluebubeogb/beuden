import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { isDefaultTestScript } from "@beuden/git-manager";

export interface Check {
  name: string;
  command: string;
  args: string[];
  display: string;
}

export interface CheckResult {
  name: string;
  display: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "__pycache__", ".venv", "venv", "target"]);

function findTestFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string) => {
    if (out.length >= 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(abs, entry.name), relPath);
      } else if (entry.isFile()) {
        if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(entry.name) || /^test_.+\.py$/i.test(entry.name) || /_test\.(py|go|rb)$/i.test(entry.name)) {
          out.push(relPath);
        }
      }
    }
  };
  walk(root, "");
  return out;
}

function detectPackageManager(root: string): "bun" | "pnpm" | "yarn" | "npm" {
  try {
    const names = fs.readdirSync(root).map((n) => n.toLowerCase());
    if (names.includes("bun.lock") || names.includes("bun.lockb")) return "bun";
    if (names.includes("pnpm-lock.yaml")) return "pnpm";
    if (names.includes("yarn.lock")) return "yarn";
  } catch {
    /* ignore */
  }
  return "npm";
}

function pmBin(pm: "bun" | "pnpm" | "yarn" | "npm"): string {
  if (pm === "bun") return "bun";
  if (process.platform === "win32") return `${pm}.cmd`;
  return pm;
}

function pythonBin(): string {
  if (process.env.BEUDEN_PYTHON) return process.env.BEUDEN_PYTHON;
  return process.platform === "win32" ? "python" : "python3";
}

function detectPythonTests(root: string): boolean {
  try {
    const names = fs.readdirSync(root).map((n) => n.toLowerCase());
    const text = ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "setup.cfg"]
      .map((f) => {
        try {
          return fs.readFileSync(path.join(root, f), "utf8").toLowerCase();
        } catch {
          return "";
        }
      })
      .join("\n");
    const testFiles = findTestFiles(root).filter((f) => f.endsWith(".py"));
    if (names.includes("pytest.ini") || names.includes("conftest.py")) return true;
    if (text.includes("pytest")) return true;
    if (testFiles.length) {
      return testFiles.some((f) => {
        try {
          const c = fs.readFileSync(path.join(root, f), "utf8");
          return /import pytest|from pytest/.test(c) || /def test_/.test(c);
        } catch {
          return false;
        }
      });
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** Detect the project's test / typecheck / lint checks. */
export async function detectChecks(root: string): Promise<Check[]> {
  const checks: Check[] = [];
  let pkg: any = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    pkg = null;
  }

  if (pkg && typeof pkg === "object") {
    const scripts = typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
    const pm = detectPackageManager(root);
    const bin = pmBin(pm);
    for (const name of ["typecheck", "lint", "test"]) {
      const val = scripts[name];
      if (typeof val !== "string" || !val.trim()) continue;
      if (name === "test" && isDefaultTestScript(val)) continue;
      let args: string[];
      if (pm === "yarn") args = [name];
      else args = ["run", name];
      checks.push({ name, command: bin, args, display: pm === "yarn" ? `yarn ${name}` : `${pm} run ${name}` });
    }
    if (!scripts.test || isDefaultTestScript(scripts.test)) {
      const testFiles = findTestFiles(root);
      const usesBunTest = testFiles.some((f) => {
        try {
          return fs.readFileSync(path.join(root, f), "utf8").includes("bun:test");
        } catch {
          return false;
        }
      });
      const hasBunTypes = Boolean(pkg.devDependencies?.["@types/bun"] || pkg.dependencies?.["@types/bun"]);
      if (testFiles.length && (usesBunTest || hasBunTypes)) {
        checks.push({ name: "test", command: "bun", args: ["test"], display: "bun test" });
      }
    }
    return checks;
  }

  if (detectPythonTests(root)) {
    checks.push({ name: "test", command: pythonBin(), args: ["-m", "pytest", "-q"], display: "python -m pytest -q" });
  }
  return checks;
}

function runCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string; timedOut: boolean; durationMs: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = "";
    let timedOut = false;
    let finished = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", CI: "1" },
      });
    } catch (err: any) {
      resolve({ exitCode: null, output: `Could not start ${command}: ${err?.message ?? err}`, timedOut: false, durationMs: 0 });
      return;
    }
    const cap = (chunk: any) => {
      output += chunk.toString();
      if (output.length > 30000) output = output.slice(0, 30000);
    };
    child.stdout?.on("data", cap);
    child.stderr?.on("data", cap);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 1500);
    }, timeoutMs);
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        exitCode: null,
        output: `Could not start ${command}: ${err.message}`,
        timedOut: false,
        durationMs: Date.now() - started,
      });
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (timedOut) output += `\n[timed out after ${timeoutMs}ms]`;
      resolve({
        exitCode: timedOut ? null : code,
        output: output.trim(),
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}

export async function runChecks(root: string, opts: { timeoutMs?: number } = {}): Promise<CheckResult[]> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const checks = await detectChecks(root);
  const results: CheckResult[] = [];
  for (const check of checks) {
    const res = await runCommand(check.command, check.args, root, timeoutMs);
    results.push({
      name: check.name,
      display: check.display,
      ok: res.exitCode === 0 && !res.timedOut,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      output: res.output,
      durationMs: res.durationMs,
    });
  }
  return results;
}

export function allChecksPassed(results: CheckResult[]): boolean {
  return results.every((r) => r.ok);
}

export function formatCheckResults(results: CheckResult[]): string {
  if (!results.length) return "No checks were run.";
  const lines: string[] = ["Check results:"];
  for (const r of results) {
    const status = r.ok ? "PASS" : r.timedOut ? "TIMEOUT" : `FAIL (exit ${r.exitCode ?? "?"})`;
    lines.push(`- ${r.name} (${r.display}): ${status}`);
    if (!r.ok && r.output) {
      lines.push(indent(r.output.slice(0, 4000), "    "));
    }
  }
  return lines.join("\n");
}

function indent(text: string, prefix: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => prefix + l)
    .join("\n");
}
