export function printHelp(): void {
  console.log(`
Manifest — release orchestrator

Usage:
  manifest auth                                       Set up authentication (claude + Atlassian + Telegram DM)
  manifest auth telegram                              Register for Telegram DM notifications only
                                                      (open the bot, press Start, get your chat saved)
  manifest release <EPIC-KEY> [--group=BE|BO_FE|FE]   Plan and execute a release from a Jira Epic
                                                      If --group is omitted, you'll be prompted.
  manifest release <EPIC-KEY> --dry-run               Plan only, do not execute
  manifest notes <EPIC-KEY> [--group=BE|BO_FE|FE]     Re-run release-notes against the most recent
                                                      successful run. Posts a new Jira comment and
                                                      sends the notes to Telegram. Skips readiness /
                                                      planner / executor — reads the audit log.
  manifest help                                       Show this help

Examples:
  manifest release GEN-4235 --group=BE
  manifest release GEN-4235                       (prompts for group)
  manifest release BRA-605 --group=FE --dry-run
  manifest notes GEN-4235 --group=BE              (add notes to a run you already shipped)
  manifest auth telegram                          (register for notifications)

Environment (.env):
  GITLAB_TOKEN           Required. Shared bot token for branch + MR operations.
  GITLAB_BASE_URL        Default: https://gitlab.com
  TELEGRAM_BOT_TOKEN     Personal override only. By default the shared bot
                         from src/lib/notifications-config.ts posts to every
                         user's DM — don't set this unless you're testing
                         against a personal bot.
  TELEGRAM_CHAT_ID       Personal override only. Normally your chat id is
                         saved to ~/.manifest/telegram.json after you run
                         'manifest auth telegram' and press Start on the bot.
  JIRA_BASE_URL          Optional override. Defaults to SHARED_JIRA_BASE_URL
                         in src/lib/notifications-config.ts — used to build
                         clickable ticket links in Telegram messages.

Auth:
  Claude CLI             Install via https://claude.ai/install.sh, then 'claude login'.
  Atlassian MCP          Run 'manifest auth' — OAuth flow via npx mcp-remote.
`);
}
