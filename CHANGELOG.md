# Changelog

## Unreleased

### Added

- **One-line install from GitHub.** `install.sh` (macOS, Linux, WSL) and `install.ps1` (Windows PowerShell) clone Beuden into `~/.beuden`, add Bun when it is missing, install dependencies, and add a `bdn` launcher to `~/.bun/bin`. Run the same command again to update.

### Fixed

- **`install.sh` works in Git Bash on Windows.** When Bun is missing in a Windows shell (Git Bash, MSYS, Cygwin), `install.sh` now installs Bun with the PowerShell installer instead of the bash installer, which needs `unzip`. It also finds `bun.exe` in `~/.bun/bin`.
- **Stop a running task.** New `bdn stop` command (and a **Stop task** button in the web UI plus `POST /api/stop`). A running agent aborts the in-flight AI call and stops at the next check; a paused task stops at once. Stopped tasks have status `stopped`, keep finished steps, and resume with `bdn continue`.
- **Status questions are answered, not added as steps.** Messages like `any issue` or `what is left?` during a running task (CLI `bdn tell` or web chat) get a local status answer in the feed and never become a plan step or trigger a resume.
- **Default model is now `openai/gpt-4.1-mini`.** Change it with `bdn settings set model_default <owner/name>` or the web UI.
- **Default Replicate models are active again.** `deepseek-ai/deepseek-v3.1` and `meta/meta-llama-3.1-8b-instruct` are deprecated or removed on Replicate (HTTP 422 "deployment is currently disabled" / 404). Default and quality model are now `openai/gpt-5.2`; the fast model is `openai/gpt-5.6-luna`.
- **Model-specific input fields.** The Replicate client reads the model input schema and sends only accepted fields (`prompt`, `system_prompt` / `system_instruction`, `max_tokens` / `max_completion_tokens` / `max_output_tokens`, `temperature`), with old input variants only as a fallback when the schema cannot be read.
- **Chat "continue" resumes instead of becoming a live instruction.** Typing `continue` / `resume` in the web chat for a paused task (or having an old queued resume word from a failed run) no longer adds a useless "Apply live instruction: continue" plan step.
- **Deprecated or removed models fail fast.** HTTP 410 and 422 deprecation/disabled messages stop at once with the model name and a `bdn settings set ...` hint (for example `openai/gpt-5.2`), instead of retrying other input variants.
- **Replicate 429 rate limits no longer pause the task at once.** The Replicate client reads the reset delay from the error message, `Retry-After` header or `retry_after` field, logs an `ai_retry` line in the CLI/web feed, waits, and retries (up to 6 times). After a 429 it also spaces later predictions by the per-minute limit. Live instructions can still abort the wait, and a persistent 429 pauses with instructions to continue later. Transient 5xx and network errors are retried for prediction creation and status polling too.

## bdn v0.0.1

First release of Beuden (`bdn`), a smart, lightweight AI coding agent that can build, analyze, improve and manage software projects.

### Highlights

- **Agent core loop**: analyze → `.gitignore` → plan → implement → run checks → fix loop → related auto-commit → final verification → summary.
- **Replicate AI client** with model roles per phase (`plan`, `implement`, `fix`, `review`), modes (`default`, `quality`, `fast`), polling, retries, abort/cancel support and input-variant fallback.
- **Live instructions while working**: `bdn tell "..."` (aliases `say`, `instruct`, `steer`) or the web chat queues an instruction for the active task. The running agent aborts the in-flight AI call, discards the stale reply, adds a dedicated instruction step and applies it **before the task finishes**; later steps keep honoring it.
- **Multiple projects at the same time**: each project has a dedicated folder (local path or `workspace/<project-id>/`), its own tasks, git repo and lock. Different projects run concurrently; the same project is protected by a per-project lock.
- **Crash recovery**: SQLite state saved after every phase/step; stale locks from dead processes are replaced; `bdn continue` resets interrupted steps and orphan instructions and resumes without redoing completed steps.
- **Smart Git**: Conventional Commits, one related commit per step, partial path-limited commits, safe staging that unstages forbidden/ignored/protected files, never force-adds, local fallback identity only when none is configured.
- **Ignore & protection system**: templates (generic, node, nextjs, bun, python, go, rust, java), hard rules (`node_modules`, `.env*`, `.git`), user protected paths, automatic `.gitignore` updates.
- **Analyzer**: folders, zip archives and single files (txt, markdown, JSON, CSV/TSV, DOCX, code) — tech stack, frameworks, package manager, entry points, tests, structure, potential problems.
- **File system**: safe path resolution, clean zip creation (respects ignore rules), safe zip extraction with zip-slip protection, upload extraction into workspace.
- **CLI `bdn`**: `open`, `new`, `analyze`, `build`, `continue`, `fix`, `tell`/`say`, `test`, `status`, `zip`, `git status|log|commit`, `ignore list|templates|add|remove|use|apply`, `ls`, `switch`, `tasks`, `settings`, `ui`, `--version` (`bdn v0.0.1`).
- **Web UI** (`bdn ui`): projects sidebar, chat/live instruction input, live activity feed, file tree, git panel, ignore manager, settings, task history, continue button, clean zip download, zip upload.
- **Tests**: `bun:test` coverage for live steering, multi-project concurrency, busy lock, crash recovery, fix loop, git safety, ignore/protection, zip cleanliness, analyzer, CLI and web API.

### Known limitations

- Hybrid mode (local CLI controlling a remote Beuden instance) is not included yet.
- Desktop app (Tauri/Electron) is not included.
- Web UI is a Bun-served single-page app instead of Next.js + Tailwind + shadcn/ui.
