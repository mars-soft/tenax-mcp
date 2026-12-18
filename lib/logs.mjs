import crypto from "node:crypto";
import fs from "node:fs";

import {
  extractTurnFromLine,
  inferProjectFromPath,
  inferSessionId,
  sanitizeMetaField,
} from "./log_parsers.mjs";

const HEAD_HASH_BYTES = 512;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_DELTA_TURNS = 200;
const DEFAULT_MAX_DELTA_BYTES = 2 * 1024 * 1024;
const CHECKPOINT_STRIDE = 32;
const MAX_CHECKPOINTS = 256;

export function readFileHeadHash(filePath, maxBytes = HEAD_HASH_BYTES) {
  const cap = Math.max(1, Math.min(maxBytes, HEAD_HASH_BYTES));
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(cap);
    const n = fs.readSync(fd, buf, 0, cap, 0);
    const hash = crypto
      .createHash("sha256")
      .update(buf.subarray(0, n))
      .digest("hex")
      .slice(0, 16);
    return { hash, len: n };
  } finally {
    fs.closeSync(fd);
  }
}

function forEachLine(fd, startOffset, maxBytes, includeTrailingOnEof, onLine) {
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let filePos = startOffset;
  let bytesScanned = 0;
  let lineParts = [];
  let lineLen = 0;
  let lineOversized = false;
  let consumedBytes = 0;
  let eof = false;
  let stoppedEarly = false;

  while (true) {
    if (maxBytes > 0 && bytesScanned >= maxBytes && consumedBytes > 0) {
      break;
    }
    const n = fs.readSync(fd, chunkBuf, 0, READ_CHUNK_BYTES, filePos);
    if (n <= 0) {
      eof = true;
      break;
    }
    filePos += n;
    bytesScanned += n;
    const view = chunkBuf.subarray(0, n);
    let segStart = 0;
    while (segStart < n) {
      const nl = view.indexOf(0x0a, segStart);
      if (nl === -1) {
        const piece = view.subarray(segStart, n);
        if (!lineOversized) {
          if (lineLen + piece.length > MAX_LINE_BYTES) {
            lineOversized = true;
            lineParts = [];
          } else {
            lineParts.push(Buffer.from(piece));
          }
        }
        lineLen += piece.length;
        break;
      }
      const piece = view.subarray(segStart, nl);
      if (!lineOversized && lineLen + piece.length <= MAX_LINE_BYTES) {
        lineParts.push(Buffer.from(piece));
      } else {
        lineOversized = true;
        lineParts = [];
      }
      const lineStartOffset = startOffset + consumedBytes;
      consumedBytes += lineLen + piece.length + 1;
      let lineStr = null;
      if (!lineOversized) {
        const full =
          lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts);
        lineStr = full.toString("utf8");
      }
      lineParts = [];
      lineLen = 0;
      lineOversized = false;
      segStart = nl + 1;
      if (onLine(lineStr, lineStartOffset) === false) {
        stoppedEarly = true;
        break;
      }
    }
    if (stoppedEarly) {
      break;
    }
  }
  if (eof && includeTrailingOnEof && !stoppedEarly && lineLen > 0) {
    let lineStr = null;
    if (!lineOversized) {
      const full =
        lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts);
      lineStr = full.toString("utf8");
    }
    const lineStartOffset = startOffset + consumedBytes;
    consumedBytes += lineLen;
    onLine(lineStr, lineStartOffset);
  }
  return { consumedBytes, eof, stoppedEarly };
}

export function parseFileDelta(
  fileEntry,
  prevCursor,
  maxTurns = DEFAULT_MAX_DELTA_TURNS,
  maxBytes = DEFAULT_MAX_DELTA_BYTES
) {
  if (
    prevCursor &&
    fileEntry.size === prevCursor.byteOffset &&
    prevCursor.mtimeMs !== undefined &&
    fileEntry.mtimeMs === prevCursor.mtimeMs &&
    (prevCursor.ino === undefined ||
      fileEntry.ino === undefined ||
      fileEntry.ino === prevCursor.ino)
  ) {
    return null;
  }
  let rotated = false;
  if (prevCursor) {
    if (
      fileEntry.size < prevCursor.byteOffset ||
      (typeof prevCursor.ino === "number" &&
        prevCursor.ino > 0 &&
        typeof fileEntry.ino === "number" &&
        fileEntry.ino > 0 &&
        fileEntry.ino !== prevCursor.ino)
    ) {
      rotated = true;
    } else if (prevCursor.headHash) {
      const checkLen = prevCursor.headHashLen || HEAD_HASH_BYTES;
      const prevCheck = readFileHeadHash(fileEntry.filePath, checkLen);
      if (prevCheck.hash !== prevCursor.headHash) {
        rotated = true;
      }
    }
  }
  const startOffset = rotated || !prevCursor ? 0 : prevCursor.byteOffset;
  if (!rotated && prevCursor && fileEntry.size === prevCursor.byteOffset) {
    return null;
  }
  const head = readFileHeadHash(fileEntry.filePath, HEAD_HASH_BYTES);
  const ctx = {
    source: !rotated && prevCursor?.source ? prevCursor.source : fileEntry.source,
    sessionId:
      !rotated && prevCursor?.sessionId
        ? prevCursor.sessionId
        : inferSessionId(fileEntry.filePath, fileEntry.source),
    project:
      !rotated && prevCursor?.project
        ? prevCursor.project
        : inferProjectFromPath(fileEntry.filePath),
    codexMeta: !rotated && Boolean(prevCursor?.codexMeta),
  };
  let lineNo = rotated || !prevCursor ? 0 : prevCursor.linesSeen;
  let turnIdx = rotated || !prevCursor ? 0 : prevCursor.turnsSeen;
  const turnOffsets =
    !rotated && Array.isArray(prevCursor?.turnOffsets)
      ? prevCursor.turnOffsets.slice()
      : [];
  const turns = [];
  const fd = fs.openSync(fileEntry.filePath, "r");
  let scanRes;
  try {
    scanRes = forEachLine(
      fd,
      startOffset,
      maxBytes,
      false,
      (rawLine, lineStartOffset) => {
        if (rawLine === null) {
          lineNo += 1;
          return true;
        }
        if (!rawLine) {
          return true;
        }
        lineNo += 1;
        const extracted = extractTurnFromLine(rawLine, ctx);
        if (!extracted) {
          return true;
        }
        if (
          turnIdx % CHECKPOINT_STRIDE === 0 &&
          turnOffsets.length < MAX_CHECKPOINTS
        ) {
          turnOffsets.push([turnIdx, lineStartOffset, lineNo - 1]);
        }
        if (extracted.text) {
          turns.push({
            session_id: sanitizeMetaField(ctx.sessionId, 128, "unknown"),
            file_id: fileEntry.fileId,
            project: sanitizeMetaField(ctx.project, 64, "default"),
            source: ctx.source,
            speaker: sanitizeMetaField(extracted.speaker, 64, "user"),
            line_no: lineNo,
            turn_idx: turnIdx,
            ts: extracted.ts || Math.floor(fileEntry.mtimeMs / 1000),
            text: extracted.text,
          });
        }
        turnIdx += 1;
        return turns.length < maxTurns;
      }
    );
  } finally {
    fs.closeSync(fd);
  }
  if (scanRes.consumedBytes === 0) {
    return null;
  }
  const nextOffset = startOffset + scanRes.consumedBytes;
  const hasMore =
    !scanRes.eof && (scanRes.stoppedEarly || nextOffset < fileEntry.size);
  return {
    rotated,
    hasMore,
    turns,
    cursor: {
      fileId: fileEntry.fileId,
      byteOffset: nextOffset,
      mtimeMs: fileEntry.mtimeMs,
      ino: fileEntry.ino,
      headHash: head.hash,
      headHashLen: head.len,
      linesSeen: lineNo,
      turnsSeen: turnIdx,
      turnOffsets,
      sessionId: sanitizeMetaField(ctx.sessionId, 128, "unknown"),
      project: sanitizeMetaField(ctx.project, 64, "default"),
      source: ctx.source,
      codexMeta: ctx.codexMeta,
    },
  };
}

function pickStartCheckpoint(filePath, cursorHint, minWanted, st) {
  if (!cursorHint || !Array.isArray(cursorHint.turnOffsets) || minWanted <= 0) {
    return null;
  }
  if (
    typeof cursorHint.byteOffset === "number" &&
    st.size < cursorHint.byteOffset
  ) {
    return null;
  }
  if (
    typeof cursorHint.ino === "number" &&
    cursorHint.ino > 0 &&
    Number(st.ino || 0) !== cursorHint.ino
  ) {
    return null;
  }
  if (!cursorHint.headHash) {
    return null;
  }
  const checkLen = cursorHint.headHashLen || HEAD_HASH_BYTES;
  const curHead = readFileHeadHash(filePath, checkLen);
  if (curHead.hash !== cursorHint.headHash) {
    return null;
  }
  let best = null;
  for (const cp of cursorHint.turnOffsets) {
    if (!Array.isArray(cp) || cp.length < 3) {
      continue;
    }
    const [cpTurn, cpOff, cpLine] = cp;
    if (
      typeof cpTurn === "number" &&
      typeof cpOff === "number" &&
      typeof cpLine === "number" &&
      cpTurn <= minWanted &&
      cpOff > 0 &&
      cpOff < st.size
    ) {
      best = { turnIdx: cpTurn, offset: cpOff, lineNo: cpLine };
    }
  }
  return best;
}

function scanTurnsFromOffset(
  filePath,
  source,
  wanted,
  maxWanted,
  stopAfterMax,
  startOffset,
  startLineNo,
  startTurnIdx,
  cursorHint
) {
  const ctx = {
    source: cursorHint?.source || source,
    sessionId: cursorHint?.sessionId || inferSessionId(filePath, source),
    project: cursorHint?.project || inferProjectFromPath(filePath),
    codexMeta: Boolean(cursorHint?.codexMeta && startOffset > 0),
  };
  const byTurn = new Map();
  let lineNo = startLineNo;
  let turnIdx = startTurnIdx;
  const fd = fs.openSync(filePath, "r");
  try {
    forEachLine(fd, startOffset, 0, true, (rawLine) => {
      if (rawLine === null) {
        lineNo += 1;
        return true;
      }
      if (!rawLine) {
        return true;
      }
      lineNo += 1;
      const extracted = extractTurnFromLine(rawLine, ctx);
      if (!extracted) {
        return true;
      }
      if (wanted.has(turnIdx) && extracted.text) {
        byTurn.set(turnIdx, {
          lineNo,
          turnIdx,
          speaker: extracted.speaker,
          text: extracted.text,
          ts: extracted.ts,
          sessionId: ctx.sessionId,
          project: ctx.project,
        });
      }
      turnIdx += 1;
      if (stopAfterMax && maxWanted >= 0 && turnIdx > maxWanted) {
        return false;
      }
      return true;
    });
  } finally {
    fs.closeSync(fd);
  }
  return {
    byTurn,
    totalTurns: turnIdx,
    sessionId: ctx.sessionId,
    project: ctx.project,
  };
}

export function readTurnsForPointers(
  filePath,
  source,
  wantedTurnIdxs,
  stopAfterMax = false,
  cursorHint = null
) {
  const wanted = new Set(wantedTurnIdxs);
  let minWanted = Infinity;
  let maxWanted = -1;
  for (const idx of wanted) {
    if (idx < minWanted) {
      minWanted = idx;
    }
    if (idx > maxWanted) {
      maxWanted = idx;
    }
  }
  const st = fs.lstatSync(filePath);
  const cp = pickStartCheckpoint(filePath, cursorHint, minWanted, st);
  if (cp) {
    const fast = scanTurnsFromOffset(
      filePath,
      source,
      wanted,
      maxWanted,
      stopAfterMax,
      cp.offset,
      cp.lineNo,
      cp.turnIdx,
      cursorHint
    );
    if (fast.byTurn.size > 0 || wanted.size === 0) {
      return fast;
    }
  }
  return scanTurnsFromOffset(
    filePath,
    source,
    wanted,
    maxWanted,
    stopAfterMax,
    0,
    0,
    0,
    null
  );
}
