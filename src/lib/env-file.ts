import { readFile, writeFile, access } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

/**
 * Ported from Cortex's awake.ts — set a single KEY=value line in a .env file.
 * Handles three cases: uncommented line exists, commented line exists, neither.
 */
export function setEnvVar(content: string, key: string, value: string): string {
  const uncommented = new RegExp(`^${key}=.*$`, "m");
  const commented = new RegExp(`^#\\s*${key}=.*$`, "m");
  if (uncommented.test(content)) return content.replace(uncommented, `${key}=${value}`);
  if (commented.test(content)) return content.replace(commented, `${key}=${value}`);
  const sep = content.endsWith("\n") ? "" : "\n";
  return `${content}${sep}${key}=${value}\n`;
}

export async function readEnvFile(envPath: string): Promise<string> {
  try {
    return await readFile(envPath, "utf-8");
  } catch {
    return "";
  }
}

export async function writeEnvFile(envPath: string, content: string): Promise<void> {
  await writeFile(envPath, content, "utf-8");
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Extract the trimmed value of KEY= in a .env content string. Returns "" if missing. */
export function getEnvValue(content: string, key: string): string {
  const match = content.match(new RegExp(`^${key}=(.+)$`, "m"));
  return match ? match[1].trim() : "";
}

export type Rl = ReturnType<typeof createInterface>;

export function createRl(): Rl {
  return createInterface({ input: stdin, output: stdout });
}

export async function ask(rl: Rl, prompt: string, defaultVal?: string): Promise<string> {
  const suffix = defaultVal ? ` [${defaultVal}]` : "";
  const answer = (await rl.question(`  ? ${prompt}${suffix}: `)).trim();
  return answer || defaultVal || "";
}

export async function confirmPrompt(rl: Rl, prompt: string, defaultYes = true): Promise<boolean> {
  const label = defaultYes ? "(Y/n)" : "(y/N)";
  const answer = (await rl.question(`  ? ${prompt} ${label}: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === "y" || answer === "yes";
}
