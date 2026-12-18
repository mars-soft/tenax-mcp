# Tenax MCP

Thin Model Context Protocol (MCP) client and CLI for [Tenax Cloud](https://mars-software.com/studio/tenax/) episodic memory.

Zero npm dependencies. Connects Claude Code, Codex CLI, Gemini agents, Cursor, and custom MCP harnesses to Tenax Cloud while keeping your agent transcripts on local disk.

## Requirements

- Node.js 18+ (Node.js 22.15+ automatically enables native `zstd` request compression)
- A Tenax Cloud API key — request access at [mars-software.com/contact](https://mars-software.com/contact/)

## Quick Start

1. Initialize configuration and auto-detect local agent session log directories (`~/.claude/projects`, `~/.codex/sessions`, and Antigravity transcripts):

```bash
npx -y github:mars-soft/tenax-mcp init --api-key YOUR_TENAX_API_KEY
```

2. Run initial pointer sync:

```bash
npx -y github:mars-soft/tenax-mcp sync
```

3. Register the stdio MCP server in your harness:

### Claude Code

```bash
claude mcp add tenax -- npx -y github:mars-soft/tenax-mcp serve
```

### Codex CLI / Cursor / Generic MCP JSON

```json
{
  "mcpServers": {
    "tenax": {
      "command": "npx",
      "args": ["-y", "github:mars-soft/tenax-mcp", "serve"]
    }
  }
}
```

## MCP Tools Exposed

- `tenax_recall` — Semantic episodic recall across past agent sessions with calibrated confidence and exact `(session_id, turn_idx)` pointers.
- `tenax_search_thread` — Scoped recall restricted to a specific thread or session list.
- `tenax_read_session` — Reads exact surrounding turns from local session transcripts on disk.
- `tenax_sync` — Incrementally syncs local session deltas to your per-tenant Tenax Cloud index.
- `tenax_status` — Reports tracked local files and cloud shard status.

## CLI Commands

```bash
npx -y github:mars-soft/tenax-mcp init --api-key <key> [--log-dir <path>] [--max-age-days <n>]
npx -y github:mars-soft/tenax-mcp sync
npx -y github:mars-soft/tenax-mcp recall --query "<question>" [--project <slug>] [--max-hits <n>] [--json]
npx -y github:mars-soft/tenax-mcp status
npx -y github:mars-soft/tenax-mcp serve
```

## How It Works

1. Your raw agent transcripts stay on local disk.
2. `tenax-mcp` discovers and incrementally parses local session deltas, syncing per-tenant encrypted pointer indexes to Tenax Cloud (`https://tenax.mars-software.com`).
3. On `tenax_recall`, Tenax Cloud returns candidate pointers; `tenax-mcp` reads only those candidate turns and immediate neighbors from local disk and sends them over HTTPS for cloud GPU reranking.

## License

MIT — see [LICENSE](./LICENSE).
