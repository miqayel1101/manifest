import { readFile, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { INFLIGHT_DIR, ensureManifestHome } from "./paths.js";

export interface IInflightRecord {
  epicKey: string;
  group: string;
  releaseTicket: { key: string; url: string };
  startedAt: string;
  user: string;
}

function inflightPath(epicKey: string, group: string): string {
  return path.join(INFLIGHT_DIR, `${epicKey}-${group}.json`);
}

export async function writeInflight(rec: IInflightRecord): Promise<void> {
  await ensureManifestHome();
  await writeFile(inflightPath(rec.epicKey, rec.group), JSON.stringify(rec, null, 2));
}

export async function readInflight(
  epicKey: string,
  group: string,
): Promise<IInflightRecord | null> {
  try {
    const text = await readFile(inflightPath(epicKey, group), "utf8");
    return JSON.parse(text) as IInflightRecord;
  } catch {
    return null;
  }
}

export async function clearInflight(epicKey: string, group: string): Promise<void> {
  try {
    await unlink(inflightPath(epicKey, group));
  } catch {
    /* not there — fine */
  }
}
