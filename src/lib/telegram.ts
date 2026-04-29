import { config } from "../config.js";

/**
 * Post an HTML-formatted message to the configured Telegram chat.
 * No-op if TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are not set.
 * Non-fatal on errors — notification failure must not break the release flow.
 *
 * We use HTML (not Markdown) because legacy Markdown has ambiguous rules
 * around nested entities and escaping, and some clients render link URLs
 * inline as `text (url)`. HTML is strict and well-defined.
 */
export async function sendTelegram(message: string): Promise<void> {
  if (!config.telegram.enabled) {
    if (!config.telegram.botToken) {
      console.warn(
        `  [telegram] ⚠ skipped — SHARED_TELEGRAM_BOT_TOKEN not set in src/lib/notifications-config.ts`,
      );
    } else {
      console.warn(
        `  [telegram] ⚠ skipped — you're not registered for DM notifications. Run: manifest auth telegram`,
      );
    }
    return;
  }
  const { botToken, chatId } = config.telegram;
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const data = (await res.json()) as { ok: boolean; description?: string };
    if (!data.ok) {
      console.error(`  [telegram] error: ${data.description ?? "unknown"}`);
    } else {
      console.log("  [telegram] sent");
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`  [telegram] failed: ${msg}`);
  }
}

/**
 * Escape the three characters Telegram's HTML parser treats as markup
 * delimiters: `<` `>` `&`. Apply to user-controlled strings (Jira summaries,
 * MR titles, error messages, etc.) before interpolating them into a message.
 */
export function htmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
