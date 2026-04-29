import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_CONFIG_PATH, ensureManifestHome } from "../lib/paths.js";
import { config } from "../config.js";

const thisFile = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(thisFile), "..", "..");
const MANIFEST_MCP_ENTRY = path.join(REPO_ROOT, "mcp-servers", "manifest-mcp.ts");

/**
 * Write an MCP config file Claude can consume. Contains:
 *   - atlassian: the remote MCP via `npx mcp-remote` (OAuth managed by mcp-remote)
 *   - manifest:  our in-process stdio MCP for GitLab + registry tools
 *
 * The path is stable (~/.manifest/mcp.json) so subsequent runs reuse it.
 */
export async function writeMcpConfig(): Promise<string> {
  await ensureManifestHome();
  const mcp = {
    mcpServers: {
      atlassian: {
        command: "npx",
        args: ["-y", "mcp-remote@latest", "https://mcp.atlassian.com/v1/sse"],
      },
      manifest: {
        command: "npx",
        args: ["-y", "tsx", MANIFEST_MCP_ENTRY],
        env: {
          GITLAB_TOKEN: config.gitlab.token,
          GITLAB_BASE_URL: config.gitlab.baseUrl,
        },
      },
    },
  };
  await writeFile(MCP_CONFIG_PATH, JSON.stringify(mcp, null, 2));
  return MCP_CONFIG_PATH;
}
