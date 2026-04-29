import { readFile, writeFile, chmod } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pc from "picocolors";
import { TELEGRAM_REG_PATH, ensureManifestHome } from "./paths.js";

export interface ITelegramRegistration {
  chatId: string;
  username: string;
  registeredAt: string;
}

export function loadRegistrationSync(): ITelegramRegistration | null {
  try {
    const text = readFileSync(TELEGRAM_REG_PATH, "utf8");
    const parsed = JSON.parse(text) as ITelegramRegistration;
    if (!parsed.chatId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function loadRegistration(): Promise<ITelegramRegistration | null> {
  try {
    const text = await readFile(TELEGRAM_REG_PATH, "utf8");
    const parsed = JSON.parse(text) as ITelegramRegistration;
    if (!parsed.chatId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveRegistration(reg: ITelegramRegistration): Promise<void> {
  await ensureManifestHome();
  await writeFile(TELEGRAM_REG_PATH, JSON.stringify(reg, null, 2));
  try {
    await chmod(TELEGRAM_REG_PATH, 0o600);
  } catch {
    /* chmod may fail on Windows; non-fatal */
  }
}

interface TgUpdate {
  update_id: number;
  message?: {
    text?: string;
    chat: { id: number; type: string };
    from?: { username?: string; id: number };
  };
}

interface TgBot {
  username: string;
}

export async function getBotInfo(
  token: string,
): Promise<{ ok: true; bot: TgBot } | { ok: false; error: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = (await res.json()) as { ok: boolean; result?: TgBot; description?: string };
    if (!data.ok || !data.result?.username) {
      return { ok: false, error: data.description ?? "invalid token" };
    }
    return { ok: true, bot: data.result };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Walk the user through a /start registration flow:
 * 1. Generate a random nonce.
 * 2. Print a deep link `https://t.me/<bot>?start=<nonce>`.
 * 3. Long-poll getUpdates looking for `/start <nonce>` from a private chat.
 * 4. Save the chat id locally.
 *
 * Timeout defaults to 90s total. Cancelling (Ctrl+C) leaves no state behind.
 */
export async function runTelegramRegistration(
  botToken: string,
  opts: { totalTimeoutMs?: number } = {},
): Promise<ITelegramRegistration> {
  const totalTimeoutMs = opts.totalTimeoutMs ?? 90_000;

  const info = await getBotInfo(botToken);
  if (!info.ok) {
    throw new Error(`Could not reach bot: ${info.error}`);
  }
  const botUsername = info.bot.username;
  const nonce = randomBytes(6).toString("hex");
  const deepLink = `https://t.me/${botUsername}?start=${nonce}`;

  console.log(`\n${pc.bold("Register for Telegram notifications")}`);
  console.log(`  1. Open: ${pc.cyan(deepLink)}`);
  console.log(`  2. Press the ${pc.bold("Start")} button in Telegram`);
  console.log(pc.dim(`     (or send: /start ${nonce})`));
  console.log(pc.dim(`\nWaiting up to ${Math.round(totalTimeoutMs / 1000)}s…`));

  const deadline = Date.now() + totalTimeoutMs;
  let offset = 0;

  while (Date.now() < deadline) {
    const remaining = Math.max(1, Math.floor((deadline - Date.now()) / 1000));
    const pollTimeout = Math.min(30, remaining);
    const url = `https://api.telegram.org/bot${botToken}/getUpdates?timeout=${pollTimeout}&offset=${offset}`;

    let data: { ok: boolean; result?: TgUpdate[] };
    try {
      const res = await fetch(url);
      data = (await res.json()) as { ok: boolean; result?: TgUpdate[] };
    } catch {
      continue;
    }
    if (!data.ok || !data.result) continue;

    for (const u of data.result) {
      offset = Math.max(offset, u.update_id + 1);
      const msg = u.message;
      if (!msg?.text) continue;
      if (msg.chat.type !== "private") continue;
      const expected = `/start ${nonce}`;
      if (msg.text.trim() !== expected) continue;

      const reg: ITelegramRegistration = {
        chatId: String(msg.chat.id),
        username: msg.from?.username ?? "",
        registeredAt: new Date().toISOString(),
      };
      await saveRegistration(reg);
      console.log(
        pc.green(
          `\n✓ Registered${reg.username ? ` as @${reg.username}` : ""} (chat_id ${reg.chatId})`,
        ),
      );
      console.log(pc.dim(`  Saved to ${TELEGRAM_REG_PATH}`));
      return reg;
    }
  }

  throw new Error(`Timed out waiting for /start ${nonce} — try again.`);
}
