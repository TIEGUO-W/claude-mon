// Canary probe runner — periodically tests DeepSeek API quality
// Uses the same Anthropic-compatible endpoint as Claude Code.
import https from "node:https";
import fs from "node:fs";
import path from "node:path";

const UPSTREAM = process.env.CANARY_BASE_URL || "https://api.deepseek.com/anthropic";
const API_KEY = process.env.CANARY_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || "";
const MODEL = process.env.CANARY_MODEL || "deepseek-v4-pro";
const INTERVAL_MS = Number(process.env.CANARY_INTERVAL_MS) || 300000; // 5 min
const DATA_FILE = process.env.CANARY_DATA_FILE || path.join(process.env.HOME || "C:/Users/wangk", ".claude/projects/D--", ".canary-probes.json");

// === Probe definitions ===
// Each probe has a prompt and a check() that inspects the response.
const PROBES = [
  {
    id: "json",
    name: "JSON 格式遵从",
    prompt: "Return ONLY a valid JSON object with keys 'name' (string 'solar'), 'planets' (array of 8 planet names), and 'math' (result of 15+27). No explanation, no markdown, just the JSON object.",
    maxTokens: 800,
    check(text) {
      // Strip markdown code fences if present
      const cleaned = text.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim();
      try {
        const j = JSON.parse(cleaned);
        return {
          score: 1,
          detail: {
            validJson: true,
            hasPlanets: Array.isArray(j.planets) && j.planets.length >= 7,
            mathCorrect: j.math === 42,
          },
        };
      } catch {
        return { score: 0, detail: { validJson: false, preview: cleaned.slice(0, 80) } };
      }
    },
  },
  {
    id: "reasoning",
    name: "简单推理",
    prompt: "If 3 apples cost 5 yuan, how much do 7 apples cost? Show your calculation step by step. End your response with exactly 'Answer: <number> yuan' on the last line.",
    maxTokens: 1000,
    check(text) {
      const hasCorrect = /\b11\.6?7?\b/.test(text);
      const hasCalc = /apples|yuan|unit|per\s*apple/i.test(text);
      const hasAnswer = /Answer:\s*\d+/i.test(text);
      return {
        score: hasCorrect ? 1 : hasCalc ? 0.5 : 0.2,
        detail: { hasCorrect, hasCalc, hasAnswer, length: text.length },
      };
    },
  },
  {
    id: "code",
    name: "代码生成",
    prompt: "Write a Python function `is_palindrome(s)` that returns True if the string s is a palindrome (case-insensitive). Include a one-line docstring. Return ONLY the code, no explanation.",
    maxTokens: 800,
    check(text) {
      const hasDef = /def\s+is_palindrome\s*\(/.test(text);
      const hasReturn = /return/.test(text);
      const hasLower = /\.lower\s*\(\)/.test(text);
      const hasReverse = /\[::-1\]|reversed/.test(text);
      return {
        score: (hasDef && hasReturn) ? 1 : 0.3,
        detail: { hasDef, hasReturn, hasLower, hasReverse, length: text.length },
      };
    },
  },
];

// === In-memory state ===
let running = false;
let intervalId = null;
const history = []; // [{ ts, probeId, latencyMs, success, detail, error }]
const MAX_HISTORY = 1000;

// === Persistence ===
function saveResults() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(history));
  } catch {}
}

function loadResults() {
  try {
    const raw = fs.readFileSync(DATA_FILE, "utf-8");
    const data = JSON.parse(raw);
    if (Array.isArray(data)) history.push(...data.slice(-MAX_HISTORY));
  } catch {}
}

// === API call ===
function callDeepSeek(prompt, maxTokens) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const body = JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: prompt }],
    });

    const url = new URL(UPSTREAM + "/v1/messages");
    const req = https.request({
      hostname: url.hostname,
      port: 443,
      path: url.pathname,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": API_KEY,
        "anthropic-version": "2023-06-01",
      },
      timeout: 30000,
    }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        const latencyMs = Date.now() - t0;
        try {
          const j = JSON.parse(raw);
          // DeepSeek returns content blocks with mixed types: thinking + text
          const blocks = j.content || [];
          const thinkingBlock = blocks.find(b => b.type === "thinking");
          const textBlock = blocks.find(b => b.type === "text");
          const text = textBlock?.text || "";
          const thinkingLen = thinkingBlock?.thinking?.length || 0;
          const tokens = j.usage || {};
          resolve({ ok: true, text, thinkingLen, latencyMs, tokens, httpStatus: res.statusCode });
        } catch {
          resolve({ ok: false, error: "parse error", raw: raw.slice(0, 200), latencyMs });
        }
      });
    });

    req.on("error", (err) => {
      resolve({ ok: false, error: err.message, latencyMs: Date.now() - t0 });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout", latencyMs: Date.now() - t0 });
    });

    req.write(body);
    req.end();
  });
}

// === Run all probes ===
async function runAllProbes() {
  if (!API_KEY) return;

  const results = [];
  for (const probe of PROBES) {
    const result = await callDeepSeek(probe.prompt, probe.maxTokens);
    const checkResult = result.ok ? probe.check(result.text) : { score: 0, detail: { error: result.error } };

    const entry = {
      ts: Date.now(),
      probeId: probe.id,
      probeName: probe.name,
      ok: result.ok,
      httpStatus: result.httpStatus || 0,
      latencyMs: result.latencyMs || 0,
      responseLen: result.ok ? result.text.length : 0,
      thinkingLen: result.thinkingLen || 0,
      inputTokens: result.tokens?.input_tokens || 0,
      outputTokens: result.tokens?.output_tokens || 0,
      score: checkResult.score,
      detail: checkResult.detail,
      error: result.error || null,
    };

    history.push(entry);
    if (history.length > MAX_HISTORY) history.shift();
    results.push(entry);
  }

  saveResults();
  return results;
}

// === Summary for dashboard ===
function getSummary() {
  const recent = history.slice(-50);
  if (recent.length === 0) return { probes: [], latest: null, history: [] };

  // Per-probe stats
  const probeStats = {};
  for (const r of recent) {
    if (!probeStats[r.probeId]) {
      probeStats[r.probeId] = { id: r.probeId, name: r.probeName, total: 0, ok: 0, scores: [], latencies: [], lens: [], thinks: [], latestScore: 0, latestLatency: 0, latestLen: 0, latestThink: 0, latestTs: 0 };
    }
    const s = probeStats[r.probeId];
    s.total++;
    if (r.ok) s.ok++;
    s.scores.push(r.score);
    s.latencies.push(r.latencyMs);
    s.lens.push(r.responseLen);
    s.thinks.push(r.thinkingLen);
    if (r.ts >= s.latestTs) {
      s.latestTs = r.ts;
      s.latestScore = Math.round(r.score * 100);
      s.latestLatency = r.latencyMs;
      s.latestLen = r.responseLen;
      s.latestThink = r.thinkingLen;
    }
  }
  for (const s of Object.values(probeStats)) {
    s.avgLatency = Math.round(s.latencies.reduce((a,b)=>a+b,0) / s.total);
    s.avgLen = Math.round(s.lens.reduce((a,b)=>a+b,0) / s.total);
    s.avgThink = Math.round(s.thinks.reduce((a,b)=>a+b,0) / s.total);
    s.avgScore = Math.round(s.scores.reduce((a, b) => a + b, 0) / s.scores.length * 100);
  }

  // Latest run
  const latestTs = recent[recent.length - 1]?.ts || 0;
  const latest = recent.filter(r => r.ts === latestTs || r.ts >= latestTs - 5000);

  // History for charts (last 24h only, grouped by probe interval)
  const cutoff = Date.now() - 24 * 3600000;
  const buckets = new Map();
  for (const r of history) {
    if (r.ts < cutoff) continue;
    const key = Math.floor(r.ts / INTERVAL_MS);
    if (!buckets.has(key)) {
      buckets.set(key, { ts: key * INTERVAL_MS, probes: {}, avgScore: 0, avgLatency: 0, count: 0 });
    }
    const b = buckets.get(key);
    b.probes[r.probeId] = r.score;
    b.avgLatency += r.latencyMs;
    b.count++;
  }
  const histArr = [...buckets.values()]
    .map(b => ({
      ts: b.ts,
      avgScore: b.count > 0 ? Math.round(Object.values(b.probes).reduce((a, s) => a + s, 0) / b.count * 100) : 0,
      avgLatency: b.count > 0 ? Math.round(b.avgLatency / b.count) : 0,
    }))
    .sort((a, b) => a.ts - b.ts)
    .slice(-288); // last 24h (288 * 5min)

  return {
    probes: Object.values(probeStats),
    latest,
    history: histArr,
  };
}

// === Lifecycle ===
function start() {
  if (running) return;
  if (!API_KEY) {
    console.log("[canary] No API key — canary disabled. Set CANARY_API_KEY or ANTHROPIC_AUTH_TOKEN.");
    return;
  }
  running = true;
  loadResults();
  console.log(`[canary] Starting — ${PROBES.length} probes every ${INTERVAL_MS / 1000}s, ${history.length} historical entries loaded`);
  runAllProbes(); // Run immediately
  intervalId = setInterval(runAllProbes, INTERVAL_MS);
}

function stop() {
  running = false;
  if (intervalId) clearInterval(intervalId);
}

export { start, stop, getSummary, runAllProbes, history };
