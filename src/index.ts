import "dotenv/config";
import { runAuth } from "./commands/auth.js";
import { runNotes } from "./commands/notes.js";
import { runRelease } from "./commands/release.js";
import { printHelp } from "./commands/help.js";

const [command, ...args] = process.argv.slice(2);

async function main(): Promise<void> {
  switch (command) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      printHelp();
      return;
    case "auth":
      await runAuth(args);
      return;
    case "release":
      await runRelease(args);
      return;
    case "notes":
      await runNotes(args);
      return;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\n✗ ${msg}`);
  if (process.env.MANIFEST_DEBUG && err instanceof Error && err.stack) {
    console.error(err.stack);
  }
  process.exit(1);
});
