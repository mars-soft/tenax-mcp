import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { inferSourceFromPath } from "./log_parsers.mjs";
import { opaqueFileId } from "./state.mjs";

export function defaultLogDirs() {
  const home = os.homedir();
  const candidates = [];
  if (process.env.CLAUDE_CONFIG_DIR) {
    candidates.push(path.join(process.env.CLAUDE_CONFIG_DIR, "projects"));
  }
  candidates.push(path.join(home, ".claude", "projects"));
  if (process.env.CODEX_HOME) {
    candidates.push(path.join(process.env.CODEX_HOME, "sessions"));
  }
  candidates.push(path.join(home, ".codex", "sessions"));
  candidates.push(path.join(home, ".gemini", "antigravity", "brain"));
  const t3Agy = path.join(
    home,
    ".t3",
    "userdata",
    "providers",
    "antigravity"
  );
  if (isRealDir(t3Agy)) {
    for (const ent of safeReadDir(t3Agy)) {
      const brain = path.join(t3Agy, ent.name, "antigravity-acp", "brain");
      if (isRealDir(brain)) {
        candidates.push(brain);
      }
    }
  }
  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    const real = resolveRealDir(dir);
    if (real && !seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

function isRealDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function resolveRealDir(p) {
  try {
    const real = fs.realpathSync(p);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function safeReadDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeLstatNonSymlink(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isSymbolicLink() ? null : st;
  } catch {
    return null;
  }
}

function pushIfLogFile(filePath, st, cutoffMs, seen, out) {
  const base = path.basename(filePath);
  if (
    !base.endsWith(".jsonl") ||
    base === "transcript_full.jsonl" ||
    st.size === 0
  ) {
    return;
  }
  if (cutoffMs > 0 && st.mtimeMs < cutoffMs) {
    return;
  }
  const resolved = path.resolve(filePath);
  if (!seen.has(resolved)) {
    seen.add(resolved);
    out.push({
      filePath: resolved,
      fileId: opaqueFileId(resolved),
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      ino: Number(st.ino || 0),
      source: inferSourceFromPath(resolved),
    });
  }
}

function scanBrainDirFast(brainDir, cutoffMs, seen, out) {
  for (const ent of safeReadDir(brainDir)) {
    const child = path.join(brainDir, ent.name);
    const st = safeLstatNonSymlink(child);
    if (!st) {
      continue;
    }
    if (st.isFile()) {
      pushIfLogFile(child, st, cutoffMs, seen, out);
      continue;
    }
    if (!st.isDirectory()) {
      continue;
    }
    const sysDir = path.join(child, ".system_generated");
    const sysSt = safeLstatNonSymlink(sysDir);
    if (!sysSt || !sysSt.isDirectory()) {
      continue;
    }
    const logsDir = path.join(sysDir, "logs");
    const logsSt = safeLstatNonSymlink(logsDir);
    if (!logsSt || !logsSt.isDirectory()) {
      continue;
    }
    const txPath = path.join(logsDir, "transcript.jsonl");
    const txSt = safeLstatNonSymlink(txPath);
    if (txSt && txSt.isFile()) {
      pushIfLogFile(txPath, txSt, cutoffMs, seen, out);
    }
  }
}

export function discoverLogFiles(dirs, maxAgeDays = null, dirMtimesOut = null) {
  const cutoffMs =
    typeof maxAgeDays === "number" && maxAgeDays > 0
      ? Date.now() - maxAgeDays * 86_400_000
      : 0;
  const out = [];
  const seen = new Set();
  const walk = (p, depth) => {
    if (depth > 8) {
      return;
    }
    const st = safeLstatNonSymlink(p);
    if (!st) {
      return;
    }
    if (st.isFile()) {
      pushIfLogFile(p, st, cutoffMs, seen, out);
      return;
    }
    if (!st.isDirectory()) {
      return;
    }
    if (dirMtimesOut && depth <= 4) {
      dirMtimesOut[p] = Math.floor(st.mtimeMs);
    }
    if (path.basename(p) === "brain") {
      scanBrainDirFast(p, cutoffMs, seen, out);
      return;
    }
    for (const ent of safeReadDir(p)) {
      walk(path.join(p, ent.name), depth + 1);
    }
  };
  for (const d of dirs) {
    const realRoot = resolveRealDir(d);
    if (realRoot) {
      walk(realRoot, 0);
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export function discoverChangedDirFiles(logDirs, dirMtimes, maxAgeDays = null) {
  const realRoots = logDirs.map(resolveRealDir).filter(Boolean);
  const isWithinRoots = (dirPath) =>
    realRoots.some(
      (root) => dirPath === root || dirPath.startsWith(root + path.sep)
    );
  const changedDirs = [];
  const checked = new Set();
  const inspectDir = (dirPath) => {
    if (checked.has(dirPath)) {
      return;
    }
    checked.add(dirPath);
    const st = safeLstatNonSymlink(dirPath);
    if (!st || !st.isDirectory()) {
      delete dirMtimes[dirPath];
      return;
    }
    const curMtime = Math.floor(st.mtimeMs);
    const prevMtime = Object.hasOwn(dirMtimes, dirPath)
      ? dirMtimes[dirPath]
      : undefined;
    if (prevMtime === undefined || curMtime !== prevMtime) {
      changedDirs.push(dirPath);
    }
  };
  for (const realRoot of realRoots) {
    inspectDir(realRoot);
  }
  for (const trackedDir of Object.keys(dirMtimes)) {
    if (isWithinRoots(trackedDir)) {
      inspectDir(trackedDir);
    }
  }
  if (changedDirs.length === 0) {
    return [];
  }
  return discoverLogFiles(changedDirs, maxAgeDays, dirMtimes);
}
