import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_API_URL = "https://tenax.mars-software.com";
export const DEFAULT_MAX_AGE_DAYS = 0;

function toNullProtoMap(src) {
  const out = Object.create(null);
  if (src && typeof src === "object") {
    for (const [k, v] of Object.entries(src)) {
      out[k] = v;
    }
  }
  return out;
}

function writeAtomicPrivateJson(targetPath, text) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const suffix = crypto.randomBytes(6).toString("hex");
  const tmp = `${targetPath}.${process.pid}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw err;
  }
}

export function defaultConfigPath() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "tenax-client", "config.json");
}

export function defaultStatePath() {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg ? xdg : path.join(os.homedir(), ".cache");
  return path.join(base, "tenax-client", "state.json");
}

export function loadConfig(configPath = defaultConfigPath()) {
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    fileCfg = {};
  }
  const apiUrl = (
    process.env.TENAX_API_URL ||
    fileCfg.apiUrl ||
    DEFAULT_API_URL
  )
    .trim()
    .replace(/\/+$/, "");
  const apiKey = (process.env.TENAX_API_KEY || fileCfg.apiKey || "").trim();
  const logDirs = Array.isArray(fileCfg.logDirs) ? fileCfg.logDirs : [];
  const maxAgeDays =
    typeof fileCfg.maxAgeDays === "number" && Number.isFinite(fileCfg.maxAgeDays)
      ? Math.max(0, Math.floor(fileCfg.maxAgeDays))
      : DEFAULT_MAX_AGE_DAYS;
  return { apiUrl, apiKey, logDirs, maxAgeDays, configPath };
}

export function saveConfig(cfg, configPath = defaultConfigPath()) {
  writeAtomicPrivateJson(configPath, JSON.stringify(cfg, null, 2) + "\n");
}

export function loadState(statePath = defaultStatePath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      files: toNullProtoMap(raw?.files),
      idToPath: toNullProtoMap(raw?.idToPath),
      sessions: toNullProtoMap(raw?.sessions),
      dirMtimes: toNullProtoMap(raw?.dirMtimes),
      lastFullScanMs:
        typeof raw?.lastFullScanMs === "number" ? raw.lastFullScanMs : 0,
    };
  } catch {
    return {
      files: Object.create(null),
      idToPath: Object.create(null),
      sessions: Object.create(null),
      dirMtimes: Object.create(null),
      lastFullScanMs: 0,
    };
  }
}

export function saveState(state, statePath = defaultStatePath()) {
  writeAtomicPrivateJson(statePath, JSON.stringify(state));
}

export function opaqueFileId(realPath) {
  return (
    "f_" +
    crypto.createHash("sha256").update(realPath).digest("hex").slice(0, 20)
  );
}
