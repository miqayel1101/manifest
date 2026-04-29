#!/usr/bin/env -S npx tsx
/**
 * Manifest MCP server — exposes GitLab operations and the service registry
 * to Claude agents spawned by `manifest release`.
 *
 * Runs over stdio. Configured in mcp.json as:
 *   "manifest": {
 *     "command": "npx",
 *     "args": ["-y", "tsx", "<path>/mcp-servers/manifest-mcp.ts"],
 *     "env": { "GITLAB_TOKEN": "...", "GITLAB_BASE_URL": "..." }
 *   }
 */
import "dotenv/config";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { SERVICES } from "../src/lib/registry.js";

const GITLAB_BASE_URL = (process.env.GITLAB_BASE_URL ?? "https://gitlab.com").replace(/\/$/, "");
const GITLAB_TOKEN = process.env.GITLAB_TOKEN ?? "";
const API = `${GITLAB_BASE_URL}/api/v4`;

if (!GITLAB_TOKEN) {
  console.error("[manifest-mcp] WARNING: GITLAB_TOKEN is not set — GitLab tools will fail.");
}

async function gitlabFetch(
  method: "GET" | "POST" | "PUT",
  path: string,
  opts: { query?: Record<string, string | number>; body?: unknown } = {},
): Promise<{ status: number; data: unknown }> {
  const url = new URL(`${API}${path}`);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, {
    method,
    headers: {
      "PRIVATE-TOKEN": GITLAB_TOKEN,
      "Content-Type": "application/json",
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

type ToolInput = Record<string, unknown>;

const TOOLS = [
  {
    name: "get_service_registry",
    description:
      "Returns the list of known services. Each entry has: name, domain, gitlabProjectId, defaultBranch. " +
      "Use this to map ticket keys / MR projects to service metadata.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_merge_requests",
    description:
      "Lists open merge requests in a GitLab project. Filter by optional source-branch substring " +
      "(useful for finding MRs tied to a Jira ticket, e.g. search='GEN-4235').",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "number", description: "GitLab project ID" },
        search: {
          type: "string",
          description: "Optional substring filter against source_branch / title",
        },
      },
      required: ["project_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_merge_request",
    description:
      "Fetches a single MR by project_id + iid. Returns title, source_branch, target_branch, state, web_url, and the author-written description. Use the description for release-notes context.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "number", description: "GitLab project ID" },
        iid: { type: "number", description: "MR iid (per-project, NOT the global id)" },
      },
      required: ["project_id", "iid"],
      additionalProperties: false,
    },
  },
  {
    name: "get_merge_request_commits",
    description:
      "Returns the commits on an MR's source branch (title + short message only — no diff). Use this for release-notes context when the MR description is sparse. Capped at 50 commits.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "number", description: "GitLab project ID" },
        iid: { type: "number", description: "MR iid (per-project, NOT the global id)" },
      },
      required: ["project_id", "iid"],
      additionalProperties: false,
    },
  },
  {
    name: "create_branch",
    description:
      "Creates a branch in a GitLab project from a ref. Idempotent — if the branch already exists, " +
      "returns { already_existed: true }. Use this for TRC branches.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "number" },
        branch: { type: "string", description: "New branch name, e.g. trc/GEN-4235-release-x" },
        ref: { type: "string", description: "Source ref, usually 'main' or 'develop'" },
      },
      required: ["project_id", "branch", "ref"],
      additionalProperties: false,
    },
  },
  {
    name: "create_merge_request",
    description:
      "Creates a new merge request. Idempotent: if an OPEN MR with the same source_branch + target_branch already exists, returns it instead of creating a duplicate. Use this to open the TRC → default-branch release MR after retargeting.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "number" },
        source_branch: { type: "string", description: "Typically the TRC branch" },
        target_branch: { type: "string", description: "Usually the project's default branch" },
        title: { type: "string" },
        description: { type: "string", description: "Optional MR description (Markdown)" },
      },
      required: ["project_id", "source_branch", "target_branch", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "retarget_merge_request",
    description:
      "Updates an MR's target branch. Returns the new target. " +
      "Only use when the MR's current target is the project's default branch — do not clobber intentional targeting.",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "number" },
        iid: { type: "number", description: "MR iid (per-project, NOT the global id)" },
        target_branch: { type: "string" },
      },
      required: ["project_id", "iid", "target_branch"],
      additionalProperties: false,
    },
  },
];

const server = new Server(
  { name: "manifest", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params as {
    name: string;
    arguments?: ToolInput;
  };

  try {
    const result = await dispatch(name, args);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: msg }) }],
    };
  }
});

async function dispatch(name: string, args: ToolInput): Promise<unknown> {
  switch (name) {
    case "get_service_registry":
      return { services: SERVICES };

    case "list_merge_requests": {
      const projectId = requireNum(args, "project_id");
      const search = typeof args.search === "string" ? args.search : undefined;
      const { status, data } = await gitlabFetch(
        "GET",
        `/projects/${projectId}/merge_requests`,
        { query: { state: "opened", per_page: 100, ...(search ? { search } : {}) } },
      );
      if (status >= 400) throw new Error(`GitLab ${status}: ${JSON.stringify(data)}`);
      const mrs = (data as Array<Record<string, unknown>>).map((m) => ({
        iid: m.iid,
        project_id: m.project_id,
        title: m.title,
        source_branch: m.source_branch,
        target_branch: m.target_branch,
        web_url: m.web_url,
        state: m.state,
      }));
      return { merge_requests: mrs };
    }

    case "get_merge_request": {
      const projectId = requireNum(args, "project_id");
      const iid = requireNum(args, "iid");
      const { status, data } = await gitlabFetch(
        "GET",
        `/projects/${projectId}/merge_requests/${iid}`,
      );
      if (status === 404) return { merge_request: null, error: "not_found" };
      if (status >= 400) throw new Error(`GitLab ${status}: ${JSON.stringify(data)}`);
      const m = data as Record<string, unknown>;
      const description = typeof m.description === "string" ? m.description : "";
      return {
        merge_request: {
          iid: m.iid,
          project_id: m.project_id,
          title: m.title,
          source_branch: m.source_branch,
          target_branch: m.target_branch,
          web_url: m.web_url,
          state: m.state,
          description: description.length > 4000 ? description.slice(0, 4000) + "…" : description,
        },
      };
    }

    case "get_merge_request_commits": {
      const projectId = requireNum(args, "project_id");
      const iid = requireNum(args, "iid");
      const { status, data } = await gitlabFetch(
        "GET",
        `/projects/${projectId}/merge_requests/${iid}/commits`,
        { query: { per_page: 50 } },
      );
      if (status === 404) return { commits: [], error: "not_found" };
      if (status >= 400) throw new Error(`GitLab ${status}: ${JSON.stringify(data)}`);
      const commits = (data as Array<Record<string, unknown>>).map((c) => ({
        short_id: c.short_id,
        title: c.title,
        author_name: c.author_name,
      }));
      return { commits };
    }

    case "create_branch": {
      const projectId = requireNum(args, "project_id");
      const branch = requireStr(args, "branch");
      const ref = requireStr(args, "ref");
      const { status, data } = await gitlabFetch(
        "POST",
        `/projects/${projectId}/repository/branches`,
        { query: { branch, ref } },
      );
      if (status === 201) {
        return { created: true, already_existed: false, branch, project_id: projectId };
      }
      const body = data as { message?: string } | null;
      if (status === 400 && typeof body?.message === "string" && /already exists/i.test(body.message)) {
        return { created: false, already_existed: true, branch, project_id: projectId };
      }
      throw new Error(`GitLab ${status}: ${JSON.stringify(data)}`);
    }

    case "create_merge_request": {
      const projectId = requireNum(args, "project_id");
      const sourceBranch = requireStr(args, "source_branch");
      const targetBranch = requireStr(args, "target_branch");
      const title = requireStr(args, "title");
      const description = typeof args.description === "string" ? args.description : "";

      // Idempotency: look for an existing open MR with the same source+target.
      const existing = await gitlabFetch(
        "GET",
        `/projects/${projectId}/merge_requests`,
        {
          query: {
            state: "opened",
            source_branch: sourceBranch,
            target_branch: targetBranch,
            per_page: 10,
          },
        },
      );
      if (existing.status < 400 && Array.isArray(existing.data) && existing.data.length > 0) {
        const m = existing.data[0] as Record<string, unknown>;
        return {
          merge_request: {
            iid: m.iid,
            project_id: m.project_id,
            title: m.title,
            source_branch: m.source_branch,
            target_branch: m.target_branch,
            web_url: m.web_url,
            state: m.state,
          },
          already_existed: true,
        };
      }

      const { status, data } = await gitlabFetch("POST", `/projects/${projectId}/merge_requests`, {
        body: {
          source_branch: sourceBranch,
          target_branch: targetBranch,
          title,
          description,
          remove_source_branch: false,
          squash: false,
        },
      });
      if (status >= 400) throw new Error(`GitLab ${status}: ${JSON.stringify(data)}`);
      const m = data as Record<string, unknown>;
      return {
        merge_request: {
          iid: m.iid,
          project_id: m.project_id,
          title: m.title,
          source_branch: m.source_branch,
          target_branch: m.target_branch,
          web_url: m.web_url,
          state: m.state,
        },
        already_existed: false,
      };
    }

    case "retarget_merge_request": {
      const projectId = requireNum(args, "project_id");
      const iid = requireNum(args, "iid");
      const targetBranch = requireStr(args, "target_branch");
      const { status, data } = await gitlabFetch(
        "PUT",
        `/projects/${projectId}/merge_requests/${iid}`,
        { body: { target_branch: targetBranch } },
      );
      if (status >= 400) throw new Error(`GitLab ${status}: ${JSON.stringify(data)}`);
      const d = data as Record<string, unknown>;
      return {
        iid: d.iid,
        project_id: d.project_id,
        target_branch: d.target_branch,
        web_url: d.web_url,
        retargeted: true,
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function requireNum(args: ToolInput, key: string): number {
  const v = args[key];
  if (typeof v !== "number") throw new Error(`Missing or non-numeric argument: ${key}`);
  return v;
}

function requireStr(args: ToolInput, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v) throw new Error(`Missing or empty argument: ${key}`);
  return v;
}

const transport = new StdioServerTransport();
await server.connect(transport);
