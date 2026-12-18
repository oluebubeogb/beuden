import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AiClient, AiRequest } from "@beuden/ai-client";

export function makeTempDir(prefix = "beuden-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore cleanup errors (Windows file locks) */
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3000, stepMs = 15): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  throw new Error("waitFor timed out");
}

export type FakeHandler = (req: AiRequest) => string | Promise<string>;

export class ScriptedAi implements AiClient {
  calls: AiRequest[] = [];

  constructor(private readonly handler: FakeHandler) {}

  async complete(req: AiRequest): Promise<string> {
    this.calls.push(req);
    return await this.handler(req);
  }
}

export function jsonReply(value: unknown): string {
  return "```json\n" + JSON.stringify(value, null, 2) + "\n```";
}

export function currentStepOf(prompt: string): string {
  const match = /CURRENT STEP[^:]*: ([^\n]+)/.exec(prompt);
  return match ? match[1].trim() : "";
}
