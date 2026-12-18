# Tenax MCP

Tenax gives coding agents instant episodic memory across every past session and repository log—cutting total LLM token consumption by **55.3%** and completing real engineering tasks **2.8× faster** with zero regressions. Across OpenAI, Google, and Anthropic native harnesses, Tenax lifts frontier accuracy from **84.4% to 97.8%** with millisecond retrieval (`~145–260 ms`) and zero LLM calls in the memory layer. Paired with Tenax's spill and log digest engine, unbounded `>4 KB` command outputs and CI logs shrink by **97.8%** (`<= 2 KB` inline) in `1.6 ms` while preserving **100% of build and test failures**.

> **Public Beta** — Zero-dependency Model Context Protocol (MCP) client and CLI for [Tenax Cloud](https://mars-software.com/studio/tenax/). Connects Claude Code, Codex CLI, Gemini agents, Cursor, and custom MCP harnesses to Tenax Cloud while keeping your session logs on local disk.

## Benchmarks

### Token Usage

![Tenax Token Efficiency](./assets/tenax-token-usage.png)

### Search & Retrieval Accuracy

![Tenax Search & Retrieval Accuracy](./assets/tenax-search-accuracy.png)

### Task Timing & Query Speed

![Tenax Task Timing & Query Latency](./assets/tenax-timing-latency.png)

### Spill & Log Digest Savings

![Tenax Spill & Log Digest Savings](./assets/tenax-spill-log-savings.png)

*Episodic recall (`tenax_recall`, `tenax_search_thread`, `tenax_read_session`, `tenax_sync`, `tenax_status`) runs today through this Public Beta thin MCP client and Tenax Cloud. The PreToolUse spill and log digest hook runs in the native Tenax hook stack.*

## Requirements

- Node.js 18+ (Node.js 22.15+ automatically enables native `zstd` request compression)
- A **Tenax Cloud Public Beta API key** — request access at [mars-software.com/contact](https://mars-software.com/contact/)

## Quick Start (Public Beta)

1. Request your Public Beta API key at [mars-software.com/contact](https://mars-software.com/contact/).

2. Initialize configuration and auto-detect local agent session log directories (`~/.claude/projects`, `~/.codex/sessions`, and Antigravity transcripts):

```bash
npx -y github:mars-soft/tenax-mcp init --api-key YOUR_TENAX_API_KEY
```

3. Run initial pointer sync:

```bash
npx -y github:mars-soft/tenax-mcp sync
```

4. Register the stdio MCP server in your harness:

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
