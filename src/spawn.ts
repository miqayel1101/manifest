import { spawn } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import pc from "picocolors";
import { config } from "./config.js";
import { SPAWN_LOG_DIR, ensureManifestHome } from "./lib/paths.js";

export type ModelChoice = "sonnet" | "opus" | "haiku";

export interface IClaudeSpawnOptions {
  model: ModelChoice;
  maxTurns: number;
  allowedTools: string[];
  mcpConfigPath: string;
  systemPrompt: string;
  cwd?: string;
  timeoutMs?: number;
  logTag: string;
}

export interface IClaudeAgentResult {
  result: string;
  sessionId: string;
  costCents: number;
  durationSeconds: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Spawn a Claude CLI agent. Writes stdout/stderr to per-run log files under
 * ~/.manifest/logs/ and parses the stream-json result event at the end.
 *
 * Inactivity watchdog kills the process if no output arrives for 5 minutes —
 * protects against frozen subprocesses (e.g. after network hiccups).
 */
export async function spawnClaude(
  prompt: string,
  options: IClaudeSpawnOptions,
): Promise<IClaudeAgentResult> {
  await ensureManifestHome();

  const args: string[] = [
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--model",
    options.model,
    "--max-turns",
    String(options.maxTurns),
    "--append-system-prompt",
    options.systemPrompt,
    "--mcp-config",
    options.mcpConfigPath,
    "--permission-mode",
    "bypassPermissions",
  ];

  if (options.allowedTools.length > 0) {
    args.push("--allowedTools", options.allowedTools.join(","));
  }

  args.push("--", prompt);

  const timestamp = new Date().toISOString();
  await appendSpawnLog(
    `[${timestamp}] START  tag=${options.logTag} model=${options.model} turns=${options.maxTurns} tools=[${options.allowedTools.join(",") || "none"}]`,
  );

  const toolsSummary = options.allowedTools.length > 0 ? options.allowedTools.join(",") : "none";
  console.log(
    pc.dim(
      `  [spawn] claude --model ${options.model} --max-turns ${options.maxTurns} (tools: ${toolsSummary})`,
    ),
  );

  return new Promise<IClaudeAgentResult>((resolve, reject) => {
    const child = spawn("claude", args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let lastActivity = Date.now();

    const totalTimeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
    const totalTimer = setTimeout(() => {
      console.warn(pc.yellow(`\n  [spawn] ⏰ total timeout — killing`));
      child.kill("SIGTERM");
    }, totalTimeoutMs);

    const INACTIVITY_LIMIT_MS = 5 * 60 * 1000;
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity > INACTIVITY_LIMIT_MS) {
        console.warn(pc.yellow(`\n  [spawn] 🐕 no output for 5min — killing stuck agent`));
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already dead */
          }
        }, 5000);
      }
    }, 30_000);

    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let frame = 0;
    let elapsed = 0;
    const spinner = setInterval(() => {
      elapsed++;
      if (!config.debug) {
        process.stdout.write(`\r  ${pc.cyan(frames[frame])} ${pc.dim(`working... ${elapsed}s`)}`);
        frame = (frame + 1) % frames.length;
      }
    }, 1000);
    const stopSpinner = () => {
      clearInterval(spinner);
      if (!config.debug) process.stdout.write("\r" + " ".repeat(40) + "\r");
    };

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      lastActivity = Date.now();
      if (config.debug) {
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            formatDebugEvent(ev);
          } catch {
            /* not JSON */
          }
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      lastActivity = Date.now();
    });

    child.on("close", async (code) => {
      clearTimeout(totalTimer);
      clearInterval(watchdog);
      stopSpinner();

      await saveLogs(options.logTag, stdout, stderr);

      if (stderr.trim()) {
        const filtered = stderr.replace(/Warning: no stdin.*\n?/g, "").trim();
        if (filtered) console.warn(pc.yellow(`  [spawn][stderr]: ${filtered.slice(0, 300)}`));
      }

      try {
        const result = parseStreamResult(stdout);
        const duration = result.durationSeconds.toFixed(1);
        console.log(
          `  ${pc.green("✓")} ${pc.bold(options.logTag)} ${pc.dim(`done in ${duration}s (${result.costCents}¢)`)}`,
        );
        await appendSpawnLog(
          `[${timestamp}] DONE   tag=${options.logTag} duration=${duration}s cost=${result.costCents}¢`,
        );
        resolve(result);
      } catch (parseErr) {
        const errMsg = stderr.slice(0, 500) || `exit code ${code}`;
        console.error(pc.red(`  [spawn] ✗ ${options.logTag} failed (exit ${code})`));
        await appendSpawnLog(
          `[${timestamp}] FAIL   tag=${options.logTag} code=${code} error=${errMsg.slice(0, 200)}`,
        );
        reject(
          new Error(
            `Agent ${options.logTag} failed (exit ${code}, logs: ~/.manifest/logs/${options.logTag}.*): ${String(parseErr)}`,
          ),
        );
      }
    });

    child.on("error", async (err) => {
      clearTimeout(totalTimer);
      clearInterval(watchdog);
      stopSpinner();
      await appendSpawnLog(`[${timestamp}] FAIL   tag=${options.logTag} error=${err.message}`);
      reject(new Error(`Failed to spawn claude: ${err.message}`));
    });
  });
}

async function appendSpawnLog(entry: string): Promise<void> {
  try {
    await appendFile(path.join(SPAWN_LOG_DIR, "spawn.log"), entry + "\n");
  } catch {
    /* non-fatal */
  }
}

async function saveLogs(tag: string, stdout: string, stderr: string): Promise<void> {
  try {
    await mkdir(SPAWN_LOG_DIR, { recursive: true });
    const base = path.join(SPAWN_LOG_DIR, tag.replace(/\//g, "_"));
    if (stdout) await writeFile(`${base}.stdout.log`, stdout);
    if (stderr) await writeFile(`${base}.stderr.log`, stderr);
  } catch {
    /* non-fatal */
  }
}

function parseStreamResult(stdout: string): IClaudeAgentResult {
  const lines = stdout.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const ev = JSON.parse(lines[i]);
      if (ev.type !== "result") continue;
      let result: string = ev.result ?? "";
      if (!result) result = salvageTextFromStream(stdout);
      return {
        result,
        sessionId: ev.session_id ?? "",
        costCents: Math.round((ev.total_cost_usd ?? 0) * 100),
        durationSeconds: (ev.duration_ms ?? 0) / 1000,
        inputTokens: ev.usage?.input_tokens ?? 0,
        outputTokens: ev.usage?.output_tokens ?? 0,
      };
    } catch {
      /* skip */
    }
  }
  throw new Error("No result event in stream output");
}

function salvageTextFromStream(stdout: string): string {
  const chunks: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "assistant" && ev.message?.content) {
        for (const block of ev.message.content) {
          if (block.type === "text" && typeof block.text === "string") chunks.push(block.text);
        }
      }
    } catch {
      /* skip */
    }
  }
  return chunks.join("\n\n");
}

function formatDebugEvent(ev: Record<string, unknown>): void {
  if (ev.type === "assistant") {
    const msg = ev.message as Record<string, unknown> | undefined;
    const content = msg?.content as Array<Record<string, unknown>> | undefined;
    if (!content) return;
    for (const block of content) {
      if (block.type === "tool_use") {
        const name = block.name as string;
        const input = block.input as Record<string, unknown> | undefined;
        const preview = input ? JSON.stringify(input).slice(0, 120) : "";
        console.log(`  [debug] → ${name} ${preview}`);
      } else if (block.type === "text") {
        const text = (block.text as string)?.slice(0, 140);
        if (text?.trim()) console.log(`  [debug] 💬 ${text.replace(/\n/g, " ")}`);
      }
    }
  } else if (ev.type === "result") {
    const dur = ((ev.duration_ms as number) ?? 0) / 1000;
    const cost = ev.total_cost_usd as number | undefined;
    console.log(`  [debug] result: ${dur.toFixed(1)}s $${(cost ?? 0).toFixed(4)}`);
  }
}

/**
 * Extract the last fenced ```json block from the agent's final text,
 * or parse the final text as JSON if it's a bare JSON object.
 * Throws if neither works.
 */
export function extractJsonFromResult<T>(text: string): T {
  const trimmed = text.trim();
  const fence = /```json\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  let last: string | null = null;
  while ((match = fence.exec(trimmed)) !== null) {
    last = match[1];
  }
  const candidate = last ?? trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch (err) {
    throw new Error(
      `Agent did not return valid JSON. First 200 chars: ${candidate.slice(0, 200)}`,
    );
  }
}
