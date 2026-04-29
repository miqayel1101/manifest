import "dotenv/config";
import {
  SHARED_GITLAB_BASE_URL,
  SHARED_JIRA_BASE_URL,
  SHARED_TELEGRAM_BOT_TOKEN,
} from "./lib/notifications-config.js";
import { loadRegistrationSync } from "./lib/telegram-registration.js";

function optionalEnv(key: string, fallback = ""): string {
  return process.env[key] ?? fallback;
}

export const config = {
  gitlab: {
    baseUrl: optionalEnv("GITLAB_BASE_URL", SHARED_GITLAB_BASE_URL).replace(/\/$/, ""),
    token: optionalEnv("GITLAB_TOKEN"),
    get enabled(): boolean {
      return !!this.token;
    },
  },
  telegram: {
    botToken: optionalEnv("TELEGRAM_BOT_TOKEN", SHARED_TELEGRAM_BOT_TOKEN),
    get chatId(): string {
      const override = optionalEnv("TELEGRAM_CHAT_ID").replace(/^:/, "");
      if (override) return override;
      return loadRegistrationSync()?.chatId ?? "";
    },
    get enabled(): boolean {
      return !!(this.botToken && this.chatId);
    },
  },
  jira: {
    baseUrl: optionalEnv("JIRA_BASE_URL", SHARED_JIRA_BASE_URL).replace(/\/$/, ""),
  },
  debug: !!process.env.MANIFEST_DEBUG,
};

export type Config = typeof config;
