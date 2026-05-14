# Claude Mon

Zero-config LLM observability for Claude Code. No proxy, no config changes — just reads your existing transcript files.

## What it does

- **Passive monitoring**: Parses Claude Code session transcripts (`.jsonl`) to track token usage, cache hit ratios, and request patterns
- **Canary probes**: Periodically sends fixed prompts to the LLM API and checks response quality — detects model degradation before you notice it
- **Local dashboard**: Single-page web UI with live charts at `http://localhost:4001`

## Why

LLM APIs sometimes silently degrade — shorter responses, skipped reasoning, or different model variants served under the same name. This tool gives you visibility without changing how you use Claude Code.

## Quick start

```bash
# Requires Node.js 18+
node server.mjs
```

Then open `http://localhost:4001`.

The dashboard shows your last 24 hours of Claude Code usage immediately — it reads transcripts from `~/.claude/projects/`.

## Canary probes (optional)

To enable active quality testing, make sure your API key is in the environment:

```bash
# Set the same key Claude Code uses
export ANTHROPIC_AUTH_TOKEN="sk-..."

# Or use a separate key for canary only
export CANARY_API_KEY="sk-..."
```

Probes run every 5 minutes by default. Configure with:

```bash
export CANARY_INTERVAL_MS=600000  # 10 minutes
export CANARY_MODEL="deepseek-v4-flash"  # cheaper model for probes
```

## How it works

```
~/.claude/projects/<project>/*.jsonl     ← Claude Code writes session data here
              │
    ┌─────────┴──────────┐
    │  claude-mon         │
    │  server.mjs         │  ← Parses transcripts, runs canary probes
    │  canary.mjs          │
    └─────────┬──────────┘
              │
    http://localhost:4001  ← Dashboard with live charts
```

No proxy. No config changes to Claude Code. Reads data that already exists.

## Metrics tracked

| Source | Metrics |
|--------|---------|
| Transcripts | Token usage (input/cached/output), cache hit ratio, model distribution, request frequency |
| Canary probes | Response quality scores, latency, response length, thinking/reasoning length |

## License

MIT
