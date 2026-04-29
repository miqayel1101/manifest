import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const thisFile = fileURLToPath(import.meta.url);
const PROMPTS_DIR = path.resolve(path.dirname(thisFile), "..", "prompts");

export async function loadPrompt(name: string): Promise<string> {
  return readFile(path.join(PROMPTS_DIR, `${name}.md`), "utf8");
}
