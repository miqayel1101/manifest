import { spawn } from "node:child_process";
import path from "node:path";
import pc from "picocolors";
import { checkAuth } from "../lib/auth-check.js";
import { writeMcpConfig } from "../mcp/build-mcp-config.js";
import { config as appConfig } from "../config.js";
import {
  ask,
  createRl,
  fileExists,
  getEnvValue,
  readEnvFile,
  setEnvVar,
  writeEnvFile,
  type Rl,
} from "../lib/env-file.js";
import {
  getBotInfo,
  loadRegistration,
  runTelegramRegistration,
} from "../lib/telegram-registration.js";

const ENV_PATH = path.resolve(process.cwd(), ".env");
const ENV_EXAMPLE_PATH = path.resolve(process.cwd(), ".env.example");

/**
 * Interactive auth setup — mirrors cortex/awake.ts:
 *   1. Ensure .env exists (seed from .env.example).
 *   2. Check claude CLI installed + logged in.
 *   3. Capture GitLab token (prompt + verify via GitLab /user API).
 *   4. Connect Atlassian MCP via `npx mcp-remote` OAuth.
 *   5. Telegram bot (optional) — prompt for token, verify via getMe,
 *      auto-detect chat ID via getUpdates.
 *   6. Write ~/.manifest/mcp.json.
 */
export async function runAuth(args: string[] = []): Promise<void> {
  // Subcommand: `manifest auth telegram` — only register for Telegram DMs,
  // skip claude / gitlab / atlassian setup.
  if (args[0] === "telegram") {
    await ensureEnvFile();
    await setupTelegram();
    return;
  }

  console.log("Manifest — auth setup\n");

  await ensureEnvFile();

  const rl = createRl();
  try {
    // 1. Claude CLI
    const status = await checkAuth();
    if (!status.claudeInstalled) {
      console.log("✗ claude CLI not on PATH");
      console.log("  Install: curl -fsSL https://claude.ai/install.sh | bash");
      console.log("  Then: claude login");
      console.log("  Then re-run: manifest auth\n");
      return;
    }
    console.log("✓ claude CLI installed");

    if (!status.claudeLoggedIn) {
      console.log("✗ claude not logged in");
      console.log("  Run: claude login");
      console.log("  Then re-run: manifest auth\n");
      return;
    }
    console.log("✓ claude logged in");

    // 2. GitLab
    await setupGitLab(rl);

    // 3. Atlassian MCP
    await setupAtlassian(status.atlassianMcpConnected);

    // 4. Telegram DM registration
    await setupTelegram();

    // 5. Write MCP config
    const mcpPath = await writeMcpConfig();
    console.log(`\n✓ wrote MCP config → ${mcpPath}`);
    console.log("\nReady. Try:");
    console.log("  manifest release GEN-4235 --dry-run");
  } finally {
    rl.close();
  }
}

async function ensureEnvFile(): Promise<void> {
  if (await fileExists(ENV_PATH)) return;
  if (await fileExists(ENV_EXAMPLE_PATH)) {
    const template = await readEnvFile(ENV_EXAMPLE_PATH);
    await writeEnvFile(ENV_PATH, template);
    console.log("✓ created .env from .env.example");
  } else {
    await writeEnvFile(ENV_PATH, "GITLAB_BASE_URL=https://gitlab.com\n");
    console.log("✓ created minimal .env");
  }
}

async function setupGitLab(rl: Rl): Promise<void> {
  let env = await readEnvFile(ENV_PATH);
  const existing = getEnvValue(env, "GITLAB_TOKEN");
  const gitlabBaseUrl = getEnvValue(env, "GITLAB_BASE_URL") || "https://gitlab.com";

  if (existing) {
    console.log(`✓ GitLab token set (${existing.slice(0, 8)}…)`);
    const verified = await verifyGitLabToken(gitlabBaseUrl, existing);
    if (verified.ok) {
      console.log(`  bot user: @${verified.username}`);
      return;
    }
    console.log("⚠ stored GitLab token failed verification — let's re-enter it");
  }

  console.log("\nGitLab — personal access token with scope: api");
  console.log(`  Generate at: ${gitlabBaseUrl}/-/user_settings/personal_access_tokens`);
  const token = await ask(rl, "GitLab token (or Enter to skip)");
  if (!token) {
    console.log("⚠ GitLab token skipped — GitLab tools will fail until set in .env");
    return;
  }

  const verified = await verifyGitLabToken(gitlabBaseUrl, token);
  if (verified.ok) {
    console.log(`✓ GitLab verified: @${verified.username}`);
  } else {
    console.log(`⚠ could not verify token: ${verified.error ?? "unknown error"} — saving anyway`);
  }

  env = setEnvVar(env, "GITLAB_TOKEN", token);
  env = setEnvVar(env, "GITLAB_BASE_URL", gitlabBaseUrl);
  await writeEnvFile(ENV_PATH, env);
  console.log("✓ GitLab credentials saved to .env");
}

async function verifyGitLabToken(
  baseUrl: string,
  token: string,
): Promise<{ ok: true; username: string } | { ok: false; error?: string }> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v4/user`, {
      headers: { "PRIVATE-TOKEN": token },
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { username?: string };
    if (!data.username) return { ok: false, error: "no username in response" };
    return { ok: true, username: data.username };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function setupAtlassian(alreadyConnected: boolean): Promise<void> {
  if (alreadyConnected) {
    console.log("✓ Atlassian MCP already connected");
    return;
  }
  console.log("\n→ Connecting Atlassian MCP (OAuth)…");
  console.log("  A browser window will open. Approve access to Jira.");
  await runMcpRemoteOnce();
  console.log("✓ Atlassian MCP connected");
}

/**
 * Invoke `npx mcp-remote <url>` long enough for it to trigger the OAuth dance
 * and cache tokens under ~/.mcp-auth/. We kill the process once it looks like
 * auth completed (watches stderr for the success line).
 */
async function runMcpRemoteOnce(): Promise<void> {
  return new Promise<void>((resolve) => {
    const child = spawn(
      "npx",
      ["-y", "mcp-remote@latest", "https://mcp.atlassian.com/v1/sse"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* already dead */
      }
      resolve();
    };
    const onData = (buf: Buffer) => {
      const text = buf.toString();
      process.stderr.write(text);
      if (/authenticated|connected|proxy.*established|listening on stdio/i.test(text)) {
        setTimeout(finish, 1500);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", finish);
    child.on("error", (err) => {
      console.error(`  mcp-remote failed: ${err.message}`);
      finish();
    });
    setTimeout(finish, 3 * 60 * 1000);
  });
}

/**
 * Per-user Telegram DM registration.
 *
 * The bot itself is shared (token lives in src/lib/notifications-config.ts),
 * so here we only need the user to click /start once — their chat_id is
 * saved to ~/.manifest/telegram.json.
 */
async function setupTelegram(): Promise<void> {
  const botToken = appConfig.telegram.botToken;
  if (!botToken) {
    console.log(
      pc.yellow(
        "\n⚠ Telegram: no bot token configured. Set SHARED_TELEGRAM_BOT_TOKEN in src/lib/notifications-config.ts.",
      ),
    );
    return;
  }

  const existing = await loadRegistration();
  if (existing) {
    console.log(
      `\n✓ Telegram already registered${existing.username ? ` as @${existing.username}` : ""} (chat_id ${existing.chatId})`,
    );
    console.log(pc.dim(`  To re-register, delete ~/.manifest/telegram.json and re-run.`));
    return;
  }

  const botInfo = await getBotInfo(botToken);
  if (!botInfo.ok) {
    console.log(pc.red(`\n✗ Telegram bot unreachable: ${botInfo.error}`));
    return;
  }

  try {
    const reg = await runTelegramRegistration(botToken);
    await sendTelegramTest(botToken, reg.chatId, botInfo.bot.username);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(pc.yellow(`\n⚠ Telegram registration skipped: ${msg}`));
    console.log(pc.dim("  Re-run later with: manifest auth telegram"));
  }
}

async function sendTelegramTest(
  token: string,
  chatId: string,
  botUsername: string,
): Promise<void> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: `<b>Manifest is configured</b>\n\nBot: @${botUsername}\nYou'll get release notes here.`,
        parse_mode: "HTML",
      }),
    });
    const data = (await res.json()) as { ok: boolean; description?: string };
    if (data.ok) console.log(pc.green("✓ test message sent to your DM"));
    else console.log(pc.yellow(`⚠ test failed: ${data.description ?? "unknown"}`));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(pc.yellow(`⚠ test failed: ${msg.slice(0, 120)}`));
  }
}
