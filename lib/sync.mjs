import fs from "node:fs";
import path from "node:path";

import {
  discoverChangedDirFiles,
  discoverLogFiles,
  resolveRealDir,
} from "./log_discovery.mjs";
import { parseFileDelta } from "./logs.mjs";
import { opaqueFileId, saveState } from "./state.mjs";

const MAX_BATCH_TURNS = 200;
const HOT_ACTIVE_FILES_CAP = 64;
const FULL_SCAN_TTL_MS = 60_000;

export function resolveAllowedLocalLogPath(
  targetPath,
  logDirs,
  preResolvedDirs = null
) {
  let lst;
  try {
    lst = fs.lstatSync(targetPath);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return null;
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch {
    return null;
  }
  const baseName = path.basename(realTarget);
  if (!baseName.endsWith(".jsonl") || baseName === "transcript_full.jsonl") {
    return null;
  }
  const bases =
    preResolvedDirs || logDirs.map(resolveRealDir).filter(Boolean);
  for (const realBase of bases) {
    if (realTarget.startsWith(realBase + path.sep)) {
      return realTarget;
    }
  }
  return null;
}

function collectHotActiveEntries(state, logDirs, maxAgeDays) {
  const realBases = logDirs.map(resolveRealDir).filter(Boolean);
  const tracked = Object.entries(state.files);
  tracked.sort((a, b) => (b[1]?.mtimeMs || 0) - (a[1]?.mtimeMs || 0));
  const out = [];
  const seen = new Set();
  for (const [filePath, cursor] of tracked.slice(0, HOT_ACTIVE_FILES_CAP)) {
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
      continue;
    }
    const mtimeMs = Math.floor(st.mtimeMs);
    const ino = Number(st.ino || 0);
    if (
      cursor &&
      st.size === cursor.byteOffset &&
      cursor.mtimeMs !== undefined &&
      mtimeMs === cursor.mtimeMs &&
      (cursor.ino === undefined || cursor.ino === ino)
    ) {
      continue;
    }
    const realPath = resolveAllowedLocalLogPath(filePath, logDirs, realBases);
    if (!realPath || seen.has(realPath)) {
      continue;
    }
    seen.add(realPath);
    out.push({
      filePath: realPath,
      fileId: cursor?.fileId || opaqueFileId(realPath),
      size: st.size,
      mtimeMs,
      ino,
      source: cursor?.source || "generic_jsonl",
    });
  }
  const dirChanges = discoverChangedDirFiles(
    logDirs,
    state.dirMtimes,
    maxAgeDays
  );
  for (const entry of dirChanges) {
    if (!seen.has(entry.filePath)) {
      seen.add(entry.filePath);
      out.push(entry);
    }
  }
  return out;
}

function invalidateTrackedDirMtime(dirMtimes, filePath) {
  let dir = path.dirname(filePath);
  while (dir) {
    if (Object.hasOwn(dirMtimes, dir)) {
      if (dirMtimes[dir] === 0) {
        return false;
      }
      dirMtimes[dir] = 0;
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return false;
}

function isEntryDirty(entry, cursor) {
  return !(
    cursor &&
    entry.size === cursor.byteOffset &&
    cursor.mtimeMs !== undefined &&
    entry.mtimeMs === cursor.mtimeMs &&
    (cursor.ino === undefined || cursor.ino === entry.ino)
  );
}

function collectSessionPaths(state, sessionId) {
  const paths = new Set();
  if (Object.hasOwn(state.sessions, sessionId) && state.sessions[sessionId]) {
    paths.add(state.sessions[sessionId]);
  }
  for (const [filePath, cursor] of Object.entries(state.files)) {
    if (cursor?.sessionId === sessionId) {
      paths.add(filePath);
    }
  }
  return paths;
}

function hasAnyChangedTrackedDir(logDirs, dirMtimes) {
  const realRoots = logDirs.map(resolveRealDir).filter(Boolean);
  const isWithinRoots = (dirPath) =>
    realRoots.some(
      (root) => dirPath === root || dirPath.startsWith(root + path.sep)
    );
  const checked = new Set();
  const isChanged = (dirPath) => {
    if (checked.has(dirPath)) {
      return false;
    }
    checked.add(dirPath);
    let st;
    try {
      st = fs.lstatSync(dirPath);
    } catch {
      return true;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return true;
    }
    const prevMtime = Object.hasOwn(dirMtimes, dirPath)
      ? dirMtimes[dirPath]
      : undefined;
    return prevMtime === undefined || Math.floor(st.mtimeMs) !== prevMtime;
  };
  for (const root of realRoots) {
    if (isChanged(root)) {
      return true;
    }
  }
  for (const trackedDir of Object.keys(dirMtimes)) {
    if (isWithinRoots(trackedDir) && isChanged(trackedDir)) {
      return true;
    }
  }
  return false;
}

function collectScopedSessionEntries(state, logDirs, sessionIds, excludeSessionId) {
  const targets = sessionIds.filter((sid) => sid && sid !== excludeSessionId);
  if (targets.length === 0) {
    return { scoped: true, entries: [] };
  }
  if (hasAnyChangedTrackedDir(logDirs, state.dirMtimes)) {
    return { scoped: false, entries: [] };
  }
  const realBases = logDirs.map(resolveRealDir).filter(Boolean);
  const entries = [];
  const seen = new Set();
  for (const sid of targets) {
    const rawPaths = collectSessionPaths(state, sid);
    if (rawPaths.size === 0) {
      return { scoped: false, entries: [] };
    }
    for (const rawPath of rawPaths) {
      const realPath = resolveAllowedLocalLogPath(rawPath, logDirs, realBases);
      if (!realPath) {
        return { scoped: false, entries: [] };
      }
      if (seen.has(realPath)) {
        continue;
      }
      seen.add(realPath);
      let st;
      try {
        st = fs.lstatSync(realPath);
      } catch {
        return { scoped: false, entries: [] };
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
        continue;
      }
      const cursor = Object.hasOwn(state.files, realPath)
        ? state.files[realPath]
        : undefined;
      const entry = {
        filePath: realPath,
        fileId: cursor?.fileId || opaqueFileId(realPath),
        size: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        ino: Number(st.ino || 0),
        source: cursor?.source || "generic_jsonl",
      };
      if (!isEntryDirty(entry, cursor)) {
        continue;
      }
      entries.push(entry);
    }
  }
  return { scoped: true, entries };
}

export async function syncLocalLogs(
  cloud,
  state,
  statePath,
  logDirs,
  maxAgeDays = null,
  fastOnly = false,
  scopeOpts = null
) {
  const excludeSessionId =
    typeof scopeOpts?.excludeSessionId === "string"
      ? scopeOpts.excludeSessionId.trim()
      : "";
  const onlySessionIds = Array.isArray(scopeOpts?.onlySessionIds)
    ? scopeOpts.onlySessionIds
        .map((s) => String(s || "").trim())
        .filter(Boolean)
    : [];
  const excludedPaths = excludeSessionId
    ? collectSessionPaths(state, excludeSessionId)
    : new Set();

  let scopedOnly = false;
  let useFast = false;
  let discovered;
  let stateDirty = false;
  if (onlySessionIds.length > 0) {
    const scoped = collectScopedSessionEntries(
      state,
      logDirs,
      onlySessionIds,
      excludeSessionId
    );
    if (scoped.scoped) {
      scopedOnly = true;
      useFast = true;
      discovered = scoped.entries;
    }
  }
  if (!scopedOnly) {
    const trackedCount = Object.keys(state.files).length;
    useFast =
      fastOnly &&
      trackedCount > 0 &&
      Date.now() - (state.lastFullScanMs || 0) < FULL_SCAN_TTL_MS;
    const prevDirMtimesJson = useFast ? JSON.stringify(state.dirMtimes) : null;
    discovered = useFast
      ? collectHotActiveEntries(state, logDirs, maxAgeDays)
      : discoverLogFiles(logDirs, maxAgeDays, state.dirMtimes);
    stateDirty =
      useFast && JSON.stringify(state.dirMtimes) !== prevDirMtimesJson;
  }

  const updatedPaths = new Set();
  let totalTurns = 0;
  let totalSpans = 0;
  let skippedDirtyExcluded = false;
  let pendingTurns = [];
  let pendingRotated = [];
  let pendingCursors = [];

  const persistCursors = (list) => {
    for (const { filePath, cursor } of list) {
      state.files[filePath] = cursor;
      if (cursor.sessionId) {
        state.sessions[cursor.sessionId] = filePath;
      }
      updatedPaths.add(filePath);
    }
    saveState(state, statePath);
    stateDirty = false;
  };

  const flushPending = async () => {
    if (pendingTurns.length === 0 && pendingRotated.length === 0) {
      if (pendingCursors.length > 0) {
        persistCursors(pendingCursors);
        pendingCursors = [];
      }
      return;
    }
    const res = await cloud.indexPointers(pendingTurns, pendingRotated, true);
    totalTurns += Number(res.turns_ingested || 0);
    totalSpans += Number(res.spans_admitted || 0);
    persistCursors(pendingCursors);
    pendingCursors = [];
    pendingTurns = [];
    pendingRotated = [];
  };

  for (const entry of discovered) {
    let prev = Object.hasOwn(state.files, entry.filePath)
      ? state.files[entry.filePath]
      : undefined;
    if (excludedPaths.has(entry.filePath)) {
      if (isEntryDirty(entry, prev)) {
        skippedDirtyExcluded = true;
        if (!prev && invalidateTrackedDirMtime(state.dirMtimes, entry.filePath)) {
          stateDirty = true;
        }
      }
      continue;
    }
    while (true) {
      let delta;
      try {
        delta = parseFileDelta(entry, prev, MAX_BATCH_TURNS);
      } catch {
        break;
      }
      if (!delta) {
        break;
      }
      if (excludeSessionId && delta.cursor?.sessionId === excludeSessionId) {
        skippedDirtyExcluded = true;
        excludedPaths.add(entry.filePath);
        if (!Object.hasOwn(state.sessions, excludeSessionId)) {
          state.sessions[excludeSessionId] = entry.filePath;
          stateDirty = true;
        }
        if (!prev && invalidateTrackedDirMtime(state.dirMtimes, entry.filePath)) {
          stateDirty = true;
        }
        break;
      }
      state.idToPath[entry.fileId] = entry.filePath;
      if (
        pendingTurns.length > 0 &&
        pendingTurns.length + delta.turns.length > MAX_BATCH_TURNS
      ) {
        await flushPending();
      }
      if (delta.rotated) {
        pendingRotated.push(entry.fileId);
      }
      for (const t of delta.turns) {
        pendingTurns.push(t);
      }
      pendingCursors.push({ filePath: entry.filePath, cursor: delta.cursor });
      prev = delta.cursor;
      if (
        pendingTurns.length >= MAX_BATCH_TURNS ||
        pendingRotated.length >= 16 ||
        delta.hasMore
      ) {
        await flushPending();
      }
      if (!delta.hasMore) {
        break;
      }
    }
  }
  await flushPending();
  if (!scopedOnly && !useFast && !skippedDirtyExcluded) {
    state.lastFullScanMs = Date.now();
    saveState(state, statePath);
  } else if (stateDirty) {
    saveState(state, statePath);
  }
  return {
    files_scanned: discovered.length,
    files_updated: updatedPaths.size,
    turns_ingested: totalTurns,
    spans_admitted: totalSpans,
    fast_scan: useFast,
    pointer_only: true,
  };
}
