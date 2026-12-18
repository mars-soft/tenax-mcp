#!/usr/bin/env node
import { TenaxCloudClient } from "../lib/cloud.mjs";
import { defaultLogDirs } from "../lib/log_discovery.mjs";
import { startMcpStdioServer } from "../lib/mcp.mjs";
import { formatRecallText, runPointerRecall } from "../lib/recall.mjs";
import { syncLocalLogs } from "../lib/sync.mjs";
import {
  DEFAULT_API_URL,
  DEFAULT_MAX_AGE_DAYS,
  defaultConfigPath,
  defaultStatePath,
  loadConfig,
  loadState,
  saveConfig,
} from "../lib/state.mjs";

function parseFlags(argv) {
  const flags = { logDirs: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--api-url" && argv[i + 1]) {
      flags.apiUrl = argv[++i];
    } else if (a === "--api-key" && argv[i + 1]) {
      flags.apiKey = argv[++i];
    } else if (a === "--config" && argv[i + 1]) {
      flags.config = argv[++i];
    } else if (a === "--state" && argv[i + 1]) {
      flags.state = argv[++i];
    } else if (a === "--log-dir" && argv[i + 1]) {
      flags.logDirs.push(argv[++i]);
    } else if (a === "--query" && argv[i + 1]) {
      flags.query = argv[++i];
    } else if (a === "--project" && argv[i + 1]) {
      flags.project = argv[++i];
    } else if (a === "--max-hits" && argv[i + 1]) {
      flags.maxHits = Number(argv[++i]);
    } else if (a === "--max-age-days" && argv[i + 1]) {
      flags.maxAgeDays = Math.max(0, Math.floor(Number(argv[++i]) || 0));
    } else if (a === "--json") {
      flags.json = true;
    } else {
      positional.push(a);
    }
  }
  return { cmd: positional[0] || "serve", flags };
}

async function main() {
  const { cmd, flags } = parseFlags(process.argv.slice(2));
  const configPath = flags.config || defaultConfigPath();
  const statePath = flags.state || defaultStatePath();

  if (cmd === "init") {
    const detected = defaultLogDirs();
    const apiUrl = (flags.apiUrl || DEFAULT_API_URL).trim().replace(/\/+$/, "");
    const apiKey = (flags.apiKey || process.env.TENAX_API_KEY || "").trim();
    const logDirs = flags.logDirs.length > 0 ? flags.logDirs : detected;
    const maxAgeDays =
      flags.maxAgeDays !== undefined ? flags.maxAgeDays : DEFAULT_MAX_AGE_DAYS;
    saveConfig({ apiUrl, apiKey, logDirs, maxAgeDays }, configPath);
    const snippet = {
      mcpServers: {
        tenax: {
          command: "npx",
          args: ["-y", "github:mars-soft/tenax-mcp", "serve"],
        },
      },
    };
    console.log(
      JSON.stringify(
        {
          saved_config: configPath,
          api_url: apiUrl,
          api_key_configured: Boolean(apiKey),
          max_age_days: maxAgeDays,
          detected_log_dirs: logDirs,
          mcp_config_snippet: snippet,
        },
        null,
        2
      )
    );
    return;
  }

  const cfg = loadConfig(configPath);
  const apiUrl = flags.apiUrl || cfg.apiUrl;
  const apiKey = flags.apiKey || cfg.apiKey;
  const logDirs =
    flags.logDirs.length > 0
      ? flags.logDirs
      : cfg.logDirs.length > 0
        ? cfg.logDirs
        : defaultLogDirs();
  const maxAgeDays =
    flags.maxAgeDays !== undefined ? flags.maxAgeDays : cfg.maxAgeDays;
  const state = loadState(statePath);
  const cloud = new TenaxCloudClient(apiUrl, apiKey);

  if (cmd === "sync") {
    const out = await syncLocalLogs(
      cloud,
      state,
      statePath,
      logDirs,
      maxAgeDays,
      false
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "recall") {
    if (!flags.query) {
      throw new Error("recall requires --query <text>");
    }
    const out = await runPointerRecall(
      cloud,
      state,
      statePath,
      logDirs,
      {
        query: flags.query,
        project: flags.project,
        max_hits: flags.maxHits,
      },
      maxAgeDays
    );
    console.log(flags.json ? JSON.stringify(out, null, 2) : formatRecallText(out));
    return;
  }

  if (cmd === "status") {
    const out = await cloud.status();
    console.log(
      JSON.stringify(
        {
          api_url: apiUrl,
          local_files_tracked: Object.keys(state.files).length,
          log_dirs: logDirs,
          cloud: out,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "serve") {
    startMcpStdioServer(cloud, state, statePath, logDirs, maxAgeDays);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});
