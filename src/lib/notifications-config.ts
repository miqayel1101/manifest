/**
 * Shared notification defaults for the whole team.
 *
 * Fill these in ONCE and commit — all users pick them up automatically so
 * nobody needs to create a personal Telegram bot.
 *
 * Security note: treat this file as a secret. It must only live in a private
 * repo. The bot token grants send access to the channel; rotate via
 * @BotFather if it ever leaks.
 *
 * Per-user override: if TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are set in the
 * user's .env, those win over these defaults (useful for testing in a
 * personal channel).
 */
export const SHARED_TELEGRAM_BOT_TOKEN = "8386716181:AAH7VkmL71J_02hXwElYn5Nrjqlae0kVVi8";

/**
 * Jira tenant base URL — used to build clickable ticket links in Telegram
 * release notes, e.g. `https://<tenant>.atlassian.net`. No trailing slash.
 * Fill in once and commit; per-user override via JIRA_BASE_URL env var.
 */
export const SHARED_JIRA_BASE_URL = "https://queen-games.atlassian.net";

/**
 * GitLab host for all Manifest operations (branch creation, MR fetch/retarget,
 * release-MR creation). Same URL for every user on the team. Per-user override
 * via GITLAB_BASE_URL env var is supported but rarely needed — the personal
 * `GITLAB_TOKEN` differs per user, not the host.
 */
export const SHARED_GITLAB_BASE_URL = "https://gitlab.platform-stage.com";
