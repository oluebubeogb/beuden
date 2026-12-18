import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SETTINGS,
  addIgnoreRule,
  answerTaskQuestion,
  buildProject,
  continueProject,
  createContext,
  detectChecks,
  ensureProjectGitignore,
  fixProject,
  getGitLog,
  getGitStatus,
  getIgnoreInfo,
  getIgnoreOptions,
  isLockStale,
  isResumeCommand,
  isStatusQuestion,
  listProjectsInfo,
  listSettingsMasked,
  newProject,
  openProject,
  readLock,
  removeIgnoreRule,
  resolveAi,
  resolveModels,
  resolveProject,
  setProjectTemplates,
  stopProject,
  switchProject,
  tellProject,
  zipProject,
  type CoreContext,
  type Project,
} from "@beuden/agent-core";
import { analyze } from "@beuden/analyzer";
import { extractZip, listTree } from "@beuden/file-system";
import { TEMPLATES } from "@beuden/ignore-manager";

const PUBLIC_DIR = path.join(import.meta.dir, "public");

type RunningMap = Map<string, Promise<void>>;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function startRun(
  ctx: CoreContext,
  project: Project,
  kind: "build" | "fix" | "continue",
  running: RunningMap,
  text?: string,
): boolean {
  if (running.has(project.id)) return false;
  const job = (async () => {
    try {
      if (kind === "build") await buildProject(ctx, project, text ?? "");
      else if (kind === "fix") await fixProject(ctx, project, text ?? "");
      else await continueProject(ctx, project);
    } catch (err: any) {
      ctx.store.logActivity(project.id, null, "error", `Task error: ${err?.message ?? err}`);
    } finally {
      running.delete(project.id);
    }
  })();
  running.set(project.id, job);
  job.catch(() => {});
  return true;
}

function parseProjectIdFromBody(body: any): string {
  const id = String(body?.projectId ?? "").trim();
  if (!id) throw new Error("projectId is required.");
  const project = resolveProjectSafe(id);
  if (!project) throw new Error(`Project not found: ${id}`);
  return id;
}

let sharedCtx: CoreContext | null = null;
function resolveProjectSafe(ref: string): Project | null {
  if (!sharedCtx) return null;
  try {
    return resolveProject(sharedCtx, { project: ref });
  } catch {
    return null;
  }
}

const analysisCache = new Map<string, { at: number; data: any }>();

async function analysisFor(project: Project): Promise<any> {
  const cached = analysisCache.get(project.id);
  if (cached && Date.now() - cached.at < 4000) return cached.data;
  try {
    const data = await analyze(project.path);
    analysisCache.set(project.id, { at: Date.now(), data });
    return data;
  } catch (err: any) {
    return { kind: "error", summary: `Analysis failed: ${err?.message ?? err}` };
  }
}

export function startServer(opts: { port?: number; hostname?: string; home?: string } = {}): {
  server: ReturnType<typeof Bun.serve>;
  url: string;
} {
  const ctx = createContext({ home: opts.home });
  sharedCtx = ctx;
  const running: RunningMap = new Map();

  const makeState = async (requestedProject: string | null) => {
    const infos = listProjectsInfo(ctx);
    const projects = infos.map((info) => ({
      ...info.project,
      isCurrent: info.isCurrent,
      activeStatus: info.activeTask?.status ?? null,
      activeTaskId: info.activeTask?.id ?? null,
      locked: Boolean(info.lock),
      running: running.has(info.project.id),
    }));
    let project: Project | null = null;
    if (requestedProject) project = resolveProjectSafe(requestedProject);
    if (!project) project = resolveProject(ctx, {}) ?? (infos[0]?.project ?? null);
    const storedRaw = ctx.store.listSettings();
    const settings: Record<string, string> = {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) settings[key] = value;
    Object.assign(settings, listSettingsMasked(ctx.store));
    settings.replicate_token = storedRaw.replicate_token ? "********" : "";
    const tokenConfigured = Boolean((process.env.REPLICATE_API_TOKEN || "").trim() || (storedRaw.replicate_token || "").trim());

    if (!project) {
      return {
        projects,
        project: null,
        currentProjectId: null,
        settings,
        models: resolveModels(ctx.store),
        tokenConfigured,
      };
    }

    const activeTask = ctx.store.getActiveTask(project.id);
    const latestTask = ctx.store.getLatestTask(project.id);
    const task = activeTask ?? latestTask;
    const steps = task ? ctx.store.listSteps(task.id) : [];
    const instructions = task ? ctx.store.listInstructions(task.id) : [];
    const tasks = ctx.store.listTasks(project.id, 15).map((t) => ({
      ...t,
      steps: ctx.store.listSteps(t.id),
    }));
    let gitStatus = null;
    let gitLog: any[] = [];
    try {
      gitStatus = await getGitStatus(ctx, project);
      gitLog = await getGitLog(ctx, project, 12);
    } catch {
      /* keep nulls */
    }
    let checks: string[] = [];
    try {
      checks = (await detectChecks(project.path)).map((c) => c.name);
    } catch {
      /* ignore */
    }
    const analysis = await analysisFor(project);
    const lock = readLock(ctx.paths.locksDir, project.id);
    return {
      projects,
      project,
      currentProjectId: ctx.store.getSetting("current_project") ?? project.id,
      analysis,
      tree: listTree(project.path, getIgnoreOptions(ctx, project), { maxEntries: 400 }),
      git: { status: gitStatus, log: gitLog },
      ignore: getIgnoreInfo(ctx, project),
      tasks,
      activeTask,
      task,
      steps,
      instructions,
      activity: ctx.store.listActivity(project.id, { limit: 150 }),
      settings,
      models: resolveModels(ctx.store),
      tokenConfigured,
      checks,
      runningInUi: running.has(project.id),
      locked: Boolean(lock),
    };
  };

  const readBody = async (req: Request): Promise<any> => {
    try {
      const text = await req.text();
      return text ? JSON.parse(text) : {};
    } catch {
      throw new Error("Request body must be valid JSON.");
    }
  };

  const handleApi = async (req: Request, url: URL): Promise<Response> => {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "GET" && pathname === "/api/state") {
      return json(await makeState(url.searchParams.get("project")));
    }

    if (method === "POST" && pathname === "/api/projects/open") {
      const body = await readBody(req);
      const res = await openProject(ctx, String(body.path ?? ""));
      return json({ project: res.project, created: res.created, kind: res.kind });
    }

    if (method === "POST" && pathname === "/api/projects/new") {
      const body = await readBody(req);
      const project = newProject(ctx, String(body.name ?? ""));
      return json({ project });
    }

    if (method === "POST" && pathname === "/api/projects/upload") {
      let form: any;
      try {
        form = await req.formData();
      } catch {
        return json({ error: "Upload must be multipart form data with a zip file." }, 400);
      }
      const file = form.get("file");
      if (!file || typeof file === "string") return json({ error: "No zip file was uploaded." }, 400);
      const originalName = path.basename((file as File).name || "upload.zip");
      if (!/\.zip$/i.test(originalName)) return json({ error: "Only .zip files can be uploaded." }, 400);
      const dir = path.join(ctx.paths.uploadsDir, `u-${Date.now()}`);
      fs.mkdirSync(dir, { recursive: true });
      const saved = path.join(dir, originalName);
      await Bun.write(saved, await (file as File).arrayBuffer());
      const res = await openProject(ctx, saved);
      return json({ project: res.project, extracted: res.extracted?.files.length ?? 0 });
    }

    if (method === "POST" && pathname === "/api/projects/switch") {
      const body = await readBody(req);
      const project = switchProject(ctx, String(body.projectId ?? ""));
      return json({ project });
    }

    if (method === "POST" && pathname === "/api/chat") {
      const body = await readBody(req);
      const projectId = parseProjectIdFromBody(body);
      const project = ctx.store.getProject(projectId) as Project;
      const message = String(body.message ?? "").trim();
      if (!message) return json({ error: "Message cannot be empty." }, 400);
      ctx.store.setSetting("current_project", project.id);
      const active = ctx.store.getActiveTask(project.id);
      if (active && isStatusQuestion(message)) {
        // Status questions ("any issue?") are answered, never queued as a task step or resume.
        const answer = answerTaskQuestion(ctx, project, active, message);
        return json({ mode: "answer", answer, taskId: active.id });
      }
      if (active) {
        const lock = readLock(ctx.paths.locksDir, project.id);
        const live = running.has(project.id) || (lock ? !isLockStale(lock, ctx.lockStaleMs ?? 90_000) : false);
        if (live && active.status !== "paused" && active.status !== "failed") {
          const res = tellProject(ctx, project, message);
          return json({ mode: "instruction", resumed: false, taskId: active.id, instructionId: res.instruction.id });
        }
        // A plain "continue"/"resume" in the chat only resumes the paused task; it is not a project instruction.
        if (isResumeCommand(message)) {
          const started = startRun(ctx, project, "continue", running);
          return json({ mode: "continue", resumed: true, started, taskId: active.id });
        }
        // Paused, crashed or not started yet: queue the instruction, then resume the task.
        const res = tellProject(ctx, project, message);
        const started = startRun(ctx, project, "continue", running);
        return json({ mode: "instruction", resumed: true, started, taskId: active.id, instructionId: res.instruction.id });
      }
      const started = startRun(ctx, project, "build", running, message);
      return json({ mode: "build", started });
    }

    if (method === "POST" && pathname === "/api/fix") {
      const body = await readBody(req);
      const projectId = parseProjectIdFromBody(body);
      const project = ctx.store.getProject(projectId) as Project;
      const message = String(body.message ?? "").trim();
      if (!message) return json({ error: "Issue description cannot be empty." }, 400);
      const active = ctx.store.getActiveTask(project.id);
      if (active) return json({ error: "This project already has an active task. Send instructions in the chat instead." }, 409);
      const started = startRun(ctx, project, "fix", running, message);
      return json({ mode: "fix", started });
    }

    if (method === "POST" && pathname === "/api/continue") {
      const body = await readBody(req);
      const projectId = parseProjectIdFromBody(body);
      const project = ctx.store.getProject(projectId) as Project;
      const lock = readLock(ctx.paths.locksDir, project.id);
      const live = running.has(project.id) || (lock ? !isLockStale(lock, ctx.lockStaleMs ?? 90_000) : false);
      if (live) return json({ error: "A task is already running for this project." }, 409);
      const started = startRun(ctx, project, "continue", running);
      return json({ started });
    }

    if (method === "POST" && pathname === "/api/stop") {
      const body = await readBody(req);
      const projectId = parseProjectIdFromBody(body);
      const project = ctx.store.getProject(projectId) as Project;
      const task = stopProject(ctx, project, body.taskId ? String(body.taskId) : undefined);
      return json({ ok: true, task });
    }

    if (method === "POST" && pathname === "/api/attach") {
      const projectRef = url.searchParams.get("project");
      const project = projectRef ? resolveProjectSafe(projectRef) : null;
      if (!project) return json({ error: "Project not found." }, 404);
      let form: any;
      try {
        form = await req.formData();
      } catch {
        return json({ error: "Upload must be multipart form data." }, 400);
      }
      const files = form.getAll("files").filter((f: any) => f && typeof f !== "string") as File[];
      if (!files.length) return json({ error: "No files were uploaded." }, 400);
      const base = path.join(project.path, "attachments");
      fs.mkdirSync(base, { recursive: true });
      const saved: string[] = [];
      for (const file of files) {
        const name = path.basename(file.name || "file").replace(/[\\/:*?"<>|]/g, "_") || "file";
        if (/\.zip$/i.test(name)) {
          const stem = name.replace(/\.zip$/i, "");
          const dir = path.join(base, stem);
          const tmp = path.join(base, `tmp-${Date.now()}-${name}`);
          await Bun.write(tmp, await file.arrayBuffer());
          try {
            const res = await extractZip(tmp, dir);
            saved.push(...res.files.map((rel) => `attachments/${stem}/${rel}`));
          } finally {
            fs.rmSync(tmp, { force: true });
          }
        } else {
          const dest = path.join(base, name);
          await Bun.write(dest, await file.arrayBuffer());
          saved.push(`attachments/${name}`);
        }
      }
      return json({ ok: true, files: saved });
    }

    if (method === "GET" && pathname === "/api/zip") {
      const projectRef = url.searchParams.get("project");
      const project = projectRef ? resolveProjectSafe(projectRef) : resolveProject(ctx, {});
      if (!project) return json({ error: "Project not found." }, 404);
      const res = await zipProject(ctx, project);
      return new Response(Bun.file(res.zipPath), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${path.basename(res.zipPath)}"`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (method === "POST" && pathname === "/api/ignore") {
      const body = await readBody(req);
      const projectId = parseProjectIdFromBody(body);
      const project = ctx.store.getProject(projectId) as Project;
      const action = String(body.action ?? "");
      if (action === "add") {
        const added = addIgnoreRule(ctx, project, String(body.path ?? ""));
        return json({ ok: true, path: added });
      }
      if (action === "remove") {
        const removed = removeIgnoreRule(ctx, project, String(body.path ?? ""));
        return json({ ok: true, removed });
      }
      if (action === "apply") {
        const res = ensureProjectGitignore(ctx, project);
        return json({ ok: true, changed: res.changed, added: res.added });
      }
      if (action === "use") {
        const raw = Array.isArray(body.templates) ? body.templates : String(body.templates ?? "").split(",");
        const ids = raw.map((t: any) => String(t).trim()).filter((t: string) => t && TEMPLATES[t]);
        if (!ids.length) return json({ error: "Choose at least one valid template." }, 400);
        const used = setProjectTemplates(ctx, project, ids);
        return json({ ok: true, templates: used });
      }
      return json({ error: "Unknown ignore action." }, 400);
    }

    if (method === "POST" && pathname === "/api/settings") {
      const body = await readBody(req);
      const key = String(body.key ?? "").trim();
      const value = String(body.value ?? "").trim();
      if (!key) return json({ error: "Setting key is required." }, 400);
      if (key === "auto_commit" && !["on", "off", "ask"].includes(value)) {
        return json({ error: "auto_commit must be on, off or ask." }, 400);
      }
      if (key === "mode" && !["default", "quality", "fast"].includes(value)) {
        return json({ error: "mode must be default, quality or fast." }, 400);
      }
      if (["max_fix_attempts", "check_timeout_ms", "instruction_poll_ms"].includes(key)) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) return json({ error: `${key} must be a number.` }, 400);
      }
      if (key === "final_checks" && !["on", "off"].includes(value)) {
        return json({ error: "final_checks must be on or off." }, 400);
      }
      ctx.store.setSetting(key, value);
      return json({ ok: true });
    }

    return json({ error: `Unknown API route: ${method} ${pathname}` }, 404);
  };

  const server = Bun.serve({
    port: opts.port ?? 4317,
    hostname: opts.hostname ?? "127.0.0.1",
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      try {
        if (url.pathname.startsWith("/api/")) return await handleApi(req, url);
        if (req.method === "GET" || req.method === "HEAD") {
          const fileMap: Record<string, string> = {
            "/": "index.html",
            "/index.html": "index.html",
            "/app.js": "app.js",
            "/styles.css": "styles.css",
          };
          const fileName = fileMap[url.pathname];
          if (fileName) {
            const file = Bun.file(path.join(PUBLIC_DIR, fileName));
            const type =
              fileName.endsWith(".html") ? "text/html; charset=utf-8" : fileName.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8";
            return new Response(file, { headers: { "Content-Type": type, "Cache-Control": "no-store" } });
          }
        }
        return json({ error: "Not found." }, 404);
      } catch (err: any) {
        const status = err?.name === "ProjectBusyError" ? 409 : 400;
        return json({ error: err?.message ?? String(err) }, status);
      }
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  return { server, url };
}

if (import.meta.main) {
  const port = Number(process.env.PORT) || 4317;
  const { url } = startServer({ port });
  console.log(`Beuden UI running at ${url}`);
}
