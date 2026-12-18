import fs from "node:fs";
import path from "node:path";
import { isTextFile, listFiles } from "@beuden/file-system";
import { normalizeRelPath, type IgnoreOptions } from "@beuden/ignore-manager";

export const PLAN_SYSTEM = `You are Beuden (bdn), an expert autonomous software engineer.
You analyze software projects and break goals into small, coherent, executable units of work.
You always reply with strict JSON only. No prose, no markdown fences.`;

export const IMPLEMENT_SYSTEM = `You are Beuden (bdn), an expert software engineer working inside a real project folder.
You make precise file changes and reply with strict JSON only. No prose, no markdown fences.
You never write secrets, .env files, node_modules, .git internals or .gitignore.`;

export const FIX_SYSTEM = `You are Beuden (bdn) in repair mode. A previous attempt failed a check, a patch or a validation.
Make the smallest correct changes that fix the failures without breaking completed work or weakening tests.
Reply with strict JSON only using the same schema as normal edits. No prose, no markdown fences.`;

export function shorten(text: string, max = 80): string {
  const one = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (one.length <= max) return one;
  return one.slice(0, Math.max(1, max - 1)).trimEnd() + "…";
}

const CONVENTIONAL_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?:\s/;

/** Create a short Conventional Commits message from a title. */
export function deriveCommitMessage(title: string): string {
  let t = String(title ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "");
  if (!t) return "chore: update project";
  if (CONVENTIONAL_RE.test(t)) return t.length > 180 ? t.slice(0, 180).trimEnd() : t;
  const lower = t.toLowerCase();
  let type = "feat";
  if (/\b(fix|fixes|bug|error|crash|resolve|repair|correct)\b/.test(lower)) type = "fix";
  else if (/\b(test|tests|testing|spec)\b/.test(lower)) type = "test";
  else if (/\b(doc|docs|documentation|readme)\b/.test(lower)) type = "docs";
  else if (/\b(refactor|clean|cleanup|tidy|restructure|simplify)\b/.test(lower)) type = "refactor";
  else if (/\b(style|styling|css|color|colour|theme|dark mode|layout|design|gray|grey|polish)\b/.test(lower)) type = "style";
  else if (/\b(init|initialize|scaffold|setup|bootstrap|config|configure|install)\b/.test(lower)) type = "chore";
  else if (/\b(build|bundle|release)\b/.test(lower)) type = "build";
  t = t.charAt(0).toLowerCase() + t.slice(1);
  const msg = `${type}: ${t}`;
  return msg.length > 180 ? msg.slice(0, 180).trimEnd() : msg;
}

export interface ContextResult {
  text: string;
  files: string[];
}

/**
 * Build a bounded text dump of relevant project files for AI prompts.
 * Requested (target) files come first, then config files and source files.
 */
export function buildContext(
  root: string,
  ignoreOptions: IgnoreOptions,
  requested: string[] = [],
  maxTotal = 60_000,
  maxPerFile = 24_000,
): ContextResult {
  const allowed = listFiles(root, ignoreOptions, { maxFiles: 1500 });
  const allowedSet = new Set(allowed);
  const chosen: string[] = [];
  const add = (raw: string) => {
    const rel = normalizeRelPath(raw);
    if (!rel || chosen.includes(rel)) return;
    if (!allowedSet.has(rel)) return;
    if (!isTextFile(rel) && path.basename(rel) !== "package.json") return;
    chosen.push(rel);
  };
  for (const rel of requested) add(rel);
  for (const rel of ["package.json", "tsconfig.json", "README.md", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod"]) {
    add(rel);
  }
  for (const rel of allowed) {
    if (chosen.length >= 45) break;
    add(rel);
  }

  const blocks: string[] = [];
  let budget = maxTotal;
  let included = 0;
  for (const rel of chosen) {
    if (included >= 45) break;
    let content: string;
    try {
      content = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    if (content.includes("\u0000")) continue;
    if (content.length > maxPerFile) {
      content = content.slice(0, maxPerFile) + `\n... [truncated ${content.length - maxPerFile} chars]`;
    }
    if (content.length > budget) {
      if (budget < 800) break;
      content = content.slice(0, budget) + "\n... [context budget reached]";
      budget = 0;
    } else {
      budget -= content.length;
    }
    blocks.push(`--- FILE: ${rel} ---\n${content}\n--- END FILE: ${rel} ---`);
    included++;
    if (budget <= 0) break;
  }
  return {
    text: blocks.length ? blocks.join("\n\n") : "(no existing project files)",
    files: chosen.slice(0, included),
  };
}

export interface PlanPromptArgs {
  goal: string;
  kind: "build" | "fix";
  analysis: string;
  tree: string[];
  context: string;
  liveInstructions: string[];
  checkOutput?: string | null;
}

export function buildPlanPrompt(args: PlanPromptArgs): string {
  const instructions = args.liveInstructions.length
    ? `LIVE USER INSTRUCTIONS (sent while this task is running; the plan MUST honour every one of them):\n${args.liveInstructions.map((i) => `- ${i}`).join("\n")}`
    : "";
  const checks = args.checkOutput
    ? `CURRENT CHECK FAILURES (the plan must fix these):\n${args.checkOutput.slice(0, 5000)}`
    : "";
  return [
    `GOAL:\n${args.goal}`,
    `TASK TYPE: ${args.kind === "fix" ? "Fix an issue in the existing project" : "Build or change the project"}`,
    `PROJECT ANALYSIS:\n${args.analysis.slice(0, 4000)}`,
    `PROJECT FILES (safe, non-ignored):\n${args.tree.slice(0, 200).join("\n") || "(empty project)"}`,
    checks,
    `EXISTING FILE CONTENTS:\n${args.context}`,
    instructions,
    `Create a step-by-step plan. Return ONLY valid JSON with this exact shape:
{
  "steps": [
    {
      "title": "Short step title",
      "description": "Concrete, detailed instructions for this step",
      "files": ["relative/path.ext"],
      "commitMessage": "feat: short conventional commit message"
    }
  ]
}

Rules:
- Use 2 to 8 small, coherent steps. Each step is a logical unit of work and is committed on its own.
- For a new or empty project the first step must scaffold a working project structure (commitMessage: "chore: initialize project structure").
- Include logic, UI/styling and tests where appropriate.
- Keep each step small enough to implement reliably in one AI response.
- Use relative POSIX paths. Never include node_modules, .env, secrets or .git.
- Do not add a step that only edits .gitignore (Beuden manages .gitignore itself).
- Every step must leave the project runnable and its checks passing.
- Honour every live user instruction.
- Output JSON only.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export interface StepPromptArgs {
  goal: string;
  kind: "build" | "fix";
  steps: { idx: number; title: string; status: string }[];
  step: { idx: number; title: string; description: string; files: string[] };
  tree: string[];
  context: string;
  liveInstructions: string[];
  previousFeedback?: string | null;
  role: "implement" | "fix";
}

export function buildStepPrompt(args: StepPromptArgs): string {
  const planLines = args.steps.map((s) => {
    const mark = s.status === "completed" ? "[x]" : s.status === "running" ? "[>]" : "[ ]";
    return `${mark} ${s.idx + 1}. ${s.title}`;
  });
  const instructions = args.liveInstructions.length
    ? `LIVE USER INSTRUCTIONS (sent while this task runs - every one must stay satisfied; never revert them):\n${args.liveInstructions.map((i) => `- ${i}`).join("\n")}`
    : "";
  const feedback = args.previousFeedback
    ? `PREVIOUS ATTEMPT FAILED - YOU MUST FIX THIS:\n${args.previousFeedback.slice(0, 8000)}`
    : "";
  return [
    `GOAL:\n${args.goal}`,
    `OVERALL PLAN:\n${planLines.join("\n")}`,
    `CURRENT STEP (${args.step.idx + 1}/${args.steps.length}): ${args.step.title}\nWHAT THIS STEP MUST DO:\n${args.step.description}`,
    instructions,
    feedback,
    `PROJECT FILES (safe, non-ignored):\n${args.tree.slice(0, 200).join("\n") || "(empty project)"}`,
    `EXISTING FILE CONTENTS:\n${args.context}`,
    `Respond with ONLY valid JSON using this schema:
{
  "files": [{"path": "relative/path.ext", "content": "full file content"}],
  "patches": [{"path": "relative/path.ext", "find": "exact existing text", "replace": "replacement text"}],
  "delete": ["relative/path.ext"],
  "commitMessage": "feat: short conventional commit message",
  "note": "one short sentence about what changed"
}

Rules:
- Use "files" for new files or full rewrites; use "patches" for small edits to existing files (the "find" text must match the current file exactly).
- Use relative POSIX paths inside the project only.
- Never write node_modules, .env files, secrets, .git or .gitignore (Beuden manages .gitignore).
- Implement the current step completely and keep the project runnable.
- If previous attempt feedback is present, fix it. If live instructions are present, make sure they are applied and not reverted.
- Checks/tests run after your changes; keep them passing. Never weaken or delete tests to make them pass.
- Output JSON only, no markdown fences.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
