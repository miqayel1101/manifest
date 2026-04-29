import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";

export interface IAuthStatus {
  claudeInstalled: boolean;
  claudeLoggedIn: boolean;
  atlassianMcpConnected: boolean;
  hints: string[];
}

export async function checkAuth(): Promise<IAuthStatus> {
  const hints: string[] = [];

  const claudeInstalled = await isClaudeOnPath();
  if (!claudeInstalled) {
    hints.push("Install claude CLI: curl -fsSL https://claude.ai/install.sh | bash");
  }

  const claudeLoggedIn = claudeInstalled && isClaudeLoggedIn();
  if (claudeInstalled && !claudeLoggedIn) {
    hints.push("Log in to Claude: run `claude`, then type `/login` in the REPL.");
  }

  const atlassianMcpConnected = await isAtlassianMcpConnected();
  if (!atlassianMcpConnected) {
    hints.push("Connect Atlassian MCP: manifest auth");
  }

  return { claudeInstalled, claudeLoggedIn, atlassianMcpConnected, hints };
}

async function isClaudeOnPath(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("claude", ["--version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

function isClaudeLoggedIn(): boolean {
  // Claude CLI v2 may store credentials in macOS Keychain OR in files under
  // ~/.claude/ OR ~/.claude.json — the exact location varies by version. We
  // treat "any file in ~/.claude/ OR ~/.claude.json exists" as a strong signal.
  // If this is wrong, `claude -p` will error clearly when the release runs.
  const home = homedir();
  if (existsSync(path.join(home, ".claude.json"))) return true;
  const claudeDir = path.join(home, ".claude");
  if (!existsSync(claudeDir)) return false;
  try {
    return readdirSync(claudeDir).length > 0;
  } catch {
    return false;
  }
}

async function isAtlassianMcpConnected(): Promise<boolean> {
  // mcp-remote caches tokens in ~/.mcp-auth/ (or ~/.mcp-remote/ on older versions).
  // Presence of a cache directory with any file signals the OAuth dance completed.
  const candidates = [".mcp-auth", ".mcp-remote"];
  for (const dir of candidates) {
    const full = path.join(homedir(), dir);
    if (!existsSync(full)) continue;
    try {
      const entries = await readdir(full);
      if (entries.length > 0) return true;
    } catch {
      // ignore
    }
  }
  return false;
}
