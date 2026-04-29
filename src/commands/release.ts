import { confirm, select } from "@inquirer/prompts";
import pc from "picocolors";
import { checkAuth } from "../lib/auth-check.js";
import { writeMcpConfig } from "../mcp/build-mcp-config.js";
import { spawnClaude, extractJsonFromResult } from "../spawn.js";
import { loadPrompt } from "../lib/load-prompt.js";
import { sendTelegram, htmlEscape } from "../lib/telegram.js";
import { appendAudit, ReleaseRunStatusEnum } from "../lib/audit.js";
import { clearInflight, readInflight, writeInflight } from "../lib/inflight.js";
import { config } from "../config.js";

const GROUPS = ["BE", "BO_FE", "FE"] as const;
export type Group = (typeof GROUPS)[number];
export const RELEASE_GROUPS = GROUPS;

export interface IReleasePlan {
  epic_key: string;
  epic_summary: string;
  group: Group;
  slug: string;
  trc_branch: string;
  abort: boolean;
  abort_reason: "group_not_ready" | null;
  children: Array<{ key: string; summary: string; status: string; repo?: string }>;
  blockers: Array<{ key: string; summary: string; status: string }>;
  unregistered_repos: Array<{ key: string; summary: string; repo: string }>;
  affected_services: Array<{
    name: string;
    project_id: number;
    default_branch: string;
    mr_count: number;
  }>;
  mrs: Array<{
    project_id: number;
    iid: number;
    title: string;
    source_branch: string;
    current_target_branch: string;
    web_url: string;
    matched_ticket_key: string;
  }>;
  unmatched_children: Array<{ key: string; summary: string; reason: string }>;
  warnings: string[];
}

export interface IReleaseTicket {
  key: string;
  url: string;
}

interface ITicketCreatorResult {
  success: boolean;
  existing?: boolean;
  key: string | null;
  url: string | null;
  error: string | null;
}

interface IReadinessResult {
  ready: boolean;
  issue_type_valid?: boolean;
  issue_type_error?: "NOT_EPIC" | "NOT_FOUND" | null;
  actual_type?: string | null;
  cloud_id?: string;
  epic_summary?: string;
  total_in_group: number;
  ready_count: number;
  children?: Array<{ key: string; summary: string; status: string }>;
  already_done?: Array<{ key: string; summary: string; status: string }>;
  blockers: Array<{ key: string; summary: string; status: string }>;
  warnings: string[];
}

export interface IExecutionResult {
  trc_branch: string;
  branches: Array<{
    service_name: string;
    project_id: number;
    created: boolean;
    already_existed: boolean;
    error?: string;
  }>;
  retargets: Array<{
    project_id: number;
    iid: number;
    success: boolean;
    new_target?: string;
    error?: string;
  }>;
  release_mrs: Array<{
    service_name: string;
    project_id: number;
    iid?: number;
    web_url?: string;
    already_existed?: boolean;
    error?: string;
  }>;
  errors: string[];
  summary: string;
}

const PLANNER_TOOLS = [
  "mcp__atlassian__getJiraIssueRemoteIssueLinks",
  "mcp__manifest__get_service_registry",
  "mcp__manifest__list_merge_requests",
  "mcp__manifest__get_merge_request",
];

// Fallback when readiness didn't forward pre-fetched input (e.g. older prompt build).
// Allows the planner to rediscover epic + children on its own.
const PLANNER_TOOLS_LEGACY = [
  "mcp__atlassian__getAccessibleAtlassianResources",
  "mcp__atlassian__getJiraIssue",
  "mcp__atlassian__searchJiraIssuesUsingJql",
  ...PLANNER_TOOLS,
];

const READINESS_CHECK_TOOLS = [
  "mcp__atlassian__getAccessibleAtlassianResources",
  "mcp__atlassian__searchJiraIssuesUsingJql",
  "mcp__atlassian__getJiraIssue",
  "mcp__atlassian__getJiraIssueRemoteIssueLinks",
  "mcp__manifest__get_service_registry",
];

const TICKET_CREATOR_TOOLS = [
  "mcp__atlassian__searchJiraIssuesUsingJql",
  "mcp__atlassian__getJiraIssue",
  "mcp__atlassian__getJiraProjectIssueTypesMetadata",
  "mcp__atlassian__getJiraIssueTypeMetaWithFields",
  "mcp__atlassian__getIssueLinkTypes",
  "mcp__atlassian__createIssueLink",
  "mcp__atlassian__getAccessibleAtlassianResources",
  "mcp__atlassian__createJiraIssue",
];

const EXECUTOR_TOOLS = [
  "mcp__manifest__create_branch",
  "mcp__manifest__retarget_merge_request",
  "mcp__manifest__create_merge_request",
];

const NOTES_TOOLS = [
  "mcp__atlassian__addCommentToJiraIssue",
  "mcp__manifest__get_merge_request",
  "mcp__manifest__get_merge_request_commits",
];

export async function runRelease(args: string[]): Promise<void> {
  const start = Date.now();
  const user = process.env.USER ?? "unknown";

  // Parse args
  let dryRun = false;
  let groupArg: string | undefined;
  const positional: string[] = [];
  for (const a of args) {
    if (a === "--dry-run") dryRun = true;
    else if (a.startsWith("--group=")) groupArg = a.slice("--group=".length);
    else if (a.startsWith("-")) {
      console.error(`Unknown flag: ${a}`);
      process.exit(1);
    } else positional.push(a);
  }
  const epicKey = positional[0];
  if (!epicKey) {
    console.error("Usage: manifest release <EPIC-KEY> [--group=BE|BO_FE|FE] [--dry-run]");
    process.exit(1);
  }
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(epicKey)) {
    console.error(`Invalid epic key: ${epicKey} (expected e.g. GEN-4235)`);
    process.exit(1);
  }

  const group = await resolveGroup(groupArg);

  // Preflight auth
  await preflight();

  // Write MCP config for this run
  const mcpConfigPath = await writeMcpConfig();

  // ── Readiness check (early gate) ───────────────────────────────────────
  console.log(pc.cyan(pc.bold(`\n━━ Readiness check — ${epicKey} (${group}) ━━`)));
  const readinessPrompt = await loadPrompt("readiness-check");
  let readiness: IReadinessResult;
  let readinessRaw = "";
  try {
    const readinessResult = await spawnClaude(
      `epic_key: ${epicKey}\ngroup: ${group}\n`,
      {
        model: "sonnet",
        maxTurns: 20,
        allowedTools: READINESS_CHECK_TOOLS,
        mcpConfigPath,
        systemPrompt: readinessPrompt,
        logTag: `${epicKey}/readiness-check`,
      },
    );
    readinessRaw = readinessResult.result;
    readiness = extractJsonFromResult<IReadinessResult>(readinessRaw);
  } catch (err) {
    const message = (err as Error).message;
    console.error(pc.red(`\n✗ Readiness check failed: ${message}`));
    if (readinessRaw.trim()) {
      console.error(pc.dim(`\n— raw agent output (first 800 chars) —`));
      console.error(pc.dim(readinessRaw.trim().slice(0, 800)));
    } else {
      console.error(
        pc.dim(
          `\nAgent produced no final text — likely ran out of turns. Check ~/.manifest/logs/${epicKey}_readiness-check.stdout.log`,
        ),
      );
    }
    await appendAudit({
      user,
      epicKey,
      dryRun,
      plan: { readinessError: message, readinessRaw: readinessRaw.slice(0, 2000) },
      result: null,
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.FAILED,
    });
    await notifyRelease({
      status: ReleaseRunStatusEnum.FAILED,
      epicKey,
      group,
      user,
      phase: "Planner",
      errorMessage: `Readiness check failed: ${message}`,
    });
    process.exit(4);
  }

  if (readiness.issue_type_valid === false) {
    printIssueTypeError(readiness, epicKey);
    await appendAudit({
      user,
      epicKey,
      dryRun,
      plan: { readiness },
      result: null,
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.ABORTED,
    });
    await notifyIssueTypeAbort({ epicKey, group, user, readiness });
    process.exit(3);
  }

  if (!readiness.ready) {
    printReadinessSummary(readiness, group);
    const showDetails = await confirm({
      message: "Show blocker details (with Jira links)?",
      default: true,
    });
    if (showDetails) printReadinessDetails(readiness, group);
    await appendAudit({
      user,
      epicKey,
      dryRun,
      plan: { readiness },
      result: null,
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.ABORTED,
    });
    await notifyReadinessAbort({ epicKey, group, user, readiness });
    process.exit(3);
  }

  const alreadyDone = readiness.already_done ?? [];
  console.log(
    pc.green(
      `  ✓ ${readiness.ready_count}/${readiness.total_in_group} ${group} ticket${readiness.total_in_group === 1 ? "" : "s"} are "Ready for Release"`,
    ),
  );
  if (alreadyDone.length > 0) {
    console.log(
      pc.dim(
        `  ℹ ${alreadyDone.length} already shipped (Done/Closed/Resolved/Released) — skipping: ${alreadyDone.map((t) => t.key).join(", ")}`,
      ),
    );
  }

  console.log(pc.cyan(pc.bold(`\n━━ Planner — analyzing ${epicKey} (group: ${group}) ━━`)));
  const plannerPrompt = await loadPrompt("planner");
  let plannerResultText = "";
  let plan: IReleasePlan;
  const haveReadinessContext =
    !!readiness.cloud_id && !!readiness.epic_summary && Array.isArray(readiness.children);
  if (!haveReadinessContext) {
    console.warn(
      pc.yellow(
        `  [planner] readiness did not forward cloud_id/epic_summary/children — falling back to self-discovery`,
      ),
    );
  }
  try {
    const plannerInput = haveReadinessContext
      ? [
          `epic_key: ${epicKey}`,
          `group: ${group}`,
          `cloud_id: ${readiness.cloud_id}`,
          `epic_summary: ${readiness.epic_summary}`,
          `children: ${JSON.stringify(readiness.children)}`,
          ``,
          `Use the pre-fetched fields above — do NOT re-fetch the epic or children from Jira. Discover MRs via getJiraIssueRemoteIssueLinks + get_merge_request (batched in parallel per the Efficiency section), then emit the plan as fenced JSON.`,
        ].join("\n")
      : `Plan the release for epic ${epicKey}, group ${group}. Use the tools available to retrieve the epic, its children, and matching MRs. Filter children to the target group, apply the Ready-for-Release and unregistered-repo gates, and emit the plan as fenced JSON at the end.`;
    const plannerResult = await spawnClaude(
      plannerInput,
      {
        model: "sonnet",
        maxTurns: 20,
        allowedTools: haveReadinessContext ? PLANNER_TOOLS : PLANNER_TOOLS_LEGACY,
        mcpConfigPath,
        systemPrompt: plannerPrompt,
        logTag: `${epicKey}/planner`,
      },
    );
    plannerResultText = plannerResult.result;
    plan = extractJsonFromResult<IReleasePlan>(plannerResultText);
  } catch (err) {
    const message = (err as Error).message;
    await appendAudit({
      user,
      epicKey,
      dryRun,
      plan: { rawPlannerText: plannerResultText.slice(0, 2000) },
      result: null,
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.FAILED,
    });
    await notifyRelease({
      status: ReleaseRunStatusEnum.FAILED,
      epicKey,
      group,
      user,
      phase: "Planner",
      errorMessage: message,
    });
    throw new Error(`Planner phase failed: ${message}`);
  }

  printPlan(plan);

  if (plan.abort) {
    printAbort(plan);
    await appendAudit({
      user,
      epicKey,
      dryRun,
      plan,
      result: null,
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.ABORTED,
    });
    await notifyRelease({
      status: ReleaseRunStatusEnum.ABORTED,
      epicKey,
      group,
      user,
      plan,
    });
    process.exit(3);
  }

  const nothingToDo = plan.mrs.length === 0 && plan.affected_services.length === 0;

  if (nothingToDo) {
    console.log(pc.yellow(pc.bold(`\n⚠ Nothing to release`)));
    console.log(
      pc.dim(
        `Plan has 0 MRs and 0 affected services. Likely this epic+group was already released — all discovered MRs already target a TRC branch (not the default). If this is unexpected, check Jira web-links and the service registry.`,
      ),
    );
  }

  if (dryRun) {
    console.log("\n(dry run — nothing executed)");
    await notifyDryRun({ plan, user });
    await appendAudit({
      user,
      epicKey,
      dryRun: true,
      plan,
      result: null,
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.DRY_RUN,
    });
    return;
  }

  const confirmMessage = nothingToDo
    ? "Plan is empty — continue anyway? (creates/reuses release ticket, no MRs to retarget)"
    : "Execute this release?";
  const ok = await confirm({ message: confirmMessage, default: false });
  if (!ok) {
    console.log(pc.yellow(nothingToDo ? "No-op — exiting." : "Cancelled."));
    await appendAudit({
      user,
      epicKey,
      dryRun: false,
      plan,
      result: null,
      durationMs: Date.now() - start,
      status: nothingToDo ? ReleaseRunStatusEnum.NO_OP : ReleaseRunStatusEnum.CANCELLED,
    });
    return;
  }

  // ── Ticket-creator phase ────────────────────────────────────────────────
  console.log(pc.cyan(pc.bold(`\n━━ Release ticket — creating in Jira ━━`)));
  const ticketCreatorPrompt = await loadPrompt("ticket-creator");
  const releaseTicketSummary = `[Release] ${plan.epic_key} ${plan.epic_summary} (${plan.group})`;
  const releaseTicketDescription = buildReleaseTicketDescription(plan);
  let releaseTicket: IReleaseTicket;

  // Check for a previous incomplete run first — an in-flight marker means a
  // prior invocation got to ticket-create but didn't finish.
  const inflight = await readInflight(epicKey, group);
  if (inflight) {
    const choice = await select({
      message: `Found incomplete run: ticket ${inflight.releaseTicket.key} (started ${inflight.startedAt} by ${inflight.user}). What to do?`,
      choices: [
        { name: `Reuse ${inflight.releaseTicket.key} and continue`, value: "reuse" },
        { name: "Discard and create a new release ticket", value: "fresh" },
        { name: "Cancel", value: "cancel" },
      ],
    });
    if (choice === "cancel") {
      console.log(pc.yellow("Cancelled."));
      await appendAudit({
        user,
        epicKey,
        dryRun: false,
        plan,
        result: null,
        durationMs: Date.now() - start,
        status: ReleaseRunStatusEnum.CANCELLED,
      });
      return;
    }
    if (choice === "reuse") {
      releaseTicket = inflight.releaseTicket;
      console.log(`  ${pc.green("✓")} reusing ${pc.cyan(releaseTicket.key)} ${pc.dim(releaseTicket.url)}`);
    } else {
      await clearInflight(epicKey, group);
      releaseTicket = (
        await runTicketCreator({
          mode: "force-create",
          plan,
          releaseTicketSummary,
          releaseTicketDescription,
          ticketCreatorPrompt,
          mcpConfigPath,
          epicKey,
          group,
          user,
          start,
        })
      ).ticket;
    }
  } else {
    const created = await runTicketCreator({
      mode: "find-or-create",
      plan,
      releaseTicketSummary,
      releaseTicketDescription,
      ticketCreatorPrompt,
      mcpConfigPath,
      epicKey,
      group,
      user,
      start,
    });
    // If the agent returned an existing ticket, ask whether to reuse it.
    if (created.existing) {
      console.log(
        `  ${pc.yellow("!")} existing release ticket ${pc.cyan(created.ticket.key)} ${pc.dim(created.ticket.url)}`,
      );
      const reuse = await confirm({
        message: "Reuse this ticket? (No will create a new one)",
        default: true,
      });
      if (reuse) {
        releaseTicket = created.ticket;
      } else {
        releaseTicket = (
          await runTicketCreator({
            mode: "force-create",
            plan,
            releaseTicketSummary,
            releaseTicketDescription,
            ticketCreatorPrompt,
            mcpConfigPath,
            epicKey,
            group,
            user,
            start,
          })
        ).ticket;
      }
    } else {
      releaseTicket = created.ticket;
    }
  }

  // Persist in-flight marker IMMEDIATELY so a kill between here and completion
  // leaves a recovery breadcrumb.
  await writeInflight({
    epicKey,
    group,
    releaseTicket,
    startedAt: new Date().toISOString(),
    user,
  });

  // Rewrite TRC branch to use the new release ticket key
  plan.trc_branch = computeTrcBranch(releaseTicket.key, plan.slug, plan.group);
  console.log(`  ${pc.green("✓")} release ticket ${pc.cyan(releaseTicket.key)} ${pc.dim(releaseTicket.url)}`);
  console.log(`  ${pc.dim("TRC branch →")} ${pc.magenta(plan.trc_branch)}`);

  // ── Executor phase ──────────────────────────────────────────────────────
  console.log(pc.cyan(pc.bold(`\n━━ Executor — applying plan ━━`)));
  const executorPrompt = await loadPrompt("executor");
  let execution: IExecutionResult;
  try {
    const releaseMrTitle = `Release ${releaseTicket.key} — ${plan.group} — ${plan.epic_summary}`.slice(0, 200);
    const executorResult = await spawnClaude(
      `Execute this release plan. Inputs:\n\n` +
        `plan:\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n\n` +
        `release_ticket:\n\`\`\`json\n${JSON.stringify(releaseTicket, null, 2)}\n\`\`\`\n\n` +
        `release_mr_title: ${releaseMrTitle}\n`,
      {
        model: "sonnet",
        maxTurns: 40,
        allowedTools: EXECUTOR_TOOLS,
        mcpConfigPath,
        systemPrompt: executorPrompt,
        logTag: `${epicKey}/executor`,
      },
    );
    execution = extractJsonFromResult<IExecutionResult>(executorResult.result);
  } catch (err) {
    const message = (err as Error).message;
    await appendAudit({
      user,
      epicKey,
      dryRun: false,
      plan,
      result: { executorError: message, releaseTicket },
      durationMs: Date.now() - start,
      status: ReleaseRunStatusEnum.FAILED,
    });
    await notifyRelease({
      status: ReleaseRunStatusEnum.FAILED,
      epicKey,
      group,
      user,
      plan,
      phase: "Executor",
      errorMessage: message,
    });
    throw new Error(`Executor phase failed: ${message}`);
  }

  printExecutionSummary(execution);

  // ── Release-notes phase (optional) ─────────────────────────────────────
  const writeNotes = await confirm({
    message: `Write release notes as a comment on ${releaseTicket.key}?`,
    default: true,
  });

  let releaseNotes: string | undefined;
  if (writeNotes) {
    releaseNotes = await generateReleaseNotes({
      epicKey,
      plan,
      execution,
      releaseTicket,
      mcpConfigPath,
    });
  } else {
    console.log(pc.dim(`  [notes] skipped — no Jira comment posted`));
  }

  const status =
    execution.errors.length > 0 ? ReleaseRunStatusEnum.PARTIAL : ReleaseRunStatusEnum.SUCCESS;

  await notifyRelease({
    status,
    epicKey,
    group,
    user,
    plan,
    execution,
    releaseNotes,
    releaseTicket,
  });

  const auditId = await appendAudit({
    user,
    epicKey,
    dryRun: false,
    plan,
    result: { execution, releaseTicket },
    releaseNotes,
    durationMs: Date.now() - start,
    status,
  });

  // Run completed — drop the in-flight breadcrumb.
  await clearInflight(epicKey, group);

  console.log(pc.green(`\n✓ Done — audit id ${auditId}`));
}

export interface INotifyRelease {
  status: ReleaseRunStatusEnum;
  epicKey: string;
  group: Group;
  user: string;
  plan?: IReleasePlan;
  execution?: IExecutionResult;
  releaseNotes?: string;
  releaseTicket?: IReleaseTicket;
  phase?: "Planner" | "Executor";
  errorMessage?: string;
}

export async function notifyRelease(ctx: INotifyRelease): Promise<void> {
  if (!config.telegram.enabled) {
    console.log("  [telegram] skipped (not configured)");
    return;
  }
  const message = buildNotificationMessage(ctx);
  await sendTelegram(message);
}

function buildNotificationMessage(ctx: INotifyRelease): string {
  const epicLink = jiraLink(ctx.epicKey);
  const header = `<b>Epic:</b> ${epicLink}    <b>Group:</b> ${htmlEscape(ctx.group)}    <b>By:</b> ${htmlEscape(ctx.user)}`;

  switch (ctx.status) {
    case ReleaseRunStatusEnum.SUCCESS:
    case ReleaseRunStatusEnum.PARTIAL:
      // If the notes agent ran, it produced a rich HTML block — use it.
      // Otherwise build a compact summary from plan + execution so the Telegram
      // message still tells the team what shipped.
      return ctx.releaseNotes ?? buildCompactReleaseMessage(ctx);

    case ReleaseRunStatusEnum.ABORTED: {
      const plan = ctx.plan;
      const lines = [`<b>❌ Release ABORTED — ${epicLink} (${htmlEscape(ctx.group)})</b>`, header];
      if (plan?.abort_reason === "group_not_ready" && plan.blockers.length > 0) {
        lines.push(
          ``,
          `<b>Reason:</b> ${plan.blockers.length} ticket${plan.blockers.length === 1 ? "" : "s"} not in "Ready for Release"`,
          ...plan.blockers.slice(0, 20).map((b) => `• ${jiraLink(b.key)} — <i>${htmlEscape(b.status)}</i>  ${htmlEscape(truncate(b.summary, 80))}`),
        );
      } else {
        lines.push(``, `<i>No reason provided by planner.</i>`);
      }
      return lines.join("\n");
    }

    case ReleaseRunStatusEnum.FAILED: {
      const lines = [
        `<b>🔥 Release FAILED — ${epicLink} (${htmlEscape(ctx.group)})</b>`,
        header,
        ``,
        `<b>Phase:</b> ${htmlEscape(ctx.phase ?? "unknown")}`,
        `<b>Error:</b> ${htmlEscape(truncate(ctx.errorMessage ?? "unknown", 500))}`,
      ];
      if (ctx.releaseTicket) {
        lines.push(`<b>Release ticket:</b> <a href="${ctx.releaseTicket.url}">${htmlEscape(ctx.releaseTicket.key)}</a>`);
      }
      if (ctx.phase) {
        lines.push(`<b>Logs:</b> <code>~/.manifest/logs/${htmlEscape(ctx.epicKey)}_${htmlEscape(ctx.phase.toLowerCase())}.*</code>`);
      }
      return lines.join("\n");
    }

    default:
      return `Release ${ctx.status} — ${ctx.epicKey} (${ctx.group})`;
  }
}

function jiraLink(key: string): string {
  const base = config.jira.baseUrl;
  return base ? `<a href="${base}/browse/${key}">${key}</a>` : key;
}

/**
 * Spawn the release-notes Claude agent against a plan + execution + release
 * ticket. Posts the notes as a Jira comment and returns the HTML body for
 * the Telegram notifier. Shared between `manifest release` (inline after
 * executor) and `manifest notes` (replayed from the audit log).
 */
export async function generateReleaseNotes(args: {
  epicKey: string;
  plan: IReleasePlan;
  execution: IExecutionResult;
  releaseTicket: IReleaseTicket;
  mcpConfigPath: string;
}): Promise<string> {
  console.log(pc.cyan(pc.bold(`\n━━ Release notes ━━`)));
  const notesPrompt = await loadPrompt("release-notes");
  const notesResult = await spawnClaude(
    `Generate release notes for Telegram and post them as a comment on the release ticket.\n\n` +
      `plan:\n\`\`\`json\n${JSON.stringify(args.plan, null, 2)}\n\`\`\`\n\n` +
      `execution:\n\`\`\`json\n${JSON.stringify(args.execution, null, 2)}\n\`\`\`\n\n` +
      `release_ticket:\n\`\`\`json\n${JSON.stringify(args.releaseTicket, null, 2)}\n\`\`\`\n\n` +
      `jira_base_url: ${config.jira.baseUrl || "(unset — ticket links will be plain text)"}\n`,
    {
      model: "sonnet",
      maxTurns: 12,
      allowedTools: NOTES_TOOLS,
      mcpConfigPath: args.mcpConfigPath,
      systemPrompt: notesPrompt,
      logTag: `${args.epicKey}/notes`,
    },
  );
  const releaseNotes = extractFencedBlock(notesResult.result);
  console.log("\n" + releaseNotes + "\n");
  return releaseNotes;
}

/**
 * Compact HTML summary used when the user opts out of the full release-notes
 * agent. Built entirely in TypeScript from the plan + execution — no Claude
 * spawn, no Jira comment — just enough context for a Telegram reader to see
 * what shipped.
 */
function buildCompactReleaseMessage(ctx: INotifyRelease): string {
  const emoji = ctx.status === ReleaseRunStatusEnum.SUCCESS ? "🚀" : "⚠";
  const verb = ctx.status === ReleaseRunStatusEnum.SUCCESS ? "Release" : "Release (partial)";
  const title = ctx.plan?.epic_summary
    ? `${emoji} ${verb}: ${htmlEscape(ctx.plan.epic_summary)} (${htmlEscape(ctx.group)})`
    : `${emoji} ${verb} — ${ctx.epicKey} (${htmlEscape(ctx.group)})`;
  const lines: string[] = [`<b>${title}</b>`, ``, `<b>Epic:</b> ${jiraLink(ctx.epicKey)}`];

  if (ctx.releaseTicket) {
    lines.push(
      `<b>Release ticket:</b> <a href="${ctx.releaseTicket.url}">${htmlEscape(ctx.releaseTicket.key)}</a>`,
    );
  }

  const plan = ctx.plan;
  if (plan?.trc_branch) {
    const branch = ctx.execution?.trc_branch || plan.trc_branch;
    lines.push(`<b>Branch:</b> <code>${htmlEscape(branch)}</code>`);
  }

  const releaseMrs = ctx.execution?.release_mrs ?? [];
  if (releaseMrs.length > 0) {
    lines.push(``, `<b>Release MRs (TRC → default branch):</b>`);
    for (const r of releaseMrs) {
      const service = `<code>${htmlEscape(r.service_name)}</code>`;
      if (r.error) {
        lines.push(`• ${service} <i>error:</i> ${htmlEscape(truncate(r.error, 80))}`);
      } else if (r.iid && r.web_url) {
        const suffix = r.already_existed ? ` <i>(pre-existing)</i>` : "";
        lines.push(`• ${service} <a href="${r.web_url}">!${r.iid}</a>${suffix}`);
      } else {
        lines.push(`• ${service} <i>(no MR)</i>`);
      }
    }
  }

  const errors = ctx.execution?.errors ?? [];
  if (errors.length > 0) {
    lines.push(``, `<b>⚠ Issues (${errors.length}):</b>`);
    for (const e of errors.slice(0, 5)) lines.push(`• ${htmlEscape(truncate(e, 150))}`);
    if (errors.length > 5) lines.push(`<i>…and ${errors.length - 5} more.</i>`);
  }

  lines.push(``, `<i>By ${htmlEscape(ctx.user)}. Release notes not posted to Jira.</i>`);
  return lines.join("\n");
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

function computeTrcBranch(ticketKey: string, slug: string, group: Group): string {
  const groupLower = group.toLowerCase().replace(/_/g, "-");
  return `trc/${ticketKey}-${sanitizeSlug(slug, ticketKey)}-${groupLower}`;
}

interface IRunTicketCreatorArgs {
  mode: "find-or-create" | "force-create";
  plan: IReleasePlan;
  releaseTicketSummary: string;
  releaseTicketDescription: string;
  ticketCreatorPrompt: string;
  mcpConfigPath: string;
  epicKey: string;
  group: Group;
  user: string;
  start: number;
}

async function runTicketCreator(
  args: IRunTicketCreatorArgs,
): Promise<{ ticket: IReleaseTicket; existing: boolean }> {
  try {
    const result = await spawnClaude(
      `Mode: ${args.mode}\n\n` +
        `Epic key: ${args.plan.epic_key}\n` +
        `Group: ${args.plan.group}\n\n` +
        `Summary (use verbatim):\n${args.releaseTicketSummary}\n\n` +
        `Description (use verbatim):\n${args.releaseTicketDescription}\n`,
      {
        model: "sonnet",
        maxTurns: 8,
        allowedTools: TICKET_CREATOR_TOOLS,
        mcpConfigPath: args.mcpConfigPath,
        systemPrompt: args.ticketCreatorPrompt,
        logTag: `${args.epicKey}/ticket-creator`,
      },
    );
    const parsed = extractJsonFromResult<ITicketCreatorResult>(result.result);
    if (!parsed.success || !parsed.key || !parsed.url) {
      throw new Error(parsed.error ?? "ticket-creator returned unsuccessful result");
    }
    return {
      ticket: { key: parsed.key, url: parsed.url },
      existing: parsed.existing === true,
    };
  } catch (err) {
    const message = (err as Error).message;
    await appendAudit({
      user: args.user,
      epicKey: args.epicKey,
      dryRun: false,
      plan: args.plan,
      result: { ticketCreatorError: message },
      durationMs: Date.now() - args.start,
      status: ReleaseRunStatusEnum.FAILED,
    });
    await notifyRelease({
      status: ReleaseRunStatusEnum.FAILED,
      epicKey: args.epicKey,
      group: args.group,
      user: args.user,
      plan: args.plan,
      phase: "Executor",
      errorMessage: `Ticket creation failed: ${message}`,
    });
    throw new Error(`Ticket-creator phase failed: ${message}`);
  }
}

function sanitizeSlug(slug: string, ticketKey: string): string {
  // Belt-and-suspenders against agent drift: enforce ASCII-only slug, fall
  // back to epic-<key> if the result would be empty.
  const ascii = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return ascii || `epic-${ticketKey.toLowerCase()}`;
}

function buildReleaseTicketDescription(plan: IReleasePlan): string {
  const base = config.jira.baseUrl;
  const epicLink = base ? `${base}/browse/${plan.epic_key}` : plan.epic_key;

  return [
    `Automated release ticket created by Manifest for the ${plan.group} group of ${plan.epic_key}.`,
    ``,
    `Source epic: ${plan.epic_key} — ${plan.epic_summary}`,
    epicLink,
    `TRC branch: ${plan.trc_branch}`,
    ``,
    `Release notes will be added as a comment on this ticket once execution completes.`,
  ].join("\n");
}

async function preflight(): Promise<void> {
  const status = await checkAuth();
  if (!status.claudeInstalled || !status.claudeLoggedIn || !status.atlassianMcpConnected) {
    console.error(pc.red("✗ Auth not ready:"));
    for (const hint of status.hints) console.error(pc.dim(`  → ${hint}`));
    process.exit(2);
  }
  if (!config.gitlab.token) {
    console.error(pc.red("✗ GITLAB_TOKEN is not set in .env — GitLab tools will fail."));
    process.exit(2);
  }
}

function statusColor(status: string): (s: string) => string {
  const normalized = status.toLowerCase();
  if (normalized === "ready for release") return pc.green;
  if (normalized === "in progress" || normalized === "in review") return pc.yellow;
  if (normalized === "testing" || normalized === "qa") return pc.magenta;
  if (normalized === "todo" || normalized === "to do" || normalized === "open") return pc.gray;
  return (s) => s;
}

function printPlan(plan: IReleasePlan): void {
  console.log(`\n${pc.bold("Epic:")}       ${pc.cyan(plan.epic_key)} — ${plan.epic_summary}`);
  console.log(`${pc.bold("Group:")}      ${pc.cyan(plan.group)}`);
  console.log(`${pc.bold("TRC branch:")} ${pc.magenta(plan.trc_branch)}`);
  if (plan.abort) {
    // Detailed abort output handled by printAbort — show only a minimal header here.
    return;
  }
  console.log(pc.bold(`\nChildren (${plan.children.length}):`));
  for (const c of plan.children) {
    const colored = statusColor(c.status)(c.status);
    console.log(`  ${pc.dim("•")} [${pc.cyan(c.key)}] ${c.summary}  (${colored})`);
  }
  console.log(pc.bold(`\nAffected services (${plan.affected_services.length}):`));
  for (const s of plan.affected_services) {
    console.log(
      `  ${pc.dim("•")} ${pc.green(s.name)}  ${pc.dim(`(project ${s.project_id}, ${s.mr_count} MR${s.mr_count === 1 ? "" : "s"})`)}`,
    );
  }
  console.log(pc.bold(`\nMRs to retarget (${plan.mrs.length}):`));
  for (const m of plan.mrs) {
    console.log(
      `  ${pc.dim("•")} ${pc.magenta(`!${m.iid}`)}  ${m.title}  ${pc.dim(`[${m.matched_ticket_key}]`)}`,
    );
  }
  if (plan.unmatched_children.length > 0) {
    console.log(pc.yellow(pc.bold(`\nUnmatched children (${plan.unmatched_children.length}):`)));
    for (const u of plan.unmatched_children) {
      console.log(`  ${pc.yellow("•")} [${pc.cyan(u.key)}] ${u.summary}  ${pc.dim(`— ${u.reason}`)}`);
    }
  }
  if (plan.unregistered_repos.length > 0) {
    console.log(
      pc.yellow(
        pc.bold(
          `\nUnregistered repos (${plan.unregistered_repos.length}) — these tickets will be SKIPPED:`,
        ),
      ),
    );
    for (const u of plan.unregistered_repos) {
      const key = (u.key ?? "").padEnd(10);
      const repo = (u.repo ?? "unknown").padEnd(20);
      console.log(`  ${pc.yellow("⚠")} ${pc.cyan(key)} repo=${pc.yellow(repo)} ${u.summary ?? ""}`);
    }
    console.log(
      pc.dim(
        `  Add these repos to src/lib/registry.ts (with GitLab project IDs) to include them in a future release.`,
      ),
    );
  }
  if (plan.warnings.length > 0) {
    console.log(pc.yellow(pc.bold(`\nWarnings:`)));
    for (const w of plan.warnings) console.log(`  ${pc.yellow("⚠")} ${w}`);
  }
}

function printIssueTypeError(r: IReadinessResult, epicKey: string): void {
  if (r.issue_type_error === "NOT_FOUND") {
    console.log(
      pc.red(pc.bold(`\n✗ ${epicKey} not found in Jira (or the bot can't see it).`)),
    );
    console.log(pc.dim(`  Check that the key is correct and the Atlassian MCP is authenticated.`));
    return;
  }
  if (r.issue_type_error === "NOT_EPIC") {
    const actual = r.actual_type ?? "something else";
    console.log(
      pc.red(pc.bold(`\n✗ ${epicKey} is a ${actual}, not an Epic.`)),
    );
    console.log(
      pc.dim(
        `  manifest release expects an Epic key. Find the parent epic (via Jira → Backlog or the issue's links) and retry with that key.`,
      ),
    );
    const base = config.jira.baseUrl;
    if (base) console.log(pc.dim(`  ${base}/browse/${epicKey}`));
    return;
  }
  console.log(pc.red(`\n✗ ${epicKey} failed issue-type validation (reason unspecified).`));
  for (const w of r.warnings) console.log(pc.dim(`  ${w}`));
}

async function notifyIssueTypeAbort(args: {
  epicKey: string;
  group: Group;
  user: string;
  readiness: IReadinessResult;
}): Promise<void> {
  if (!config.telegram.enabled) {
    console.log("  [telegram] skipped (not registered)");
    return;
  }
  const epicLink = jiraLink(args.epicKey);
  const r = args.readiness;
  const lines: string[] = [
    `<b>❌ Release ABORTED — ${epicLink} (${htmlEscape(args.group)})</b>`,
    `<b>By:</b> ${htmlEscape(args.user)}`,
    ``,
  ];
  if (r.issue_type_error === "NOT_FOUND") {
    lines.push(
      `<b>Reason:</b> ${htmlEscape(args.epicKey)} not found in Jira (or not visible to the bot).`,
      ``,
      `<i>Double-check the key and that Atlassian is connected.</i>`,
    );
  } else if (r.issue_type_error === "NOT_EPIC") {
    const actual = r.actual_type ?? "unknown type";
    lines.push(
      `<b>Reason:</b> <code>${htmlEscape(args.epicKey)}</code> is a <b>${htmlEscape(actual)}</b>, not an Epic.`,
      ``,
      `<i>Find the parent epic and retry with its key.</i>`,
    );
  } else {
    lines.push(`<b>Reason:</b> issue-type validation failed.`);
  }
  await sendTelegram(lines.join("\n"));
}

function printReadinessSummary(r: IReadinessResult, group: Group): void {
  if (r.total_in_group === 0) {
    console.log(
      pc.red(
        pc.bold(
          `\n✗ No ${group} tickets found on this epic — check the [${group}] prefix in ticket summaries.`,
        ),
      ),
    );
    for (const w of r.warnings) console.log(pc.dim(`  ${w}`));
    return;
  }
  console.log(
    pc.red(
      pc.bold(
        `\n✗ ${group} group not ready — ${r.blockers.length}/${r.total_in_group} ticket${r.blockers.length === 1 ? "" : "s"} not in "Ready for Release".`,
      ),
    ),
  );
}

function printReadinessDetails(r: IReadinessResult, group: Group): void {
  if (r.blockers.length === 0) return;
  const base = config.jira.baseUrl;
  console.log(pc.bold(`\nBlockers (${r.blockers.length}):`));
  for (const b of r.blockers) {
    const colored = statusColor(b.status)(b.status.padEnd(14));
    const url = base ? pc.dim(`  ${base}/browse/${b.key}`) : "";
    console.log(`  ${pc.cyan(b.key.padEnd(10))} ${colored} ${b.summary}${url}`);
  }
  console.log(pc.dim(`\nMove all blockers to "Ready for Release" in Jira, then retry.`));
  if (!base) {
    console.log(
      pc.dim(
        `(set SHARED_JIRA_BASE_URL in src/lib/notifications-config.ts to get clickable links here)`,
      ),
    );
  }
  // avoid "unused group" lint; reserved for future grouping
  void group;
}

async function notifyDryRun(args: { plan: IReleasePlan; user: string }): Promise<void> {
  if (!config.telegram.enabled) {
    console.log("  [telegram] skipped (not registered)");
    return;
  }
  await sendTelegram(buildDryRunMessage(args.plan, args.user));
}

function buildDryRunMessage(plan: IReleasePlan, user: string): string {
  const epicLink = jiraLink(plan.epic_key);
  const lines: string[] = [
    `<b>🧪 Dry Run — ${epicLink} (${htmlEscape(plan.group)})</b>`,
    `<b>By:</b> ${htmlEscape(user)}`,
    ``,
    `<b>Epic:</b> ${htmlEscape(plan.epic_summary || "(no summary)")}`,
    `<b>TRC branch:</b> <code>${htmlEscape(plan.trc_branch)}</code>`,
    `<i>(<code>&lt;NEW-TICKET&gt;</code> will be replaced with the release-ticket key at execute time)</i>`,
    ``,
  ];

  if (plan.children.length > 0) {
    lines.push(`<b>Included tickets (${plan.children.length}):</b>`);
    for (const c of plan.children.slice(0, 25)) {
      lines.push(`• ${jiraLink(c.key)} — ${htmlEscape(truncate(stripGroupPrefix(c.summary, plan.group), 90))}`);
    }
    if (plan.children.length > 25) lines.push(`<i>…and ${plan.children.length - 25} more.</i>`);
    lines.push(``);
  }

  if (plan.mrs.length > 0) {
    lines.push(`<b>MRs to retarget (${plan.mrs.length}):</b>`);
    const mrsByProject = new Map<number, typeof plan.mrs>();
    for (const m of plan.mrs) {
      const bucket = mrsByProject.get(m.project_id) ?? [];
      bucket.push(m);
      mrsByProject.set(m.project_id, bucket);
    }
    for (const s of plan.affected_services) {
      const bucket = mrsByProject.get(s.project_id);
      if (!bucket || bucket.length === 0) continue;
      lines.push(``, `<code>${htmlEscape(s.name)}</code>`);
      for (const m of bucket.slice(0, 25)) {
        lines.push(`  • <a href="${m.web_url}">!${m.iid}</a> → ${jiraLink(m.matched_ticket_key)}`);
      }
      if (bucket.length > 25) lines.push(`  <i>…and ${bucket.length - 25} more.</i>`);
    }
    lines.push(``);
  } else if (plan.affected_services.length > 0) {
    lines.push(`<b>Affected services (${plan.affected_services.length}):</b>`);
    for (const s of plan.affected_services) {
      lines.push(`• <code>${htmlEscape(s.name)}</code> — ${s.mr_count} MR${s.mr_count === 1 ? "" : "s"}`);
    }
    lines.push(``);
  }

  if (plan.unmatched_children.length > 0) {
    lines.push(`<b>⚠ Unmatched children (${plan.unmatched_children.length}):</b>`);
    for (const u of plan.unmatched_children.slice(0, 15)) {
      lines.push(`• ${jiraLink(u.key)} — <i>${htmlEscape(u.reason)}</i>`);
    }
    lines.push(``);
  }

  if (plan.unregistered_repos.length > 0) {
    lines.push(
      `<b>⚠ Unregistered repos (${plan.unregistered_repos.length}) — will be skipped:</b>`,
    );
    for (const u of plan.unregistered_repos.slice(0, 15)) {
      lines.push(`• ${jiraLink(u.key)} — repo <code>${htmlEscape(u.repo)}</code>`);
    }
    lines.push(`<i>Add these repos to <code>src/lib/registry.ts</code> to include them next time.</i>`, ``);
  }

  if (plan.warnings.length > 0) {
    lines.push(`<b>⚠ Warnings:</b>`);
    for (const w of plan.warnings.slice(0, 10)) lines.push(`• ${htmlEscape(w)}`);
    lines.push(``);
  }

  lines.push(`<i>Nothing was changed. Re-run without <code>--dry-run</code> to execute.</i>`);
  return lines.join("\n");
}

async function notifyReadinessAbort(args: {
  epicKey: string;
  group: Group;
  user: string;
  readiness: IReadinessResult;
}): Promise<void> {
  if (!config.telegram.enabled) {
    console.log("  [telegram] skipped (not registered)");
    return;
  }
  const r = args.readiness;
  const epicLink = jiraLink(args.epicKey);
  const lines: string[] = [
    `<b>❌ Release ABORTED — ${epicLink} (${htmlEscape(args.group)})</b>`,
    `<b>By:</b> ${htmlEscape(args.user)}`,
    ``,
  ];

  if (r.total_in_group === 0) {
    lines.push(
      `<b>Reason:</b> no ${htmlEscape(args.group)} tickets found on this epic.`,
      ``,
      `<i>Check the <code>[${htmlEscape(args.group)}]</code> prefix in ticket summaries.</i>`,
    );
    for (const w of r.warnings) lines.push(`• ${htmlEscape(w)}`);
  } else {
    lines.push(
      `<b>Reason:</b> ${r.blockers.length}/${r.total_in_group} ${htmlEscape(args.group)} ticket${r.total_in_group === 1 ? "" : "s"} not in <i>Ready for Release</i>`,
      ``,
      `<b>Blockers:</b>`,
      ...r.blockers
        .slice(0, 25)
        .map((b) => `• ${jiraLink(b.key)} — <i>${htmlEscape(b.status)}</i>  ${htmlEscape(truncate(stripGroupPrefix(b.summary, args.group), 80))}`),
    );
    if (r.blockers.length > 25) {
      lines.push(`<i>…and ${r.blockers.length - 25} more.</i>`);
    }
    lines.push(``, `<i>Move them to Ready for Release in Jira, then retry.</i>`);
  }

  await sendTelegram(lines.join("\n"));
}

function stripGroupPrefix(summary: string, group: Group): string {
  // Trim leading `[BE][repo]` prefixes for a cleaner TG line.
  const re = new RegExp(`^\\[${group}\\]\\s*(\\[[^\\]]+\\]\\s*)?`, "i");
  return summary.replace(re, "");
}

function printAbort(plan: IReleasePlan): void {
  if (plan.abort_reason === "group_not_ready") {
    console.log(
      pc.red(
        pc.bold(
          `\n✗ ${plan.group} group not ready — ${plan.blockers.length} ticket${plan.blockers.length === 1 ? "" : "s"} not in "Ready for Release":`,
        ),
      ),
    );
    for (const b of plan.blockers) {
      const key = (b.key ?? "").padEnd(10);
      const colored = statusColor(b.status ?? "")((b.status ?? "").padEnd(14));
      console.log(`    ${pc.cyan(key)} ${colored} ${b.summary ?? ""}`);
    }
    console.log(pc.dim(`\nMove all blockers to "Ready for Release" in Jira, then retry.`));
    return;
  }
  console.log(pc.red(`\n✗ Planner aborted without a known reason.`));
}

async function resolveGroup(arg: string | undefined): Promise<Group> {
  if (arg) {
    const normalized = arg.toUpperCase();
    if ((GROUPS as readonly string[]).includes(normalized)) return normalized as Group;
    console.error(pc.red(`Invalid --group value: ${arg}. Expected one of: ${GROUPS.join(", ")}`));
    process.exit(1);
  }
  return (await select({
    message: "Which group to release?",
    choices: [
      { name: "BE     — Backend", value: "BE" },
      { name: "BO_FE  — Backoffice Frontend", value: "BO_FE" },
      { name: "FE     — Frontend", value: "FE" },
    ],
  })) as Group;
}

function printExecutionSummary(execution: IExecutionResult): void {
  const branchesOk = execution.branches.filter((b) => !b.error).length;
  const retargetsOk = execution.retargets.filter((r) => r.success).length;
  const releaseMrs = execution.release_mrs ?? [];
  const releaseMrsOk = releaseMrs.filter((r) => !r.error).length;
  const branchTone = branchesOk === execution.branches.length ? pc.green : pc.yellow;
  const retargetTone = retargetsOk === execution.retargets.length ? pc.green : pc.yellow;
  const mrTone = releaseMrsOk === releaseMrs.length ? pc.green : pc.yellow;
  console.log(`\n${pc.bold("Branches:")}       ${branchTone(`${branchesOk}/${execution.branches.length}`)}`);
  console.log(`${pc.bold("Retargets:")}      ${retargetTone(`${retargetsOk}/${execution.retargets.length}`)}`);
  console.log(`${pc.bold("Release MRs:")}    ${mrTone(`${releaseMrsOk}/${releaseMrs.length}`)}`);
  if (releaseMrs.length > 0) {
    for (const r of releaseMrs) {
      if (r.error) {
        console.log(`  ${pc.red("✗")} ${r.service_name}: ${r.error}`);
      } else if (r.web_url) {
        const tag = r.already_existed ? pc.dim("(already existed)") : "";
        console.log(`  ${pc.green("✓")} ${pc.cyan(r.service_name)}  ${pc.dim(r.web_url)} ${tag}`);
      }
    }
  }
  if (execution.errors.length > 0) {
    console.log(pc.red(pc.bold(`\nErrors:`)));
    for (const e of execution.errors) console.log(`  ${pc.red("✗")} ${e}`);
  }
}

function extractFencedBlock(text: string): string {
  // Match ```html (preferred, HTML parse mode) or ```markdown (legacy output).
  const fence = /```(?:html|markdown)?\s*([\s\S]*?)```/gi;
  let last: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) last = match[1];
  return (last ?? text).trim();
}
