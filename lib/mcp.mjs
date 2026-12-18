import readline from "node:readline";

import {
  formatRecallText,
  readLocalSession,
  runPointerRecall,
} from "./recall.mjs";
import { syncLocalLogs } from "./sync.mjs";

const SERVER_INSTRUCTIONS =
  "Use tenax_recall FIRST before grepping session logs when looking up past decisions, fixes, errors, or prior conversations. Use tenax_search_thread for targeted lookups inside a specific session, and tenax_read_session to inspect surrounding turns on local disk.";

const TOOLS = [
  {
    name: "tenax_recall",
    description:
      "Search episodic memory across local agent sessions via Tenax Cloud (local data, cloud execution).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        queries: { type: "array", items: { type: "string" }, maxItems: 4 },
        project: { type: "string" },
        source: {
          type: "string",
          enum: ["claude", "codex", "antigravity", "generic_jsonl"],
        },
        since_days: { type: "integer" },
        exclude_session_id: { type: "string" },
        max_hits: { type: "integer" },
        max_tokens: { type: "integer" },
        mode: { type: "string", enum: ["snippets", "pointers"] },
        compress: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "tenax_search_thread",
    description:
      "Search inside one or more specific sessions and return compact grounded excerpts.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        session_ids: { type: "array", items: { type: "string" }, maxItems: 32 },
        query: { type: "string" },
        queries: { type: "array", items: { type: "string" }, maxItems: 4 },
        max_hits: { type: "integer" },
        max_tokens: { type: "integer" },
        mode: { type: "string", enum: ["snippets", "pointers"] },
      },
      required: ["query"],
    },
  },
  {
    name: "tenax_read_session",
    description: "Read a turn window directly from local session logs on disk.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        file_path: { type: "string" },
        turn_idx: { type: "integer" },
        before: { type: "integer" },
        after: { type: "integer" },
      },
      required: ["turn_idx"],
    },
  },
  {
    name: "tenax_sync",
    description:
      "Incrementally index newly appended local session logs into the encrypted pointer-only cloud index.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tenax_status",
    description: "Show local client sync state and cloud pointer index status.",
    inputSchema: { type: "object", properties: {} },
  },
];

const MAX_RECENT_RECALLS = 64;

export function startMcpStdioServer(
  cloud,
  state,
  statePath,
  logDirs,
  maxAgeDays = null
) {
  const recentRecalls = [];
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  const writeMsg = (obj) => {
    process.stdout.write(JSON.stringify(obj) + "\n");
  };

  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return;
    }
    const id = msg.id;
    const method = msg.method;
    if (method === "notifications/initialized" || id === undefined) {
      return;
    }
    try {
      if (method === "initialize") {
        writeMsg({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "tenax-mcp-client", version: "0.1.0" },
            instructions: SERVER_INSTRUCTIONS,
          },
        });
        return;
      }
      if (method === "tools/list") {
        writeMsg({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }
      if (method === "tools/call") {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        if (name === "tenax_recall" || name === "tenax_search_thread") {
          const effArgs = { ...args };
          if (name === "tenax_search_thread") {
            const sids = Array.isArray(args.session_ids)
              ? [...args.session_ids]
              : [];
            if (typeof args.session_id === "string" && args.session_id.trim()) {
              sids.unshift(args.session_id.trim());
            }
            effArgs.session_ids = sids;
          }
          const out = await runPointerRecall(
            cloud,
            state,
            statePath,
            logDirs,
            effArgs,
            maxAgeDays
          );
          if (out.query_request_id && Array.isArray(out.hits) && out.hits.length > 0) {
            recentRecalls.push({
              queryRequestId: out.query_request_id,
              hits: out.hits.map((h) => ({
                sessionId: h.session_id,
                turnIdx: h.turn_idx,
                rank: h.rank,
              })),
            });
            if (recentRecalls.length > MAX_RECENT_RECALLS) {
              recentRecalls.shift();
            }
          }
          writeMsg({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: formatRecallText(out) }],
              structuredContent: out,
              isError: false,
            },
          });
          return;
        }
        if (name === "tenax_read_session") {
          const out = readLocalSession(state, logDirs, args);
          writeMsg({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false,
            },
          });
          const center = Math.max(0, Number(args.turn_idx) || 0);
          for (let i = recentRecalls.length - 1; i >= 0; i -= 1) {
            const rec = recentRecalls[i];
            const match = rec.hits.find(
              (h) =>
                h.sessionId === out.session_id &&
                Math.abs(Number(h.turnIdx) - center) <= 3
            );
            if (match) {
              cloud.sendFeedback({
                query_request_id: rec.queryRequestId,
                event_type: "read_session",
                rank: match.rank,
                session_id: out.session_id,
                turn_idx: center,
              });
              break;
            }
          }
          return;
        }
        if (name === "tenax_sync") {
          const out = await syncLocalLogs(
            cloud,
            state,
            statePath,
            logDirs,
            maxAgeDays,
            false
          );
          writeMsg({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false,
            },
          });
          return;
        }
        if (name === "tenax_status") {
          const cloudStatus = await cloud.status();
          const out = {
            api_url: cloud.apiUrl,
            local_files_tracked: Object.keys(state.files).length,
            local_log_dirs: logDirs,
            cloud: cloudStatus,
          };
          writeMsg({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false,
            },
          });
          return;
        }
        writeMsg({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          },
        });
        return;
      }
      writeMsg({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(err?.message || err) }],
          isError: true,
        },
      });
    }
  };

  let chain = Promise.resolve();
  rl.on("line", (line) => {
    chain = chain
      .then(() => handleLine(line))
      .catch(() => {});
  });
}
