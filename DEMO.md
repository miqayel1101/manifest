# Manifest — Demo

Copy-pastable commands for a live walkthrough.

## Setup (once per machine)

```bash
# Install the Claude CLI
curl -fsSL https://claude.ai/install.sh | bash

# Login with OAuth — uses your Claude subscription, no API key
claude login

# Install Manifest
cd manifest
npm install
# Optional: `npm link` to get `manifest` on PATH. Otherwise use `./bin/manifest ...`.

# Interactive setup — prompts for GitLab token, Atlassian OAuth (browser),
# and Telegram DM registration (optional).
./bin/manifest auth
```

### Or: run in a container

```bash
docker compose up -d --build
docker compose exec manifest bash

# Inside the container
claude login          # tokens persist in the mounted ~/.claude volume
manifest auth
```

## Demo 1 — dry run (safe, no changes)

```bash
manifest release GEN-4396 --group=BE --dry-run
```

What you'll see:

1. **Readiness check** confirms all BE tickets on the epic are `Ready for Release` (aborts otherwise).
2. **Planner** prints the plan — epic, group, TRC branch placeholder, included tickets, affected services, MRs to retarget (grouped by service), any unregistered repos.
3. A dry-run Telegram message is sent if Telegram is configured.
4. No branches, no MRs, no Jira tickets are created.

## Demo 2 — full release

```bash
manifest release GEN-4396 --group=BE
```

The terminal walks through:

1. **Readiness check** (~50s) — validates the epic + children are ready.
2. **Planner** (~2 min) — produces the plan, prints it.
3. Prompt: `Execute this release? (y/N)` — type `y` to proceed.
4. **Ticket creator** — opens (or reuses) a Jira release ticket for this epic+group. Substitutes its key into the TRC branch name (`trc/GEN-XXXX-<slug>-be`).
5. **Executor** — creates TRC branches in every affected service (idempotent), retargets each feature MR onto its service's TRC, opens a TRC → default-branch release MR per service.
6. Prompt: `Write release notes as a comment on GEN-XXXX? (Y/n)`.
    - **Yes** — the release-notes agent fetches MR descriptions + commit titles, writes a per-ticket "What changed" summary, posts a comment on the release ticket, and sends the same HTML summary to Telegram.
    - **No** — a compact summary is generated from the plan + execution (no Claude spawn, no Jira comment) and sent to Telegram.
7. An audit record is appended to `~/.manifest/audit.log.jsonl`.

## Demo 3 — retroactive release notes

```bash
manifest notes GEN-4396 --group=BE
```

Replays the release-notes agent against the most recent successful run for the given epic + group. Useful when:

- You said "No" to the notes prompt during the original release.
- The first comment was too sparse and you want a fresh one with richer context.
- You want to show the notes pipeline without re-running readiness/planner/executor.

Reads plan + execution from the audit log — no GitLab or Atlassian discovery work is re-done. Posts a new comment on the release ticket and sends the HTML to Telegram. Takes ~30–60s (one Claude spawn).

## Demo 4 — debug mode

```bash
MANIFEST_DEBUG=1 manifest release GEN-4396 --group=BE --dry-run
```

Streams every tool call from each agent in real time: planner's Jira + GitLab lookups, every MR discovery step, etc. Good for explaining what's happening turn-by-turn.

## Verify

```bash
# See past releases
tail -n 5 ~/.manifest/audit.log.jsonl | jq

# See the latest spawn logs by phase
ls -t ~/.manifest/logs/ | head

# Tail the planner log for a specific epic
cat ~/.manifest/logs/GEN-4396_planner.stdout.log | jq -r 'select(.type=="result") | .duration_ms'
```
