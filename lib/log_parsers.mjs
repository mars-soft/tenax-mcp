import path from "node:path";

const MAX_TURN_CHARS = 2400;
const WRAPPER_STRIP_TAGS = [
  "t3_code_instructions",
  "system-reminder",
  "system_message",
  "runtime_info",
  "assistant_citations",
  "additional_metadata",
  "user_settings_change",
  "context_summary",
  "environment_context",
  "tenax_memory",
  "t3_thread_context",
  "permissions_instructions",
  "collaboration_mode",
  "instructions",
];

export function stripHarnessWrappers(raw) {
  let s = String(raw || "");
  if (!s.includes("<")) {
    return s.trim();
  }
  const userReqMatch = s.match(
    /(?:^|\n)[ \t]*<user_request\b[^>]*>([\s\S]*?)<\/user_request>/i
  );
  if (userReqMatch && userReqMatch[1].trim()) {
    s = userReqMatch[1];
  }
  for (const tag of WRAPPER_STRIP_TAGS) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
    s = s.replace(re, "\n");
  }
  s = s.replace(/(?:^|\n)[ \t]*<\/?user_request\b[^>]*>/gi, "\n");
  return s.trim();
}

export function sanitizeMetaField(raw, maxLen, fallback) {
  if (typeof raw !== "string") {
    return fallback;
  }
  const clean = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
  return clean || fallback;
}

export function normalizeProject(raw) {
  if (!raw || typeof raw !== "string") {
    return "";
  }
  const clean = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, "")
    .trim()
    .replace(/[\\/]+$/, "");
  if (!clean) {
    return "";
  }
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return sanitizeMetaField(parts[parts.length - 1] || "", 64, "");
}

export function inferSourceFromPath(filePath) {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/.claude/")) {
    return "claude";
  }
  if (norm.includes("/.codex/")) {
    return "codex";
  }
  if (norm.includes("/antigravity/") || norm.includes("/brain/")) {
    return "antigravity";
  }
  return "generic_jsonl";
}

export function inferProjectFromPath(filePath) {
  const norm = filePath.replace(/\\/g, "/");
  const claudeMatch = norm.match(/\/projects\/([^/]+)\//);
  if (claudeMatch) {
    const segs = claudeMatch[1].split("-").filter(Boolean);
    return sanitizeMetaField(segs[segs.length - 1] || "", 64, "default");
  }
  return "default";
}

export function inferSessionId(filePath, source) {
  if (source === "antigravity") {
    const parts = filePath.replace(/\\/g, "/").split("/");
    for (let i = parts.length - 2; i >= Math.max(0, parts.length - 5); i -= 1) {
      if (/^[0-9a-f-]{36}$/i.test(parts[i])) {
        return parts[i];
      }
    }
  }
  return sanitizeMetaField(
    path.basename(filePath, path.extname(filePath)),
    128,
    "unknown"
  );
}

function parseTimestampSec(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.floor(ms / 1000);
    }
  }
  return 0;
}

function clipText(text) {
  const s = stripHarnessWrappers(String(text || "")).trim();
  if (!s) {
    return "";
  }
  if (s.length <= MAX_TURN_CHARS) {
    return s;
  }
  const head = Math.floor(MAX_TURN_CHARS * 0.7);
  const tail = MAX_TURN_CHARS - head - 20;
  return `${s.slice(0, head)}\n...[truncated]...\n${s.slice(-tail)}`;
}

export function extractTurnFromLine(rawLine, ctx) {
  let obj;
  try {
    obj = JSON.parse(rawLine);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") {
    return null;
  }
  if (ctx.source === "generic_jsonl") {
    if (obj.type === "USER_INPUT" || obj.type === "PLANNER_RESPONSE") {
      ctx.source = "antigravity";
    } else if (
      obj.type === "session_meta" ||
      obj.type === "response_item" ||
      obj.type === "turn_context"
    ) {
      ctx.source = "codex";
    } else if (
      (obj.type === "user" || obj.type === "assistant") &&
      obj.message
    ) {
      ctx.source = "claude";
    }
  }
  if (ctx.source === "claude") {
    if (typeof obj.sessionId === "string" && obj.sessionId) {
      ctx.sessionId = sanitizeMetaField(obj.sessionId, 128, ctx.sessionId);
    }
    if (typeof obj.cwd === "string" && obj.cwd) {
      ctx.project = normalizeProject(obj.cwd) || ctx.project;
    }
    if (obj.type !== "user" && obj.type !== "assistant") {
      return null;
    }
    const content = obj.message?.content;
    const parts = [];
    if (typeof content === "string" && content.trim()) {
      parts.push(content.trim());
    } else if (Array.isArray(content)) {
      for (const blk of content) {
        if (blk?.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
          parts.push(blk.text.trim());
        } else if (blk?.type === "tool_use") {
          parts.push(`[tool:${blk.name || "tool"}]`);
        }
      }
    }
    if (parts.length === 0) {
      return null;
    }
    return {
      speaker: obj.type,
      text: clipText(parts.join("\n")),
      ts: parseTimestampSec(obj.timestamp),
    };
  }
  if (ctx.source === "codex") {
    const pl = obj.payload;
    if (!pl || typeof pl !== "object") {
      return null;
    }
    if (obj.type === "session_meta" || obj.type === "turn_context") {
      if (obj.type === "session_meta" && typeof pl.id === "string" && !ctx.codexMeta) {
        ctx.sessionId = sanitizeMetaField(pl.id, 128, ctx.sessionId);
        ctx.codexMeta = true;
      }
      if (typeof pl.cwd === "string" && pl.cwd) {
        ctx.project = normalizeProject(pl.cwd) || ctx.project;
      }
      return null;
    }
    if (obj.type !== "response_item") {
      return null;
    }
    if (pl.type === "message" && (pl.role === "user" || pl.role === "assistant")) {
      const parts = (Array.isArray(pl.content) ? pl.content : [])
        .map((b) => (typeof b?.text === "string" ? b.text.trim() : ""))
        .filter(Boolean);
      if (parts.length === 0) {
        return null;
      }
      return {
        speaker: pl.role,
        text: clipText(parts.join("\n")),
        ts: parseTimestampSec(obj.timestamp),
      };
    }
    if (pl.type === "function_call" || pl.type === "custom_tool_call") {
      return {
        speaker: "assistant",
        text: clipText(`[tool:${pl.name || "tool"}]`),
        ts: parseTimestampSec(obj.timestamp),
      };
    }
    return null;
  }
  if (ctx.source === "antigravity") {
    if (obj.type === "USER_INPUT" && typeof obj.content === "string" && obj.content.trim()) {
      return {
        speaker: "user",
        text: clipText(obj.content),
        ts: parseTimestampSec(obj.created_at),
      };
    }
    if (obj.type === "PLANNER_RESPONSE") {
      const parts = [];
      for (const k of ["response", "content"]) {
        if (typeof obj[k] === "string" && obj[k].trim()) {
          parts.push(obj[k].trim());
        }
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          parts.push(`[tool:${tc?.name || "tool"}]`);
        }
      }
      if (parts.length === 0) {
        return null;
      }
      return {
        speaker: "assistant",
        text: clipText(parts.join("\n")),
        ts: parseTimestampSec(obj.created_at),
      };
    }
    return null;
  }
  const text =
    typeof obj.text === "string"
      ? obj.text
      : typeof obj.content === "string"
        ? obj.content
        : "";
  if (!text.trim()) {
    return null;
  }
  if (typeof obj.session_id === "string" && obj.session_id) {
    ctx.sessionId = sanitizeMetaField(obj.session_id, 128, ctx.sessionId);
  }
  if (typeof obj.project === "string" && obj.project) {
    ctx.project = normalizeProject(obj.project) || ctx.project;
  }
  const rawSpeaker =
    typeof obj.speaker === "string"
      ? obj.speaker
      : typeof obj.role === "string"
        ? obj.role
        : "user";
  return {
    speaker: sanitizeMetaField(rawSpeaker, 64, "user"),
    text: clipText(text),
    ts: parseTimestampSec(obj.ts ?? obj.timestamp),
  };
}
