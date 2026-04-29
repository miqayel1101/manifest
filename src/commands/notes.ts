import { confirm, select } from "@inquirer/prompts";
import pc from "picocolors";
import { checkAuth } from "../lib/auth-check.js";
import {
  ReleaseRunStatusEnum,
  appendAudit,
  readLastSuccessfulAudit,
} from "../lib/audit.js";
import { writeMcpConfig } from "../mcp/build-mcp-config.js";
import {
  RELEASE_GROUPS,
  generateReleaseNotes,
  notifyRelease,
  type Group,
  type IExecutionResult,
  type IReleasePlan,
  type IReleaseTicket,
} from "./release.js";

/**
 * `manifest notes <EPIC> [--group=BE|BO_FE|FE]`
 *
 * Replays the release-notes agent against the most recent successful run for
 * the given epic + group. Useful when the original run either skipped the
 * notes prompt or you want a fresh comment with richer context.
 *
 * Reads plan + execution + release_ticket from the audit log written by
 * `manifest release`. Does NOT re-run readiness / planner / executor.
 */
export async function runNotes(args: string[]): Promise<void> {
  const epicKey = args.find((a) => !a.startsWith("--"))?.toUpperCase();
  if (!epicKey) {
    console.error(pc.red("Usage: manifest notes <EPIC-KEY> [--group=BE|BO_FE|FE]"));
    process.exit(1);
  }

  const groupFlag = args
    .find((a) => a.startsWith("--group="))
    ?.split("=")[1]
    ?.toUpperCase();

  let group: Group;
  if (groupFlag && (RELEASE_GROUPS as readonly string[]).includes(groupFlag)) {
    group = groupFlag as Group;
  } else {
    group = await select({
      message: "Which group's release?",
      choices: RELEASE_GROUPS.map((g) => ({ name: g, value: g })),
    });
  }

  await checkAuth();

  const audit = await readLastSuccessfulAudit(epicKey, group);
  if (!audit) {
    console.error(
      pc.red(
        `\n✗ No successful run found for ${epicKey} (${group}) in the audit log.`,
      ),
    );
    console.error(
      pc.dim(
        `  Run the release first:  manifest release ${epicKey} --group=${group}`,
      ),
    );
    process.exit(2);
  }

  const result = audit.result as
    | { execution: IExecutionResult; releaseTicket: IReleaseTicket }
    | null;
  if (!result?.execution || !result?.releaseTicket) {
    console.error(
      pc.red(
        `\n✗ Audit record for ${epicKey} (${group}) is missing execution/releaseTicket data. Cannot replay notes.`,
      ),
    );
    process.exit(2);
  }

  const plan = audit.plan as IReleasePlan;
  const { execution, releaseTicket } = result;

  console.log(`\nLast release for ${pc.cyan(epicKey)} (${pc.cyan(group)}):`);
  console.log(`  • by ${audit.user}`);
  console.log(`  • on ${audit.createdAt}`);
  console.log(`  • status ${audit.status}`);
  console.log(`  • release ticket ${pc.cyan(releaseTicket.key)}`);
  if (audit.releaseNotes) {
    console.log(
      pc.yellow(
        `  • notes already present — generating new ones will post an ADDITIONAL comment`,
      ),
    );
  }

  const go = await confirm({
    message: `Generate release notes and post them as a comment on ${releaseTicket.key}?`,
    default: true,
  });
  if (!go) {
    console.log(pc.yellow("Cancelled."));
    return;
  }

  const mcpConfigPath = await writeMcpConfig();
  const start = Date.now();
  const releaseNotes = await generateReleaseNotes({
    epicKey,
    plan,
    execution,
    releaseTicket,
    mcpConfigPath,
  });

  const notifyStatus =
    audit.status === ReleaseRunStatusEnum.PARTIAL
      ? ReleaseRunStatusEnum.PARTIAL
      : ReleaseRunStatusEnum.SUCCESS;

  await notifyRelease({
    status: notifyStatus,
    epicKey,
    group,
    user: audit.user,
    plan,
    execution,
    releaseNotes,
    releaseTicket,
  });

  await appendAudit({
    user: audit.user,
    epicKey,
    dryRun: false,
    plan,
    result,
    releaseNotes,
    durationMs: Date.now() - start,
    status: notifyStatus,
  });

  console.log(pc.green(`\n✓ Notes posted for ${releaseTicket.key}`));
}
