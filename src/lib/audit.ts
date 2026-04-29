import { appendFile, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { AUDIT_LOG_PATH, ensureManifestHome } from "./paths.js";

export enum ReleaseRunStatusEnum {
  SUCCESS = "SUCCESS",
  PARTIAL = "PARTIAL",
  FAILED = "FAILED",
  CANCELLED = "CANCELLED",
  DRY_RUN = "DRY_RUN",
  ABORTED = "ABORTED",
  NO_OP = "NO_OP",
}

export interface IAuditRecord {
  id: string;
  createdAt: string;
  user: string;
  epicKey: string;
  dryRun: boolean;
  plan: unknown;
  result: unknown;
  releaseNotes?: string;
  durationMs: number;
  status: ReleaseRunStatusEnum;
}

export async function appendAudit(record: Omit<IAuditRecord, "id" | "createdAt">): Promise<string> {
  await ensureManifestHome();
  const full: IAuditRecord = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    ...record,
  };
  await appendFile(AUDIT_LOG_PATH, JSON.stringify(full) + "\n");
  return full.id;
}

/**
 * Walk the audit log in reverse and return the most recent non-dry-run
 * SUCCESS or PARTIAL entry for the given epic + group. Used by
 * `manifest notes` to replay the release-notes agent against a completed run.
 * Returns null if no matching entry is found (or the log doesn't exist yet).
 */
export async function readLastSuccessfulAudit(
  epicKey: string,
  group: string,
): Promise<IAuditRecord | null> {
  let content: string;
  try {
    content = await readFile(AUDIT_LOG_PATH, "utf-8");
  } catch {
    return null;
  }
  const lines = content.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec: IAuditRecord;
    try {
      rec = JSON.parse(line) as IAuditRecord;
    } catch {
      continue;
    }
    if (rec.epicKey !== epicKey || rec.dryRun) continue;
    if (rec.status !== ReleaseRunStatusEnum.SUCCESS && rec.status !== ReleaseRunStatusEnum.PARTIAL) {
      continue;
    }
    const plan = rec.plan as { group?: string } | null;
    if (plan?.group === group) return rec;
  }
  return null;
}
