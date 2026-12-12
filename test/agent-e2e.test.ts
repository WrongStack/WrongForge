/**
 * End-to-end (offline) agent test: with a fake Anthropic SSE server, run the
 * full loop — oauthFetch header injection -> streamText -> tool_use ->
 * local tool execution -> tool_result sent back -> final text response.
 *
 *   npx tsx test/agent-e2e.test.ts
 */

import * as http from "node:http";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import type { AgentMessage } from "../src/messages.js";
import { ClaudeOAuth } from "../src/oauth.js";
import { createClaudeClient } from "../src/provider.js";
import { runAgentTurn, DEFAULT_MODEL } from "../src/agent.js";
import { dynamicTool } from "../src/tool.js";

/** crypto.randomUUID() shape — the client request id Claude Code sends (F3201). */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Writes one SSE event. */
function sse(res: http.ServerResponse, obj: unknown): void {
  res.write(`event: ${String((obj as any).type)}\ndata: ${JSON.stringify(obj)}\n\n`);
}

function toolUseResponse(res: http.ServerResponse): void {
  const msg = {
    id: "msg_tool",
    type: "message",
    role: "assistant",
    model: DEFAULT_MODEL,
    content: [],
    stop_reason: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  };
  sse(res, { type: "message_start", message: msg });
  sse(res, {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_01", name: "ls", input: {} },
  });
  sse(res, {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: '{"path":".' + '"' + "}" },
  });
  sse(res, { type: "content_block_stop", index: 0 });
  sse(res, {
    type: "message_delta",
    delta: { stop_reason: "tool_use" },
    usage: { output_tokens: 15 },
  });
  sse(res, { type: "message_stop" });
  res.end();
}

function textResponse(res: http.ServerResponse): void {
  const msg = {
    id: "msg_text",
    type: "message",
    role: "assistant",
    model: DEFAULT_MODEL,
    content: [],
    stop_reason: null,
    usage: { input_tokens: 20, output_tokens: 1 },
  };
  sse(res, { type: "message_start", message: msg });
  sse(res, {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  sse(res, {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "The directory contains 3 files: a.ts, b.ts, c.ts." },
  });
  sse(res, { type: "content_block_stop", index: 0 });
  sse(res, {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 12 },
  });
  sse(res, { type: "message_stop" });
  res.end();
}

function main(): Promise<void> {
  return new Promise((resolve, reject) => {
    const messagesRequests: {
      headers: http.IncomingHttpHeaders;
      body: any;
    }[] = [];
    let tokenCalls = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");

        if (req.url === "/v1/oauth/token") {
          tokenCalls++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "at-e2e",
              refresh_token: "rt-e2e",
              expires_in: 3600,
              scope: "user:inference user:profile",
            }),
          );
          return;
        }

        if (req.url?.startsWith("/v1/messages")) {
          const parsed = JSON.parse(bodyText);
          messagesRequests.push({ headers: req.headers, body: parsed });
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
          });
          // 1st request -> tool_use; 2nd request (contains tool_result) -> text
          if (messagesRequests.length === 1) toolUseResponse(res);
          else textResponse(res);
          return;
        }

        res.writeHead(404).end();
      });
    });

    server.listen(0, "127.0.0.1", async () => {
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const base = `http://127.0.0.1:${port}`;
        process.env.ANTHROPIC_TOKEN_URL = `${base}/v1/oauth/token`;
        process.env.ANTHROPIC_BASE_URL = `${base}/v1`;
        process.env.CLAUDE_OAUTH_CLIENT_ID = "test-client-id";

        // temp store under the OS temp dir, removed on exit (pass or fail)
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wrongminiagent-e2e-"));
        process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
        const oauth = new ClaudeOAuth(path.join(tmp, "tokens.json"));
        // exchange directly against the fake endpoint (skips the login flow)
        await oauth.exchangeCode(
          "code-e2e",
          "verifier-e2e",
          "https://console.anthropic.com/oauth/code/callback",
          "user:inference user:profile",
        );

        const provider = createClaudeClient(oauth);
        const history: AgentMessage[] = [
          { role: "user", content: "What is in this directory?" },
        ];
        // a gateway-style tool whose schema the API refuses verbatim
        // (top-level anyOf) — the agent must flatten it before sending
        const unionTool = dynamicTool({
          description: "union-shaped tool from an orchestrator",
          inputSchema: {
            anyOf: [
              { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] },
              { type: "object", properties: { path: { type: "string" } } },
            ],
          },
          execute: async () => ({ ok: true }),
        });
        const result = await runAgentTurn(provider, DEFAULT_MODEL, history, undefined, undefined, undefined, undefined, undefined, {
          union_tool: unionTool,
        });

        // --- assertions ---
        const assert = (cond: boolean, label: string) => {
          if (!cond) throw new Error(`assertion failed: ${label}`);
        };

        assert(messagesRequests.length === 2, "two LLM steps (tool + final)");
        assert(tokenCalls === 1, "token fetched once");
        // F3201: Claude Code mints a client request id per /v1/messages
        // attempt, so two steps of one turn never share one
        assert(
          new Set(messagesRequests.map((r) => r.headers["x-client-request-id"])).size === messagesRequests.length,
          "x-client-request-id differs per request (F3201)",
        );
        assert(messagesRequests[0].body.output_config?.effort === "high", "default effort (high) is sent on the agent path");
        const apiToolDefs = messagesRequests[0].body.tools as Array<{ name: string; input_schema: Record<string, unknown> }>;
        const uni = apiToolDefs.find((t) => t.name === "union_tool");
        assert(
          uni !== undefined && uni.input_schema.type === "object" && !("anyOf" in uni.input_schema) &&
            (uni.input_schema.properties as Record<string, unknown>).mode !== undefined &&
            (uni.input_schema.properties as Record<string, unknown>).path !== undefined,
          "a top-level anyOf tool schema is flattened into an object union for the API",
        );

        for (const [i, r] of messagesRequests.entries()) {
          assert(
            r.headers["authorization"] === "Bearer at-e2e",
            `request ${i + 1}: Bearer injected`,
          );
          assert(
            String(r.headers["anthropic-beta"]).includes("oauth-2025-04-20"),
            `request ${i + 1}: oauth beta header`,
          );
          assert(
            !r.headers["x-api-key"],
            `request ${i + 1}: no x-api-key`,
          );
          const sys = r.body.system;
          const sysText =
            typeof sys === "string"
              ? sys
              : Array.isArray(sys)
                ? sys.map((b: any) => b?.text ?? "").join("")
                : "";
          assert(sysText.length > 50, `request ${i + 1}: system prompt sent`);
          assert(
            Array.isArray(sys) &&
              typeof sys[0]?.text === "string" &&
              sys[0].text.startsWith("x-anthropic-billing-header:") &&
              /cc_version=2\.1\.300\.bc2; cc_entrypoint=sdk-cli; cch=00000;$/.test(sys[0].text) &&
              sys[1]?.text?.startsWith("You are a Claude agent"),
            `request ${i + 1}: Claude Code system marker is the first system block (direct-to-Anthropic shape, F3201)`,
          );
          assert(
            UUID_V4.test(String(r.headers["x-client-request-id"] ?? "")),
            `request ${i + 1}: x-client-request-id is a UUID v4 (F3201)`,
          );
          const toolNames = (r.body.tools ?? []).map((t: any) => t.name);
          assert(
            [
              "bash",
              "read",
              "write",
              "edit",
              "ls",
              "glob",
              "grep",
              "web_fetch",
              "todo_read",
              "todo_write",
            ].every((n) => toolNames.includes(n)),
            `request ${i + 1}: all 10 tool definitions sent`,
          );
        }

        const second = messagesRequests[1].body.messages as any[];
        const toolResult = JSON.stringify(second);
        assert(
          toolResult.includes("tool_result") && toolResult.includes("toolu_01"),
          "2nd request contains the tool_result",
        );

        assert(result.toolCalls === 1, "one tool call happened");
        assert(history.length >= 4, "assistant+tool messages appended to history");

        server.close();
        console.log("AGENT E2E PASSED ✓ (OAuth headers + tool loop + SSE)");
        resolve();
      } catch (e) {
        server.close();
        reject(e);
      }
    });
  });
}

/**
 * A single oversized tool result must not reach the model untouched: the
 * per-result cap (ContextGuard.maxToolResultChars) clips it right after
 * runTool returns, before it is ever pushed to history — see
 * compaction.ts's file header, defense #1 (re/notes/findings.md §context
 * overflow investigation). Isolated server/session so it doesn't share
 * state with main()'s.
 */
function testOversizedToolResultIsCapped(): Promise<void> {
  return new Promise((resolve, reject) => {
    const messagesRequests: { body: any }[] = [];

    function bigToolUseResponse(res: http.ServerResponse): void {
      const msg = {
        id: "msg_big_tool", type: "message", role: "assistant", model: DEFAULT_MODEL,
        content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 },
      };
      sse(res, { type: "message_start", message: msg });
      sse(res, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_big", name: "big_tool", input: {} } });
      sse(res, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } });
      sse(res, { type: "content_block_stop", index: 0 });
      sse(res, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
      sse(res, { type: "message_stop" });
      res.end();
    }

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/v1/oauth/token") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "at-cap", refresh_token: "rt-cap", expires_in: 3600, scope: "user:inference user:profile" }));
          return;
        }
        if (req.url?.startsWith("/v1/messages")) {
          messagesRequests.push({ body: JSON.parse(bodyText) });
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          if (messagesRequests.length === 1) bigToolUseResponse(res);
          else textResponse(res);
          return;
        }
        res.writeHead(404).end();
      });
    });

    server.listen(0, "127.0.0.1", async () => {
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const base = `http://127.0.0.1:${port}`;
        process.env.ANTHROPIC_TOKEN_URL = `${base}/v1/oauth/token`;
        process.env.ANTHROPIC_BASE_URL = `${base}/v1`;
        process.env.CLAUDE_OAUTH_CLIENT_ID = "test-client-id";

        const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "wrongforge-e2e-cap-"));
        process.on("exit", () => fs.rmSync(tmp2, { recursive: true, force: true }));
        const oauth = new ClaudeOAuth(path.join(tmp2, "tokens.json"));
        await oauth.exchangeCode("code-cap", "verifier-cap", "https://console.anthropic.com/oauth/code/callback", "user:inference user:profile");
        const provider = createClaudeClient(oauth);

        const ORIGINAL_CHARS = 50_000;
        const bigTool = dynamicTool({
          description: "returns an oversized result on purpose",
          inputSchema: {},
          execute: async () => "y".repeat(ORIGINAL_CHARS),
        });

        const events: { type: string; original_chars?: number }[] = [];
        const history: AgentMessage[] = [{ role: "user", content: "call the big tool" }];
        const result = await runAgentTurn(
          provider, DEFAULT_MODEL, history, undefined, undefined,
          (e) => events.push(e as { type: string; original_chars?: number }),
          undefined,
          { clearAt: 1_000_000, keepToolResults: 8, maxToolResultChars: 1_000 },
          { big_tool: bigTool },
        );

        const assert = (cond: boolean, label: string) => {
          if (!cond) throw new Error(`assertion failed: ${label}`);
        };
        assert(messagesRequests.length === 2, "two LLM steps (big tool + final)");
        const sentToolResult = JSON.stringify(messagesRequests[1].body.messages);
        assert(!sentToolResult.includes("y".repeat(ORIGINAL_CHARS)), "the oversized result was NOT sent verbatim");
        assert(sentToolResult.length < ORIGINAL_CHARS, "the request body is far smaller than the original result");
        const truncatedEvent = events.find((e) => e.type === "tool_output_truncated");
        assert(truncatedEvent?.original_chars === ORIGINAL_CHARS, "a tool_output_truncated event reports the real original size");
        assert(result.finishReason === "end_turn", "the turn still completes normally after the cap");

        server.close();
        console.log("AGENT E2E (TOOL OUTPUT CAP) PASSED ✓ (oversized result clipped before reaching the model)");
        resolve();
      } catch (e) {
        server.close();
        reject(e);
      }
    });
  });
}

main()
  .then(testOversizedToolResultIsCapped)
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
