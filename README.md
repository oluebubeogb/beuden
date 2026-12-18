# Beuden

**Beuden** (`bdn`) is a smart, lightweight AI coding agent that can **build, analyze, improve and manage** software projects.

- Release: **bdn v0.0.1**
- CLI: `bdn`
- AI inference: [Replicate](https://replicate.com) (default model `openai/gpt-4.1-mini`)
- Runtime: [Bun](https://bun.sh) + TypeScript, SQLite (`bun:sqlite`), Git CLI

Beuden can work on projects it created and on existing projects it did not create. It works on **several projects at the same time** (each project has its own folder and lock), and users can **send live instructions while the agent is working** — the agent applies them before the task finishes.

---

## Install (one line)

Requirements: Git on your `PATH`. The installer adds [Bun](https://bun.sh) when Bun is missing.

macOS, Linux, WSL:

```bash
curl -fsSL https://raw.githubusercontent.com/oluebubeogb/beuden/main/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/oluebubeogb/beuden/main/install.ps1 | iex
```

The installer:

- clones Beuden into `~/.beuden` (Windows: `%USERPROFILE%\.beuden`)
- installs Bun if it is not on your PC
- installs dependencies and adds a `bdn` launcher to `~/.bun/bin`
- adds `~/.bun/bin` to your `PATH` when it is missing

Open a new terminal, then check:

```bash
bdn --version                  # bdn v0.0.1
```

Run the same install command again to update Beuden to the latest version.

### Install from a clone (development)

```bash
git clone https://github.com/oluebubeogb/beuden.git
cd beuden
bun install
(cd packages/cli && bun link)   # creates the `bdn` shim in ~/.bun/bin
bdn --version
```

`bun link` puts the `bdn` shim in `~/.bun/bin` (Windows: `%USERPROFILE%\.bun\bin`). If `bdn` is not found, add that folder to your `PATH`, or use `bun run bdn -- <args>` from the repo root.

### Windows Command Prompt: `bun` or `bdn` is not recognized

The `bdn` shim needs `bun` on `PATH`. If Bun came with another app, a normal Command Prompt may not have it on `PATH`. In this repo, `%USERPROFILE%\.bun\bin` contains the `bdn` shim and a local copy of Bun.

Add that folder to your user `PATH` once, then open a new Command Prompt:

```powershell
$p = [Environment]::GetEnvironmentVariable('Path','User')
if ($p -notlike '*\.bun\bin*') { [Environment]::SetEnvironmentVariable('Path', "$p;$env:USERPROFILE\.bun\bin", 'User') }
```

For one Command Prompt session only: `set "PATH=%USERPROFILE%\.bun\bin;%PATH%"`.

Set your Replicate API token (get one at https://replicate.com/account/api-tokens):

```bash
export REPLICATE_API_TOKEN=r8_...       # or:
bdn settings set replicate_token r8_...  # stored locally in data/beuden.db (gitignored)
```

### Replicate rate limits (429)

Low-credit Replicate accounts can create only 6 predictions per minute with a burst of 1. When Replicate returns 429, Beuden reads the reset time from the error (or the `Retry-After` header), shows a `Replicate rate limit reached (429)... Waiting Ns, then retry` line in the feed, waits, and tries again (up to 6 retries). After a 429, it also spaces later predictions by the per-minute limit. If the limit is still active after all retries, the task pauses; wait a minute, then run `bdn continue` (or click Continue in the web UI). A live instruction can abort the wait and is applied instead.

### Build a project from scratch

```bash
bdn build "Build a calculator app with a clean UI"
```

If no project is selected, Beuden creates a dedicated folder in `workspace/<project-id>/` and builds there.

### Work on an existing project

```bash
bdn open ./my-existing-app      # local folder -> local mode (direct read/write in that folder)
bdn analyze                     # tech stack, structure, package manager, entry points, tests, problems
bdn build "add dark mode and clean up the code"
bdn fix "login redirects to the wrong page"
```

You can also open a zip archive: `bdn open ./upload.zip` extracts it into `workspace/<project-id>/` (VPS/upload-style mode).

### Send an instruction while the agent is working

While `bdn build ...` is running in one terminal, open a second terminal and send an instruction:

```bash
bdn tell "make the calculator color gray" --project calculator-ab12
# aliases: bdn say / bdn instruct / bdn steer
```

What happens:

1. `bdn tell` (or the web UI chat box) writes the instruction into the SQLite queue for the active task.
2. The running agent polls the queue (every 200 ms by default). When a new instruction arrives, it **aborts the in-flight AI request** (Replicate prediction is canceled), **discards that stale result**, and inserts a dedicated **“Apply live instruction: …”** step right after the current step.
3. The instruction step runs **before the task finishes**; later steps keep the instruction in their prompt context so they do not revert it. When the instruction step passes its checks and is committed, the instruction is marked `applied`.
4. If the instruction arrives when the task is paused, it is queued and applied when you run `bdn continue` (the web UI resumes automatically).

Example session (two terminals):

```bash
# Terminal 1
bdn build "Build a calculator app" --project calculator-ab12

# Terminal 2 (while it is still building)
bdn tell "make the calculator color gray" --project calculator-ab12
bdn status --project calculator-ab12
```

### Work on several projects at the same time

Each project has a dedicated folder (local folder or `workspace/<project-id>/`), its own tasks, git repository and lock file.

```bash
bdn new "Calculator"                 # creates workspace/calculator-<id>/
bdn new "Notes App"                  # creates workspace/notes-app-<id>/
bdn build "Build a calculator app" --project calculator-<id>
bdn build "Build a notes app" --project notes-app-<id>    # runs at the same time
bdn ls                               # shows all projects, active tasks and running state
```

Project resolution order: `--project <id|name>` → current directory inside a registered project → current project set by `bdn switch <project>`.

A project lock prevents two agents from writing the same project at once (`ProjectBusyError`), while different projects run concurrently. Locks from dead processes are detected and replaced automatically.

### Crash recovery

State is saved in SQLite after every phase and step (WAL mode, `busy_timeout`). If Beuden or your machine crashes mid-task:

```bash
bdn status            # task is paused/running, shows unfinished steps
bdn continue          # resets interrupted steps + orphan instructions, reacquires stale lock, resumes
```

Completed steps are not redone. `continue` also resumes tasks that paused because checks kept failing after the fix loop.

---

## CLI reference

| Command | Description |
| --- | --- |
| `bdn open <path>` | Open an existing folder (local mode) or `.zip` (extracted to workspace) |
| `bdn new <name>` | Create a new workspace project in its own folder |
| `bdn analyze [target]` | Analyze current project, folder, zip, or single file (`txt`, `csv`, `docx`, ...). `--json` for raw data |
| `bdn build "<instruction>"` | Plan, implement, test, fix and auto-commit a task (auto-creates a workspace project if none selected) |
| `bdn fix "<issue>"` | Fix an issue; failing checks and their output are given to the planner |
| `bdn continue` | Resume the last unfinished (paused / crashed / interrupted) task |
| `bdn tell "<instruction>"` | Queue a live instruction for the running task (aliases: `say`, `instruct`, `steer`) |
| `bdn stop` | Stop the active task (`--task <id>` for a specific task). Resume later with `bdn continue` |
| `bdn test` | Run detected checks (`typecheck`, `lint`, `test` scripts; `bun test`; `pytest`) |
| `bdn status` | Project, git, active task, steps, live instructions, lock |
| `bdn zip` | Create a clean zip in `data/zips/` (excludes ignored, protected and forbidden files) |
| `bdn git status` / `log` / `commit -m "<msg>"` | Git panel commands; manual commit stages only safe files and never commits secrets |
| `bdn ignore list` / `templates` / `add <path>` / `remove <path>` / `use <templates...>` / `apply` | Ignore templates and protected paths |
| `bdn ls` | List projects |
| `bdn switch <project>` | Switch the current project |
| `bdn tasks` | Task history for the current project |
| `bdn settings [list\|get\|set\|unset] ...` | Settings (auto-commit, AI mode/models, token, limits) |
| `bdn ui [--port 4317]` | Start the local web UI at `http://127.0.0.1:4317` |

All project-related commands accept `-p, --project <id|name>`.

---

## How the agent works

1. **Analyze** the project (tech stack, files, tests, problems) and **ensure `.gitignore`** (templates + protected paths + hard rules).
2. **Plan** the goal into small, coherent steps via the AI planner (JSON only; each step has a title, description, target files, Conventional Commit message).
3. For each step, in order:
   - **Generate** changes with the AI (full file writes and/or exact `find`/`replace` patches), while watching the instruction queue.
   - **Apply** changes safely: paths are resolved inside the project; `.git`, `node_modules`, `.env*`, protected paths and `.gitignore` writes are refused/skipped; path escapes are blocked.
   - **Check** with detected commands (`typecheck`, `lint`, `test`; `bun test`; Python `pytest`).
   - **Fix loop**: if applying or checks fail, send the failure output back to the AI (`fix` role) for up to `max_fix_attempts` (default 3) attempts. If it still fails, the step is marked failed and the task is paused so `bdn continue` can resume.
   - **Auto-commit** the step as one related commit (setting `auto_commit`: `on` | `off` | `ask`). Commits are partial/path-limited so unrelated staged work is not mixed in.
4. **Final verification** runs checks once more; failures become a fix step.
5. **Complete**: summary, commits and next commands are printed. Instructions received at any time are processed before the task is marked completed.

### Smart Git

- Conventional Commits, one meaningful commit per completed step (scaffold → logic → styling → tests → fixes).
- `git init` happens on the first auto-commit; git identity falls back to a local `Beuden Agent` identity only when none is configured.
- Before every commit Beuden filters files through hard rules, user protected paths, and `git check-ignore --no-index`; any forbidden/ignored/protected file that was already staged is unstaged from the index. Beuden never uses `--force`.
- `bdn git commit -m` commits only safe changes.

### Ignore & protection system

- Templates: `generic`, `node`, `nextjs`, `bun`, `python`, `go`, `rust`, `java` (auto-detected; choose with `bdn ignore use ...`).
- Hard rules (always enforced, cannot be negated): never commit `node_modules/`, `.env`, `.env.*`, `.git`; never write them from the agent.
- User protected paths (`bdn ignore add <path>` or the web UI) are added to `.gitignore` and excluded from commits, zips, AI context and agent writes.
- `.gitignore` is created/updated automatically; dangerous folders are detected as the project grows.

### Analyzer

Works on folders, zip archives and single files:

- Tech stack, languages, frameworks, package manager, lockfiles
- Entry points, scripts, tests (files + scripts)
- Directory structure, potential problems (missing README/.gitignore/tests, `.env` files, `node_modules` present, invalid `package.json`)
- Single files: text/markdown/JSON preview and stats, CSV/TSV rows & columns, DOCX text extraction (`word/document.xml`), binary info.

### Database (`data/beuden.db`)

SQLite tables: `projects`, `tasks`, `task_steps`, `settings`, `ignore_rules`, plus `instructions` (live instruction queue) and `activity` (live activity feed). All timestamps are ISO strings. WAL mode + busy timeout allow several processes/projects to run at once.

### AI (Replicate)

- `POST /v1/models/{owner}/{name}/predictions` for official model slugs, or `/v1/predictions` with a version for `owner/name:version` / version ids.
- Polls until the prediction reaches a terminal state; aborts and cancels predictions when a live instruction arrives.
- Reads the model input schema first and sends only fields the model accepts (for example `prompt`, `system_prompt` or `system_instruction`, `max_completion_tokens` or `max_output_tokens`), so it does not waste attempts on 422 schema errors or rate limit.
- Input variants are retried on schema errors when the schema is not available, with retries on 429/5xx.
- Error handling for missing token, invalid token, failed/timed-out predictions, and deprecated/disabled models (422/410) with a hint to choose another active model.

Models (change with `bdn settings set <key> <value>` or the web UI):

| Setting | Default | Purpose |
| --- | --- | --- |
| `mode` | `default` | `default` → daily driver, `quality` → stronger model, `fast` → lighter model |
| `model_default` | `openai/gpt-4.1-mini` | Daily driver |
| `model_quality` | `openai/gpt-5.2` | High quality mode (e.g. set `google/gemini-3-pro` or `openai/gpt-5.6-sol`) |
| `model_fast` | `openai/gpt-5.6-luna` | Fast / cheap mode |
| `model_plan` / `model_implement` / `model_fix` / `model_review` | — | Per-phase overrides (take priority over mode) |

Replicate models change over time. Models checked as active on 2026-12-18: `openai/gpt-5.2`, `openai/gpt-5.6-luna`, `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, `google/gemini-3-pro`, `anthropic/claude-sonnet-5`. Models that are deprecated or removed on Replicate (for example `deepseek-ai/deepseek-v3.1`, `openai/gpt-oss-120b`, `meta/meta-llama-3.1-8b-instruct`, `google/gemini-2.5-flash`) stop the task with a clear error that tells you to switch the model. Use any active official slug (`owner/name`) or pin a version (`owner/name:<version-id>`).

### Settings

| Key | Default | Notes |
| --- | --- | --- |
| `auto_commit` | `on` | `on`, `off`, `ask` (CLI prompts; without a prompt the commit is skipped) |
| `mode` | `default` | `default`, `quality`, `fast` |
| `max_fix_attempts` | `3` | Repair attempts per step after the initial generation |
| `check_timeout_ms` | `120000` | Timeout per check command |
| `instruction_poll_ms` | `200` | How often the running agent polls for live instructions |
| `final_checks` | `on` | Run checks once at the end of the task |
| `replicate_token` | — | Optional local token storage (masked in output; `REPLICATE_API_TOKEN` env wins) |

---

## Web UI

```bash
bdn ui                 # http://127.0.0.1:4317 (localhost only)
```

Clean single-page UI served by Bun (`apps/web`):

- Projects sidebar (create, open local folder, upload `.zip`), running/paused indicators
- Chat / instruction input that starts a build or queues a live instruction while the agent is running
- Live activity feed, file tree, Git panel (status, commits, detected checks)
- Ignore rules manager (hard rules, templates, protected paths, `.gitignore` preview)
- Settings (auto-commit, AI mode/models, token, fix attempts)
- Task history, Continue task button, Download clean zip button

> Note: the blueprint suggested Next.js + Tailwind + shadcn/ui. For v0.0.1 the web app is a dependency-free Bun server + static HTML/CSS/JS page so `bdn ui` starts instantly without a frontend build step; it keeps the same clean layout and all required panels.

---

## Repository layout

```text
beuden/
├── apps/
│   └── web/                 # Local web UI (Bun server + public/ HTML/CSS/JS)
├── packages/
│   ├── agent-core/          # Store (SQLite), locks, agent loop, checks, prompts, changes, service
│   ├── ai-client/           # Replicate integration
│   ├── analyzer/            # Project / zip / single-file analysis
│   ├── cli/                 # `bdn` CLI (Commander)
│   ├── file-system/         # Safe paths, tree, clean zip, zip extraction
│   ├── git-manager/         # Git CLI wrapper, safe staging/commit helpers
│   └── ignore-manager/      # Templates, hard rules, protected paths, gitignore matching
├── tests/                   # bun:test suites (agent, concurrency, live steering, crash recovery, CLI, web)
├── workspace/               # Dedicated project folders for workspace projects (gitignored)
├── data/                    # beuden.db, zips/, locks/, uploads/ (gitignored)
├── package.json             # Bun workspaces root
└── bunfig.toml
```

## Development

```bash
bun install
bun run typecheck       # tsc --noEmit
bun test                # bun:test
bun run bdn -- --help   # run CLI without linking
```

Tests cover: ignore templates/hard rules/protected paths, safe paths/zip-slip, analyzer (folder/zip/txt/csv/docx), smart git commits, forbidden-file blocking, live instruction mid-build (abort + stale discard + applied before completion), multi-project concurrency with dedicated folders, same-project busy lock, crash recovery with stale lock + orphan instruction, check/fix loop, clean zip, CLI commands, and web API endpoints.

## v0.0.1 scope notes

- Local mode and upload/zip (VPS-style) mode work. **Hybrid** (CLI in a local terminal talking to a remote Beuden instance) is not wired up yet; run `bdn` on the VPS itself or use the local web UI.
- A dedicated desktop app (Tauri/Electron) is not included in v0.0.1; local file access is handled by the CLI and local web UI.
- AI commands (`build`, `fix`, `continue`) need a Replicate API token. All other commands and the full test suite run offline.
- Python tests are detected via `pytest` (`python -m pytest -q`); JS/TS checks come from `package.json` scripts (`typecheck`, `lint`, `test`) and `bun test`.
