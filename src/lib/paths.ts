import { homedir } from "node:os";
import path from "node:path";
import { mkdir } from "node:fs/promises";

export const MANIFEST_HOME = path.join(homedir(), ".manifest");
export const AUDIT_LOG_PATH = path.join(MANIFEST_HOME, "audit.log.jsonl");
export const MCP_CONFIG_PATH = path.join(MANIFEST_HOME, "mcp.json");
export const SPAWN_LOG_DIR = path.join(MANIFEST_HOME, "logs");
export const TELEGRAM_REG_PATH = path.join(MANIFEST_HOME, "telegram.json");
export const INFLIGHT_DIR = path.join(MANIFEST_HOME, "inflight");

export async function ensureManifestHome(): Promise<void> {
  await mkdir(MANIFEST_HOME, { recursive: true });
  await mkdir(SPAWN_LOG_DIR, { recursive: true });
  await mkdir(INFLIGHT_DIR, { recursive: true });
}
