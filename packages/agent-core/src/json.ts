export class JsonParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonParseError";
  }
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    /* try next strategy */
  }
  try {
    // Common model mistake: trailing commas before a closing bracket.
    const fixed = text.replace(/,\s*([}\]])/g, "$1");
    return { ok: true, value: JSON.parse(fixed) };
  } catch {
    return { ok: false };
  }
}

function findMatchingBracket(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" || ch === "]") {
      const open = stack.pop();
      if ((ch === "}" && open !== "{") || (ch === "]" && open !== "[")) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

function scanForJson(text: string): { ok: true; value: unknown } | { ok: false } {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = findMatchingBracket(text, i);
    if (end === -1) continue;
    const parsed = tryParse(text.slice(i, end + 1));
    if (parsed.ok) return parsed;
  }
  return { ok: false };
}

/** Extract the first valid JSON value from an AI reply (handles prose and code fences). */
export function extractJson(text: string): unknown {
  if (!text || !text.trim()) throw new JsonParseError("AI returned an empty response.");
  const trimmed = text.trim();
  const attempts: string[] = [];
  const fenceRe = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(trimmed))) attempts.push(match[1].trim());
  attempts.push(trimmed);

  for (const candidate of attempts) {
    if (!candidate) continue;
    const direct = tryParse(candidate);
    if (direct.ok) return direct.value;
    const scanned = scanForJson(candidate);
    if (scanned.ok) return scanned.value;
  }
  throw new JsonParseError(`Could not parse JSON from AI response. Preview: ${trimmed.slice(0, 300)}`);
}
