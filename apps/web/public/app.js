/* Beuden web UI – vanilla JS, no build step. Polls /api/state and talks to /api/*. */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const state = {
    data: null,
    projectId: localStorage.getItem("beuden.project") || null,
    tab: "files",
    tabSig: {},
    sending: false,
    attachments: [],
  };

  const ui = {
    left: localStorage.getItem("beuden.leftCollapsed") === "1",
    right: localStorage.getItem("beuden.rightCollapsed") === "1",
  };

  function applyPanels() {
    $("app").classList.toggle("left-collapsed", ui.left);
    $("app").classList.toggle("right-collapsed", ui.right);
  }

  // Inline SVG icons (stroke uses currentColor, soft background comes from CSS).
  const ICONS = {
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    play: '<path d="M8 5l11 7-11 7z"/>',
    refresh: '<path d="M4 12a8 8 0 0 1 14-5M20 12a8 8 0 0 1-14 5"/><path d="M18 3v4h-4M6 21v-4h4"/>',
    check: '<path d="M5 12l5 5L20 7"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
    chat: '<path d="M21 12a8 8 0 0 1-8 8H7l-4 3V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    git: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M6 15.5V5M18 8.5c0 4.5-12 2-12 7"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
    alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
    dot: '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
  };

  function icon(name, size) {
    const body = ICONS[name] || ICONS.dot;
    const s = size || 15;
    return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  }

  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ESC[c]);
  }

  function short(text, max) {
    const s = String(text || "").replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  }

  function timeOf(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      return "";
    }
  }

  let toastTimer = null;
  function toast(message, isError) {
    const el = $("toast");
    el.textContent = message;
    el.style.background = isError ? "#8f2f2f" : "#22302b";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 3600);
  }

  async function api(path, options) {
    const res = await fetch(path, options);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg = (data && data.error) || (typeof data === "string" && data) || res.statusText || "Request failed";
      throw new Error(msg);
    }
    return data;
  }

  function postJson(path, body) {
    return api(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  // ------------------------------------------------------------------ render header & sidebar
  function renderShell() {
    const data = state.data;
    if (!data) return;
    const list = $("project-list");
    if (!data.projects.length) {
      list.innerHTML = '<div class="muted small">No projects yet.</div>';
    } else {
      list.innerHTML = data.projects
        .map((p) => {
          const active = data.project && p.id === data.project.id;
          const status = p.running || p.activeStatus === "running" ? "running" : p.activeStatus === "paused" ? "paused" : "";
          const meta =
            status === "running"
              ? "running…"
              : status === "paused"
                ? "paused — needs continue"
                : p.mode === "local"
                  ? "local folder"
                  : "workspace folder";
          return `<button class="project-item ${active ? "active" : ""}" data-project="${esc(p.id)}">
            <span class="p-name"><span class="dot ${status}"></span>${esc(p.name)}</span>
            <span class="p-meta">${esc(meta)} · ${esc(p.id)}</span>
          </button>`;
        })
        .join("");
    }

    const project = data.project;
    const workspace = $("workspace");
    const empty = $("empty-state");
    if (!project) {
      workspace.hidden = true;
      empty.hidden = false;
      $("project-name").textContent = "Beuden";
      $("project-path").textContent = "Open or create a project to start";
      $("status-chip").className = "chip";
      $("status-chip").textContent = "idle";
      $("continue-btn").hidden = true;
      $("stop-btn").hidden = true;
      $("zip-btn").hidden = true;
      return;
    }
    workspace.hidden = false;
    empty.hidden = true;
    $("project-name").textContent = project.name;
    const tech = data.analysis && data.analysis.techStack && data.analysis.techStack.length ? " · " + data.analysis.techStack.slice(0, 4).join(", ") : "";
    $("project-path").textContent = project.path + " · " + project.mode + tech + " · " + project.id;

    const task = data.task;
    const chip = $("status-chip");
    if (data.runningInUi || (data.activeTask && data.activeTask.status === "running")) {
      chip.className = "chip running";
      chip.textContent = "● agent working";
    } else if (data.activeTask && data.activeTask.status === "paused") {
      chip.className = "chip paused";
      chip.textContent = "paused";
    } else if (data.activeTask && data.activeTask.status === "stopped") {
      chip.className = "chip paused";
      chip.textContent = "stopped";
    } else if (data.activeTask && data.activeTask.status === "pending") {
      chip.className = "chip";
      chip.textContent = "queued";
    } else if (task && task.status === "completed") {
      chip.className = "chip completed";
      chip.textContent = "✓ last task completed";
    } else {
      chip.className = "chip";
      chip.textContent = "idle";
    }
    const working = data.runningInUi || (data.activeTask && data.activeTask.status === "running");
    $("continue-btn").hidden = !(data.activeTask && data.activeTask.status !== "running") || working;
    $("stop-btn").hidden = !working;
    $("zip-btn").hidden = false;
    $("zip-btn").href = "/api/zip?project=" + encodeURIComponent(project.id);
  }

  // ------------------------------------------------------------------ feed
  function messageClass(type) {
    if (["instruction_queued"].includes(type)) return "user";
    if (["instruction_received", "instruction_applied", "plan_updated", "answer"].includes(type)) return "live";
    if (["task_completed", "checks_passed", "commit"].includes(type)) return "ok";
    if (["task_paused", "error", "checks_failed", "apply_failed", "commit_failed", "apply_failed"].includes(type)) return "err";
    if (["commit_skipped", "ai_retry", "stop_requested", "task_stopped"].includes(type)) return "warn";
    if (["plan_created"].includes(type)) return "plan";
    return "";
  }

  function eventIcon(type) {
    const map = {
      instruction_queued: "user",
      instruction_received: "spark",
      instruction_applied: "spark",
      plan_updated: "spark",
      plan_created: "list",
      task_started: "play",
      task_resumed: "refresh",
      task_completed: "check",
      task_paused: "pause",
      task_stopped: "stop",
      stop_requested: "stop",
      answer: "chat",
      step_started: "arrow",
      files_written: "file",
      ai_call: "spark",
      ai_retry: "refresh",
      checks_running: "clock",
      checks_passed: "check",
      checks_failed: "x",
      commit: "git",
      commit_skipped: "git",
      git_init: "git",
      gitignore_updated: "git",
      analyzing: "search",
      error: "alert",
    };
    return icon(map[type] || "dot", 14);
  }

  function renderFeed() {
    const data = state.data;
    const feed = $("feed");
    const items = data.activity || [];
    if (!items.length) {
      feed.innerHTML =
        '<div class="feed-empty">No activity yet. Describe what to build in the chat below.<br/>While the agent works, send another message — like “make the calculator color gray” — and it will be handled before the task finishes.</div>';
      return;
    }
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
    feed.innerHTML = items
      .map((a) => {
        const cls = messageClass(a.type);
        const label = a.type === "instruction_queued" ? "You" : "";
        const text = a.type === "instruction_queued" ? a.message.replace(/^Instruction queued for task \S+: /, "") : a.message;
        const title = label ? `<div class="muted" style="font-size:10px;font-weight:600;margin-bottom:2px">${label} · instruction</div>` : "";
        return `<div class="msg ${cls}">
          <div class="ico">${eventIcon(a.type)}</div>
          <div class="body">${title}${esc(text)}<span class="time">${esc(timeOf(a.createdAt))}</span></div>
        </div>`;
      })
      .join("");
    if (nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  // ------------------------------------------------------------------ tabs
  function renderFiles(body) {
    const data = state.data;
    if (!data.tree || !data.tree.length) {
      body.innerHTML = '<div class="note">No files yet. The agent will create them as it builds.</div>';
      return;
    }
    body.innerHTML =
      `<div class="note">${data.tree.length} item(s) · ignored, protected and forbidden files are hidden</div>` +
      data.tree
        .map((n) => {
          const indent = (n.depth || 0) * 14;
          const isDir = n.type === "dir";
          const size = n.size != null ? Math.max(1, Math.round(n.size / 1024)) + " KB" : "";
          return `<div class="tree-item ${isDir ? "tree-dir" : "tree-file"}" style="padding-left:${indent}px">
            <span>${isDir ? "▸" : "·"}</span><span>${esc(n.name)}${isDir ? "/" : ""}</span>
            <span class="size">${isDir ? "" : size}</span>
          </div>`;
        })
        .join("");
  }

  function renderGit(body) {
    const data = state.data;
    const git = data.git || {};
    const status = git.status;
    let html = "";
    if (!status || !status.isRepo) {
      html += '<div class="note">Git is not initialized yet. Beuden runs <span class="mono">git init</span> and makes the first related commit when the first step finishes.</div>';
    } else {
      html += `<div class="kv"><span class="k">Branch</span><span class="v">${esc(status.branch || "?")}</span></div>`;
      html += `<div class="kv"><span class="k">Working tree</span><span class="v">${status.clean ? '<span class="pill ok">clean</span>' : `<span class="pill warn">${status.files.length} change(s)</span>`}</span></div>`;
      if (!status.clean) {
        html += `<div style="margin-top:8px">${status.files
          .slice(0, 30)
          .map((f) => `<div class="kv"><span class="k mono">${esc(f.status)}</span><span class="v mono">${esc(f.path)}</span></div>`)
          .join("")}</div>`;
      }
      if (status.ahead || status.behind) {
        html += `<div class="note" style="margin-top:6px">${status.ahead ? "ahead " + status.ahead : ""}${status.ahead && status.behind ? ", " : ""}${status.behind ? "behind " + status.behind : ""}</div>`;
      }
    }
    const log = git.log || [];
    html += "<h3>Recent commits</h3>";
    if (!log.length) {
      html += '<div class="note">No commits yet.</div>';
    } else {
      html += log
        .map(
          (c) => `<div class="commit-item">
            <div><span class="commit-hash">${esc(c.shortHash)}</span>${esc(c.subject)}</div>
            <div class="commit-sub">${esc(c.author)} · ${esc(String(c.date || "").slice(0, 16).replace("T", " "))}</div>
          </div>`,
        )
        .join("");
    }
    html += '<h3>Checks</h3>';
    const checks = data.checks || [];
    html += checks.length
      ? checks.map((c) => `<span class="pill ok">${esc(c)}</span>`).join("")
      : '<div class="note">No test, typecheck or lint scripts detected in this project.</div>';
    body.innerHTML = html;
  }

  function renderIgnore(body) {
    const data = state.data;
    const info = data.ignore;
    if (!info) {
      body.innerHTML = '<div class="note">No ignore information.</div>';
      return;
    }
    const templates = info.allTemplates || [];
    let html = `<div class="note">Hard rules are always enforced: never commit <span class="mono">node_modules</span> or <span class="mono">.env*</span> files. Protected paths are never committed, zipped or written by the agent.</div>`;
    html += "<h3>Hard rules</h3>";
    html += info.hardRules.map((r) => `<div class="hard-rule">${esc(r)}</div>`).join("");
    html += "<h3>Templates</h3>";
    html += `<div class="check-list" id="template-list">${templates
      .map(
        (t) => `<button type="button" class="check-pill ${info.templates.includes(t.id) ? "active" : ""}" data-template="${esc(t.id)}" title="${esc(t.description)}">${esc(t.title)}</button>`,
      )
      .join("")}</div>`;
    html += `<button type="button" class="btn btn-ghost btn-sm" data-ignore-action="use-templates">Apply selected templates</button>`;
    html += "<h3>Protected paths</h3>";
    if (!info.protectedRules.length) html += '<div class="note">No protected paths yet.</div>';
    else {
      html += info.protectedRules
        .map(
          (r) => `<div class="list-row"><span class="main-text mono">${esc(r.path)}</span><button type="button" class="btn btn-danger btn-sm" data-ignore-remove="${esc(r.path)}">Remove</button></div>`,
        )
        .join("");
    }
    html += `<form class="inline-form" id="ignore-add-form" style="margin-top:10px">
      <input id="ignore-add-input" placeholder="e.g. secrets/ or config/keys.json" autocomplete="off" />
      <button type="submit" class="btn btn-ghost btn-sm">Protect</button>
    </form>`;
    html += "<h3>.gitignore</h3>";
    html += info.gitignore
      ? `<div class="code-block">${esc(info.gitignore)}</div>`
      : '<div class="note">Not created yet. Click “Apply selected templates” or run a build.</div>';
    body.innerHTML = html;
  }

  function renderTasks(body) {
    const data = state.data;
    const tasks = data.tasks || [];
    if (!tasks.length) {
      body.innerHTML = '<div class="note">No tasks yet. Send a message in the chat to start the first task.</div>';
      return;
    }
    body.innerHTML = tasks
      .map((t) => {
        const pill =
          t.status === "completed"
            ? "ok"
            : t.status === "paused" || t.status === "failed"
              ? "warn"
              : "warn";
        const steps = (t.steps || [])
          .map((s) => {
            const mark = s.status === "completed" ? "✓" : s.status === "failed" ? "✗" : s.status === "running" ? "»" : "·";
            return `<div class="step-line ${esc(s.status)}"><span class="s-mark">${mark}</span>${esc(s.title)}${s.commitHash ? ` <span class="muted mono">${esc(s.commitHash.slice(0, 7))}</span>` : ""}</div>`;
          })
          .join("");
        return `<div class="task-card">
          <div class="t-head"><span class="pill ${pill}">${esc(t.status)}</span><span class="muted small mono">${esc(t.id)}</span><span class="muted small">${esc(String(t.createdAt || "").slice(0, 16).replace("T", " "))}</span></div>
          <div class="t-goal">${esc(t.goal)}</div>
          <div style="margin-top:6px">${steps}</div>
          ${t.error ? `<div class="note" style="color:var(--danger);margin-top:4px">${esc(short(t.error, 180))}</div>` : ""}
        </div>`;
      })
      .join("");
  }

  function renderSettings(body) {
    const data = state.data;
    const s = data.settings || {};
    const models = data.models || {};
    body.innerHTML = `
      <div class="note">${
        data.tokenConfigured
          ? "Replicate token is configured. You can change it below."
          : "No Replicate token configured. Add a token from replicate.com/account/api-tokens, or set REPLICATE_API_TOKEN in the environment."
      }</div>
      <form id="settings-form">
        <div class="form-row">
          <label for="set-auto-commit">Auto-commit</label>
          <select id="set-auto-commit">
            <option value="on" ${s.auto_commit === "on" ? "selected" : ""}>On — commit after every completed step</option>
            <option value="off" ${s.auto_commit === "off" ? "selected" : ""}>Off — keep changes in the working tree</option>
            <option value="ask" ${s.auto_commit === "ask" ? "selected" : ""}>Ask me (CLI prompts)</option>
          </select>
        </div>
        <div class="form-row">
          <label for="set-mode">AI mode</label>
          <select id="set-mode">
            <option value="default" ${s.mode === "default" ? "selected" : ""}>Default — daily driver</option>
            <option value="quality" ${s.mode === "quality" ? "selected" : ""}>High quality — stronger model</option>
            <option value="fast" ${s.mode === "fast" ? "selected" : ""}>Fast / cheap — lighter model</option>
          </select>
          <span class="hint">Active models: plan ${esc(models.plan || "")} · implement ${esc(models.implement || "")} · fix ${esc(models.fix || "")}</span>
        </div>
        <div class="form-row">
          <label for="set-token">Replicate API token <span class="hint">(stored locally, hidden)</span></label>
          <input id="set-token" type="password" placeholder="${s.replicate_token ? "•••••••• (leave blank to keep)" : "r8_…"}" autocomplete="off" />
        </div>
        <div class="form-row">
          <label for="set-model-default">Default model</label>
          <input id="set-model-default" value="${esc(s.model_default || "")}" autocomplete="off" />
        </div>
        <div class="form-row">
          <label for="set-model-quality">Quality model</label>
          <input id="set-model-quality" value="${esc(s.model_quality || "")}" autocomplete="off" />
        </div>
        <div class="form-row">
          <label for="set-model-fast">Fast model</label>
          <input id="set-model-fast" value="${esc(s.model_fast || "")}" autocomplete="off" />
        </div>
        <div class="form-row">
          <label for="set-fix-attempts">Max fix attempts per step</label>
          <input id="set-fix-attempts" type="number" min="0" max="10" value="${esc(s.max_fix_attempts || "3")}" />
        </div>
        <button type="submit" class="btn btn-primary">Save settings</button>
      </form>
    `;
  }

  const renderers = { files: renderFiles, git: renderGit, ignore: renderIgnore, tasks: renderTasks, settings: renderSettings };

  function renderTabs(force) {
    if (!state.data) return;
    for (const name of Object.keys(renderers)) {
      const body = $("tab-" + name);
      body.hidden = name !== state.tab;
    }
    const active = document.querySelector(`.tab[data-tab="${state.tab}"]`);
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === active));
    const body = $("tab-" + state.tab);
    if (!body) return;
    const sig = JSON.stringify(
      state.tab === "files"
        ? [state.data.project && state.data.project.id, state.data.tree]
        : state.tab === "git"
          ? [state.data.project && state.data.project.id, state.data.git, state.data.checks]
          : state.tab === "ignore"
            ? [state.data.project && state.data.project.id, state.data.ignore]
            : state.tab === "tasks"
              ? [state.data.project && state.data.project.id, state.data.tasks]
              : [state.data.project && state.data.project.id, state.data.settings, state.data.models, state.data.tokenConfigured],
    );
    if (!force && state.tabSig[state.tab] === sig) return;
    if (state.tab === "settings" && body.contains(document.activeElement) && !force) return;
    if (state.tab === "ignore" && body.contains(document.activeElement) && document.activeElement.tagName === "INPUT" && document.activeElement.id === "ignore-add-input" && !force) return;
    state.tabSig[state.tab] = sig;
    renderers[state.tab](body);
  }

  function render() {
    if (!state.data) return;
    renderShell();
    renderFeed();
    renderTabs(false);
  }

  // ------------------------------------------------------------------ polling
  let pollBusy = false;
  async function refresh(forceTab) {
    if (pollBusy) return;
    pollBusy = true;
    try {
      const q = state.projectId ? "?project=" + encodeURIComponent(state.projectId) : "";
      const data = await api("/api/state" + q);
      state.data = data;
      if (data.project) {
        state.projectId = data.project.id;
        localStorage.setItem("beuden.project", state.projectId);
      } else {
        state.projectId = null;
      }
      render();
      if (forceTab) renderTabs(true);
    } catch (err) {
      console.error(err);
    } finally {
      pollBusy = false;
    }
  }

  // ------------------------------------------------------------------ events
  document.addEventListener("click", async (e) => {
    const target = e.target.closest("[data-project]");
    if (target) {
      const id = target.getAttribute("data-project");
      try {
        await postJson("/api/projects/switch", { projectId: id });
        state.projectId = id;
        state.tabSig = {};
        await refresh(true);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const tab = e.target.closest(".tab");
    if (tab) {
      state.tab = tab.getAttribute("data-tab");
      renderTabs(true);
      return;
    }
    const tpl = e.target.closest("[data-template]");
    if (tpl) {
      tpl.classList.toggle("active");
      return;
    }
    const rm = e.target.closest("[data-ignore-remove]");
    if (rm && state.projectId) {
      try {
        await postJson("/api/ignore", { projectId: state.projectId, action: "remove", path: rm.getAttribute("data-ignore-remove") });
        await refresh(true);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const useTpl = e.target.closest('[data-ignore-action="use-templates"]');
    if (useTpl && state.projectId) {
      const selected = [...document.querySelectorAll("#template-list .check-pill.active")].map((el) => el.getAttribute("data-template"));
      if (!selected.length) {
        toast("Choose at least one template.", true);
        return;
      }
      try {
        await postJson("/api/ignore", { projectId: state.projectId, action: "use", templates: selected });
        toast("Templates updated.");
        await refresh(true);
      } catch (err) {
        toast(err.message, true);
      }
    }
  });

  $("open-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("open-path");
    const value = input.value.trim();
    if (!value) return;
    try {
      const res = await postJson("/api/projects/open", { path: value });
      input.value = "";
      state.projectId = res.project.id;
      state.tabSig = {};
      toast("Opened " + res.project.name);
      await refresh(true);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $("new-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("new-name");
    const value = input.value.trim();
    if (!value) return;
    try {
      const res = await postJson("/api/projects/new", { name: value });
      input.value = "";
      state.projectId = res.project.id;
      state.tabSig = {};
      toast("Created " + res.project.name);
      await refresh(true);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $("upload-input").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const form = new FormData();
    form.append("file", file, file.name);
    try {
      toast("Uploading and extracting " + file.name + "…");
      const res = await api("/api/projects/upload", { method: "POST", body: form });
      state.projectId = res.project.id;
      state.tabSig = {};
      toast("Opened " + res.project.name + " (" + (res.extracted || 0) + " files)");
      await refresh(true);
    } catch (err) {
      toast(err.message, true);
    } finally {
      e.target.value = "";
    }
  });

  function renderAttachments() {
    const box = $("attach-chips");
    if (!state.attachments.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = state.attachments
      .map(
        (f, i) => `<span class="attach-chip"><span class="name">${esc(f.name)}</span><button type="button" data-remove-attachment="${i}" title="Remove" aria-label="Remove attachment">${icon("x", 12)}</button></span>`,
      )
      .join("");
  }

  $("chat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("chat-input");
    const raw = input.value.trim();
    const files = state.attachments.slice();
    if ((!raw && !files.length) || !state.projectId || state.sending) return;
    state.sending = true;
    try {
      let message = raw || "Use the attached files.";
      if (files.length) {
        const form = new FormData();
        for (const f of files) form.append("files", f, f.name);
        const up = await api("/api/attach?project=" + encodeURIComponent(state.projectId), { method: "POST", body: form });
        const saved = (up && up.files) || [];
        if (saved.length) message += `\n\nAttached files: ${saved.join(", ")}`;
        state.attachments = [];
        renderAttachments();
      }
      const res = await postJson("/api/chat", { projectId: state.projectId, message });
      input.value = "";
      if (res.mode === "answer") {
        toast("Answered in the feed.");
      } else if (res.mode === "instruction") {
        toast(res.resumed ? "Instruction queued — resuming the task now." : "Instruction sent to the running agent.");
      } else if (res.mode === "continue") {
        toast("Resuming task…");
      } else {
        toast("Task started.");
      }
      await refresh(false);
    } catch (err) {
      toast(err.message, true);
    } finally {
      state.sending = false;
    }
  });

  $("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("chat-form").requestSubmit();
    }
  });

  $("attach-btn").addEventListener("click", () => $("attach-input").click());

  $("attach-input").addEventListener("change", (e) => {
    const picked = e.target.files ? [...e.target.files] : [];
    for (const f of picked) {
      if (state.attachments.length >= 8) break;
      state.attachments.push(f);
    }
    renderAttachments();
    e.target.value = "";
  });

  document.addEventListener("click", (e) => {
    const rm = e.target.closest("[data-remove-attachment]");
    if (!rm) return;
    const idx = Number(rm.getAttribute("data-remove-attachment"));
    if (Number.isFinite(idx)) {
      state.attachments.splice(idx, 1);
      renderAttachments();
    }
  });

  $("toggle-left").addEventListener("click", () => {
    ui.left = !ui.left;
    localStorage.setItem("beuden.leftCollapsed", ui.left ? "1" : "0");
    applyPanels();
  });

  $("toggle-right").addEventListener("click", () => {
    ui.right = !ui.right;
    localStorage.setItem("beuden.rightCollapsed", ui.right ? "1" : "0");
    applyPanels();
  });

  $("stop-btn").addEventListener("click", async () => {
    if (!state.projectId) return;
    try {
      const res = await postJson("/api/stop", { projectId: state.projectId });
      toast(res.task && res.task.status === "stopped" ? "Task stopped." : "Stopping the agent…");
      await refresh(false);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $("continue-btn").addEventListener("click", async () => {
    if (!state.projectId) return;
    try {
      await postJson("/api/continue", { projectId: state.projectId });
      toast("Resuming task…");
      await refresh(false);
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.addEventListener("submit", async (e) => {
    if (e.target.id === "ignore-add-form") {
      e.preventDefault();
      const input = $("ignore-add-input");
      const value = input.value.trim();
      if (!value || !state.projectId) return;
      try {
        await postJson("/api/ignore", { projectId: state.projectId, action: "add", path: value });
        input.value = "";
        toast("Protected path added.");
        await refresh(true);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    if (e.target.id === "settings-form") {
      e.preventDefault();
      const s = state.data.settings || {};
      const updates = {
        auto_commit: $("set-auto-commit").value,
        mode: $("set-mode").value,
        model_default: $("set-model-default").value.trim(),
        model_quality: $("set-model-quality").value.trim(),
        model_fast: $("set-model-fast").value.trim(),
        max_fix_attempts: $("set-fix-attempts").value.trim(),
      };
      const token = $("set-token").value.trim();
      try {
        for (const [key, value] of Object.entries(updates)) {
          if (s[key] !== value) await postJson("/api/settings", { key, value });
        }
        if (token) await postJson("/api/settings", { key: "replicate_token", value: token });
        toast("Settings saved.");
        await refresh(true);
      } catch (err) {
        toast(err.message, true);
      }
    }
  });

  // Start polling.
  applyPanels();
  refresh(true);
  setInterval(() => refresh(false), 1200);
})();
