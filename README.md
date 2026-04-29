# Manifest

Release orchestrator for the OMGSpace platform. Turns a Jira Epic key + a target group (`BE`, `BO_FE`, or `FE`) into a TRC branch per affected service, retargeted MRs, a new Jira release ticket, and a release-notes comment posted on that ticket — driven by Claude agents and surfaced through Telegram.

## How it works

`manifest release <EPIC> --group=<GROUP>` runs five phases. The first three run every time; the last two are interactive.

1. **Readiness check** (Claude agent). Validates the epic exists and is actually of type `Epic`, fetches its children via JQL, filters them to the target group (by `[<GROUP>]` summary prefix, falling back to inferring from linked MRs when the prefix is missing), and checks every filtered child is in `Ready for Release`. Aborts the run if any child isn't — no planner, no executor.
2. **Planner** (Claude agent). Consumes the readiness output (cloud_id, epic summary, classified children — no re-fetching) and discovers each ticket's MRs by walking Jira remote-issue-links first, then falling back to a branch-name search. Emits a structured plan: TRC branch name, affected services, MRs to retarget, unregistered-repo warnings.
3. **Plan confirm + ticket creator.** The plan is printed and you confirm in the terminal. On yes, a **ticket-creator agent** opens a new Jira release ticket (find-or-create, so re-runs reuse the same ticket) and substitutes its key into the TRC branch placeholder.
4. **Executor** (Claude agent). For each affected service: creates the TRC branch (idempotent), retargets each feature MR onto the TRC, and opens one TRC → default-branch release MR per service.
5. **Release notes** (opt-in). After execution, Manifest asks `Write release notes as a comment on <release-ticket>?` On yes, a release-notes agent fetches MR descriptions and commit titles, synthesises per-ticket "What changed" bullets, posts a comment on the release ticket, and returns HTML for Telegram. On no, Manifest builds a compact summary from the plan + execution directly and sends only that to Telegram (no Jira comment).

Every run appends a JSONL record to `~/.manifest/audit.log.jsonl` with plan, execution result, notes, status, and duration.

## Prerequisites

- Node.js 20+
- The Claude CLI: `curl -fsSL https://claude.ai/install.sh | bash`, then `claude login`
- A GitLab personal access token with `api` scope (for branch + MR operations)
- An Atlassian (Jira) account — OAuth via the remote MCP server
- Optional: a personal Telegram bot, if you don't want to use the shared one (`SHARED_TELEGRAM_BOT_TOKEN` in `src/lib/notifications-config.ts`)

## Install

```bash
cd manifest
npm install
```

That's enough to run it. `npm link` once to get `manifest` on PATH; otherwise call `./bin/manifest <args>` from the repo.

Or run it in a container — see [Docker](#docker) below.

## Auth setup (run once per machine)

```bash
manifest auth
```

Walks you through everything interactively — no hand-editing:

1. Checks the `claude` CLI is installed and logged in.
2. Creates `.env` from `.env.example` (or a minimal seed if the example is absent), then prompts for your GitLab token (scope: `api`) and verifies it against `GET /api/v4/user`.
3. Runs the Atlassian MCP OAuth flow via `npx mcp-remote https://mcp.atlassian.com/v1/sse` — a browser window opens for approval; tokens land under `~/.mcp-auth/`.
4. **Telegram DM registration** (`manifest auth telegram`): uses the shared bot from `src/lib/notifications-config.ts` by default, auto-detects your chat ID via `getUpdates` after you press Start on the bot, and saves it to `~/.manifest/telegram.json`. Offers a test message at the end.
5. Writes `~/.manifest/mcp.json`, the MCP config Claude will use.

No API keys are stored for Claude or Jira — Claude uses your subscription (OAuth), Jira access is tied to your Atlassian account via the remote MCP.

## Usage

```bash
# Plan only — no changes, shows what would happen
manifest release GEN-4235 --dry-run

# Full flow (readiness → planner → confirm → ticket + executor → optional notes prompt)
manifest release GEN-4235 --group=BE

# Omit --group and you'll be prompted to pick one
manifest release GEN-4235

# Re-run release notes against the most recent successful run for this epic + group.
# Useful if you skipped the notes prompt or want a fresh comment with richer context.
# Skips readiness / planner / executor — reads plan + execution from the audit log.
manifest notes GEN-4235 --group=BE
```

Output is streamed to the terminal. Per-spawn logs land in `~/.manifest/logs/<epic>_<phase>.stdout.log`.

## Groups

A single epic typically spans multiple release groups. Manifest releases one group at a time — a single `manifest release` run scopes everything (readiness, ticket, TRC branch, MRs) to one of `BE`, `BO_FE`, or `FE`.

- Children are classified by their summary prefix: `[BE][promotion-api] …` → `BE`.
- Tickets without a prefix are classified by the group of their linked MRs' repos (from the service registry's `group` field).
- Tickets with no signal at all are dropped with a warning — never blockers.

## Service registry

Edit `src/lib/registry.ts` to list your services. Each entry: `name`, `domain`, `gitlabProjectId`, `defaultBranch`, `group`. Planner matches MR URLs against `name` case-insensitively. Unregistered repos that appear in the epic are surfaced as warnings — add them to `registry.ts` to include them in a future release.

## Environment

| Var                   | Required | Purpose                                                                                                         |
|-----------------------|----------|-----------------------------------------------------------------------------------------------------------------|
| `GITLAB_TOKEN`        | yes      | Personal token used by the Manifest MCP for GitLab branch + MR operations. Per-user.                            |
| `GITLAB_BASE_URL`     | no       | Personal override. Defaults to `SHARED_GITLAB_BASE_URL` in `notifications-config.ts` — leave unset unless you're pointing at a different GitLab instance. |
| `JIRA_BASE_URL`       | no       | Override for clickable Jira links in Telegram. Defaults to `SHARED_JIRA_BASE_URL` in `notifications-config.ts`. |
| `TELEGRAM_BOT_TOKEN`  | no       | Personal bot override. Defaults to `SHARED_TELEGRAM_BOT_TOKEN` in `notifications-config.ts` — don't set unless you're testing against a private bot. |
| `TELEGRAM_CHAT_ID`    | no       | Personal chat-ID override. Normally saved to `~/.manifest/telegram.json` by `manifest auth telegram`.           |
| `MANIFEST_DEBUG`      | no       | If set, streams every agent tool call + text in real time.                                                      |

No `ANTHROPIC_API_KEY` — Claude auth is handled by the `claude` CLI.
No `JIRA_EMAIL` / `JIRA_API_TOKEN` — Jira auth is the Atlassian MCP OAuth flow.

## Docker

A `docker-compose.yml` + `Dockerfile` are included for containerised runs. The container installs the Claude CLI and `npm link`s Manifest on PATH.

The container runs everything as the built-in non-root `node` user (uid 1000). This is deliberate: the Claude CLI refuses `--permission-mode bypassPermissions` / `--dangerously-skip-permissions` when running as root, and Manifest relies on that flag to drive its agents non-interactively.

```bash
# Build and start the container in the background
docker compose up -d --build

# Drop into an interactive shell (you'll be the `node` user)
docker compose exec manifest bash

# Inside the container:
claude login              # one-time, tokens persist via the mounted volume
manifest auth             # seeds .env, GitLab token, Atlassian OAuth, Telegram DM
manifest release GEN-4235 --group=BE
```

Mounted volumes persist state across container restarts:

| Host path         | Container path           | What lives there                                                      |
|-------------------|--------------------------|-----------------------------------------------------------------------|
| `~/.claude`       | `/home/node/.claude`     | Claude CLI OAuth tokens — reuse your host login inside the container. |
| `~/.mcp-auth`     | `/home/node/.mcp-auth`   | Atlassian MCP OAuth tokens (managed by `npx mcp-remote`).             |
| `~/.manifest`     | `/home/node/.manifest`   | Audit log, in-flight markers, Telegram registration, per-run logs.    |

`.env` is loaded from the host via `env_file` (optional — `required: false`).

> **Note for Linux hosts:** Docker Desktop on macOS/Windows maps host file ownership to the container user transparently. On native Linux, the mounted host directories must be readable/writable by uid 1000 — if your host user is a different uid, either `chown -R 1000:1000 ~/.claude ~/.mcp-auth ~/.manifest` (destructive, only if those dirs are exclusive to this tool) or run the container with `user: "$(id -u):$(id -g)"` in a compose override.

## Files

```
manifest/
├── bin/manifest                         # CLI entry (shebang)
├── docker-compose.yml                   # optional container runtime
├── Dockerfile
├── src/
│   ├── index.ts                         # command router (auth / release / notes / help)
│   ├── config.ts                        # env loader
│   ├── spawn.ts                         # claude -p subprocess wrapper
│   ├── commands/
│   │   ├── auth.ts                      # manifest auth  (Claude + Atlassian + Telegram)
│   │   ├── release.ts                   # manifest release  (the full pipeline)
│   │   ├── notes.ts                     # manifest notes    (release-notes replay)
│   │   └── help.ts
│   ├── lib/
│   │   ├── auth-check.ts                # claude + mcp-remote readiness
│   │   ├── audit.ts                     # JSONL audit log + readLastSuccessfulAudit
│   │   ├── env-file.ts                  # .env read/write for manifest auth
│   │   ├── inflight.ts                  # resume-incomplete-run breadcrumbs
│   │   ├── load-prompt.ts
│   │   ├── notifications-config.ts      # shared Telegram bot + Jira base URL
│   │   ├── paths.ts                     # ~/.manifest/ layout
│   │   ├── registry.ts                  # service list (name, project id, group, default branch)
│   │   ├── slugify.ts
│   │   ├── telegram.ts                  # Telegram Bot API (HTML parse mode)
│   │   └── telegram-registration.ts     # chat-id auto-detection
│   ├── mcp/build-mcp-config.ts          # writes ~/.manifest/mcp.json
│   └── prompts/
│       ├── readiness-check.md
│       ├── planner.md
│       ├── ticket-creator.md
│       ├── executor.md
│       └── release-notes.md
└── mcp-servers/
    └── manifest-mcp.ts                  # in-process stdio MCP — GitLab + registry tools
```

## Troubleshooting

- **"claude CLI not found"** — install via `curl -fsSL https://claude.ai/install.sh | bash` and restart your shell.
- **"Atlassian MCP not connected"** — re-run `manifest auth`; the browser window may have closed before the flow completed.
- **Readiness aborts the run** — one or more children in the target group isn't in `Ready for Release`. Fix them in Jira, then retry.
- **Planner emits `unregistered_repos`** — a ticket references a GitLab repo that isn't in `src/lib/registry.ts`. Add it (with the GitLab project ID from Settings → General) to include it next time.
- **Planner returns `unmatched_children`** — no open MR found for those tickets in either Jira web-links or a branch-name search. Often means the MR wasn't opened yet or the source branch doesn't contain the ticket key.
- **Telegram shows escape slashes / naked URLs** — shouldn't happen on current code (HTML parse mode, not Markdown). If it does, capture the exact bullet and file an issue.
- **Real-time visibility** — `MANIFEST_DEBUG=1 manifest release GEN-...` prints every tool call. Per-run logs are at `~/.manifest/logs/<epic>_<phase>.stdout.log`.

## Assumptions (verify before production use)

- Releases are group-scoped — one of `BE`, `BO_FE`, or `FE` per run. A single epic that touches multiple groups needs one run per group.
- A **new Jira release ticket** is created per run (find-or-create keyed off epic + group). The epic itself is not modified.
- Ticket → MR matching prefers Jira remote-issue-links; falls back to a case-sensitive branch-name regex (`(^|[-_/])<TICKET-KEY>([-_/.]|$)`) only when a summary has a `[<REPO>]` tag AND no Jira links were found.
- Only MRs whose `target_branch == service.defaultBranch` are retargeted — MRs already targeting a TRC are left alone.
- TRC branch name format: `trc/<RELEASE-TICKET-KEY>-<slug>-<group-lower>` (e.g. `trc/GEN-4594-cascade-polishing-be`). The slug is transliterated to ASCII.
