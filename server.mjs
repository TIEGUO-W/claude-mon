import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { start as startCanary, getSummary as canarySummary } from "./canary.mjs";

const PORT = Number(process.env.CLAUDE_MON_PORT) || 4001;
const TRANSCRIPT_DIR = process.env.TRANSCRIPT_DIR || path.join(process.env.HOME || "C:/Users/wangk", ".claude/projects/D--");

function sendJson(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(data));
}

// === Parse transcripts ===
let _cache = null;
let _cacheTime = 0;
const CACHE_TTL = 15000;

function parseTranscripts() {
  const now = Date.now();
  if (_cache && now - _cacheTime < CACHE_TTL) return _cache;

  const entries = [];
  const dir = TRANSCRIPT_DIR;

  let files;
  try { files = fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")); }
  catch { return _cache || { entries: [], summary: { total: 0 } }; }

  files.sort((a, b) => {
    try { return fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs; }
    catch { return 0; }
  });

  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(dir, file), "utf-8");
      for (const line of content.trim().split("\n")) {
        if (!line.includes('"usage":')) continue;
        try {
          const j = JSON.parse(line);
          const u = j.message?.usage;
          if (!u) continue;
          entries.push({
            ts: j.timestamp ? new Date(j.timestamp).getTime() : 0,
            model: j.message?.model || "",
            inputTokens: u.input_tokens || 0,
            outputTokens: u.output_tokens || 0,
            cachedTokens: u.cache_read_input_tokens || 0,
            stopReason: j.message?.stop_reason || "",
          });
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }

  entries.sort((a, b) => a.ts - b.ts);

  const total = entries.length;
  let summary = { total: 0 };
  if (total > 0) {
    const cutoff = now - 24 * 3600000;
    const buckets = new Map();
    let totalIn = 0, totalOut = 0, totalCached = 0;

    for (const e of entries) {
      if (e.ts < cutoff) continue;
      totalIn += e.inputTokens;
      totalOut += e.outputTokens;
      totalCached += e.cachedTokens;
      const key = Math.floor(e.ts / 600000);
      if (!buckets.has(key)) buckets.set(key, { ts: key * 600000, cnt: 0, inT: 0, outT: 0, cachedT: 0, errCnt: 0 });
      const b = buckets.get(key);
      b.cnt++; b.inT += e.inputTokens; b.outT += e.outputTokens; b.cachedT += e.cachedTokens;
    }

    // Hourly buckets for heatmap
    const hourBuckets = new Map();
    for (const e of entries) {
      if (e.ts < cutoff) continue;
      const d = new Date(e.ts);
      const dayKey = d.toISOString().slice(0, 10);
      const hourKey = d.getHours();
      const hk = dayKey + "|" + hourKey;
      if (!hourBuckets.has(hk)) hourBuckets.set(hk, { day: dayKey, hour: hourKey, cnt: 0 });
      hourBuckets.get(hk).cnt++;
    }

    const models = {};
    for (const e of entries) {
      if (e.ts < cutoff) continue;
      const m = e.model || "unknown";
      models[m] = (models[m] || 0) + 1;
    }

    const cacheRatio = totalIn + totalCached > 0
      ? Math.round(totalCached / (totalIn + totalCached) * 1000) / 10
      : 0;

    summary = {
      total,
      total24h: entries.filter(e => e.ts >= cutoff).length,
      totalIn, totalOut, totalCached,
      cacheRatio,
      models,
      tsBuckets: [...buckets.values()].sort((a, b) => a.ts - b.ts),
      hourBuckets: [...hourBuckets.values()],
    };
  }

  _cache = { entries, summary };
  _cacheTime = now;
  return _cache;
}

// === Dashboard HTML ===
const HTML = `<!DOCTYPE html>
<html lang="zh-CN" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Claude Code 监控</title>
<script src="https://cdn.tailwindcss.com"></script>
<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.0/dist/echarts.min.js"></script>
<script>
tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        surface: { DEFAULT: '#1e293b', light: '#334155', dark: '#0f172a' },
        accent: { green: '#22c55e', yellow: '#eab308', red: '#ef4444', blue: '#3b82f6', purple: '#a855f7', orange: '#f97316' }
      }
    }
  }
}
</script>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');
  body { font-family: 'Inter', system-ui, -apple-system, sans-serif; }
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: #0f172a; }
  ::-webkit-scrollbar-thumb { background: #334155; border-radius: 3px; }
  .status-green { background: linear-gradient(135deg, #166534 0%, #14532d 50%, #064e3b 100%); }
  .status-yellow { background: linear-gradient(135deg, #854d0e 0%, #713f12 50%, #422006 100%); }
  .status-red { background: linear-gradient(135deg, #991b1b 0%, #7f1d1d 50%, #450a0a 100%); }
  .card-hover { transition: all 0.2s ease; }
  .card-hover:hover { transform: translateY(-2px); box-shadow: 0 4px 24px rgba(0,0,0,0.3); }
  @keyframes pulse-dot { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }
  .pulse-dot { animation: pulse-dot 2s infinite; }
  .gradient-text { background: linear-gradient(135deg, #60a5fa, #a78bfa); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
</style>
</head>
<body class="bg-[#0b1120] text-slate-100 min-h-screen">

<!-- Status Banner -->
<div id="banner" class="status-green backdrop-blur-sm border-b border-white/10 px-6 py-3 flex items-center gap-3 text-sm transition-all duration-700">
  <span class="w-2 h-2 rounded-full bg-green-400 pulse-dot"></span>
  <span id="bannerText" class="font-medium">正在加载...</span>
  <span class="text-slate-400 text-xs ml-auto" id="bannerTime"></span>
</div>

<!-- Main Grid -->
<div class="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">

  <!-- Header -->
  <div class="flex items-center justify-between">
    <div>
      <h1 class="text-xl font-bold tracking-tight">Claude Code <span class="gradient-text">Monitor</span></h1>
      <p class="text-xs text-slate-500 mt-0.5">实时监控 DeepSeek API 质量与用量</p>
    </div>
    <div class="flex items-center gap-3">
      <span id="refreshBadge" class="text-xs px-2.5 py-1 rounded-full bg-green-500/10 text-green-400 border border-green-500/20 cursor-pointer select-none" onclick="toggleRefresh()">自动刷新 15s</span>
      <span class="text-xs text-slate-600" id="clock"></span>
    </div>
  </div>

  <!-- Summary Cards Row 1 -->
  <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
    <div class="card-hover bg-slate-900/80 border border-slate-800 rounded-xl p-4">
      <div class="text-xs text-slate-500 mb-1">24h 请求数</div>
      <div class="text-3xl font-bold" id="vReq">-</div>
      <div class="text-xs text-slate-600 mt-1" id="vReqDelta"></div>
    </div>
    <div class="card-hover bg-slate-900/80 border border-slate-800 rounded-xl p-4">
      <div class="text-xs text-slate-500 mb-1">缓存命中率</div>
      <div class="text-3xl font-bold" id="vCache">-</div>
      <div class="w-full bg-slate-800 rounded-full h-1.5 mt-2"><div id="vCacheBar" class="bg-purple-500 h-1.5 rounded-full transition-all duration-700" style="width:0%"></div></div>
    </div>
    <div class="card-hover bg-slate-900/80 border border-slate-800 rounded-xl p-4">
      <div class="text-xs text-slate-500 mb-1">总输入 Token</div>
      <div class="text-3xl font-bold" id="vIn">-</div>
      <div class="text-xs text-slate-500 mt-1"><span id="vOut">-</span> 输出</div>
    </div>
    <div class="card-hover bg-slate-900/80 border border-slate-800 rounded-xl p-4">
      <div class="text-xs text-slate-500 mb-1">金丝雀健康分</div>
      <div class="text-3xl font-bold" id="vScore">-</div>
      <div class="text-xs text-slate-500 mt-1"><span id="vLat">-</span> 延迟</div>
    </div>
  </div>

  <!-- Gauge + Heatmap Row -->
  <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
    <div class="bg-slate-900/80 border border-slate-800 rounded-xl p-4 flex flex-col items-center">
      <div class="text-xs text-slate-500 mb-2 w-full">整体健康仪表盘</div>
      <div id="chartGauge" style="width:100%;height:180px"></div>
    </div>
    <div class="lg:col-span-2 bg-slate-900/80 border border-slate-800 rounded-xl p-4">
      <div class="text-xs text-slate-500 mb-2">请求密度热力图 (24h)</div>
      <div id="chartHeatmap" style="width:100%;height:180px"></div>
    </div>
  </div>

  <!-- Token Trend Chart -->
  <div class="bg-slate-900/80 border border-slate-800 rounded-xl p-4">
    <div class="text-xs text-slate-500 mb-2">Token 消耗趋势 (10分钟桶)</div>
    <div id="chartToken" style="width:100%;height:280px"></div>
  </div>

  <!-- Canary Probes Section -->
  <div class="bg-slate-900/80 border border-slate-800 rounded-xl p-4">
    <div class="flex items-center justify-between mb-3">
      <div class="text-xs text-slate-500">金丝雀探测 <span class="text-slate-700">每5分钟自动检测</span></div>
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-4 gap-3">
      <!-- Probe Cards (3) + Radar (1) -->
      <div id="probeCards" class="lg:col-span-3 grid grid-cols-1 sm:grid-cols-3 gap-3"></div>
      <div class="bg-slate-950/50 border border-slate-800 rounded-xl p-3 flex flex-col items-center">
        <div class="text-xs text-slate-500 mb-1 w-full">多维雷达</div>
        <div id="chartRadar" style="width:100%;height:160px"></div>
      </div>
    </div>
    <div id="chartCanaryHist" style="width:100%;height:200px;margin-top:12px"></div>
  </div>

  <!-- Recent Requests Table -->
  <div class="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
    <div class="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
      <div class="text-xs text-slate-500">最近请求</div>
      <div class="text-xs text-slate-600" id="tableCount"></div>
    </div>
    <div class="overflow-auto max-h-80">
      <table class="w-full text-xs">
        <thead class="sticky top-0 bg-slate-900">
          <tr class="text-slate-500 text-left">
            <th class="px-4 py-2.5 font-medium">时间</th>
            <th class="px-4 py-2.5 font-medium">模型</th>
            <th class="px-4 py-2.5 font-medium text-right">输入T</th>
            <th class="px-4 py-2.5 font-medium text-right">缓存T</th>
            <th class="px-4 py-2.5 font-medium text-right">输出T</th>
            <th class="px-4 py-2.5 font-medium">原因</th>
          </tr>
        </thead>
        <tbody id="tableBody" class="divide-y divide-slate-800/50"></tbody>
      </table>
    </div>
  </div>

</div>

<script>
// === State ===
let autoRefresh = true;
let chartInstances = {};

// === Helpers ===
const fmt = n => n >= 1e6 ? (n/1e6).toFixed(1)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'K' : String(n);
const fmtMs = ms => (ms/1000).toFixed(1)+'s';
const scoreCls = s => s >= 80 ? 'text-green-400' : s >= 50 ? 'text-yellow-400' : 'text-red-400';
const scoreBg  = s => s >= 80 ? 'bg-green-500/10 border-green-500/20' : s >= 50 ? 'bg-yellow-500/10 border-yellow-500/20' : 'bg-red-500/10 border-red-500/20';
const bannerStatus = s => s >= 80 ? ['status-green','系统正常','bg-green-400'] : s >= 50 ? ['status-yellow','性能降级','bg-yellow-400'] : ['status-red','严重降智','bg-red-400'];

// === Data fetching ===
async function loadData() {
  const [d, c] = await Promise.all([
    fetch('/data').then(r => r.json()).catch(() => null),
    fetch('/canary').then(r => r.json()).catch(() => null)
  ]);
  return { data: d, canary: c };
}

// === ECharts helpers ===
function initChart(domId) {
  const dom = document.getElementById(domId);
  if (!dom) return null;
  let inst = chartInstances[domId];
  if (!inst) {
    inst = echarts.init(dom);
    chartInstances[domId] = inst;
  }
  // Always resize container to fix sizing issues
  inst.resize();
  return inst;
}

// Common ECharts options
const eColors = {
  blue: '#3b82f6', green: '#22c55e', purple: '#a855f7',
  orange: '#f97316', red: '#ef4444', yellow: '#eab308',
  cyan: '#06b6d4', pink: '#ec4899',
  text: '#94a3b8', textDim: '#64748b', grid: '#1e293b', bg: 'transparent'
};

function eBase() {
  return {
    backgroundColor: 'transparent',
    textStyle: { color: eColors.text },
    grid: { top: 10, right: 20, bottom: 20, left: 45 },
  };
}

// === Update Functions ===

function updateBanner(c) {
  const banner = document.getElementById('banner');
  const text = document.getElementById('bannerText');
  const time = document.getElementById('bannerTime');
  const liveScore = c?.probes?.length
    ? Math.round(c.probes.reduce((s,p) => s + p.latestScore, 0) / c.probes.length)
    : 100;
  const [cls, msg, dotCls] = bannerStatus(liveScore);
  banner.className = cls + ' backdrop-blur-sm border-b border-white/10 px-6 py-3 flex items-center gap-3 text-sm transition-all duration-700';
  text.innerHTML = msg + ' · 金丝雀 ' + liveScore + '%';
  const lastProbe = c?.latest?.[0];
  time.textContent = lastProbe ? '最后探测 ' + new Date(lastProbe.ts).toLocaleTimeString('zh-CN') : '';
}

function updateCards(s, c) {
  if (!s?.total) {
    ['vReq','vCache','vIn','vOut','vScore','vLat'].forEach(id => document.getElementById(id).textContent = '-');
    return;
  }
  document.getElementById('vReq').textContent = s.total24h || 0;
  document.getElementById('vCache').innerHTML = s.cacheRatio + '<span class="text-sm text-slate-400 ml-1">%</span>';
  document.getElementById('vCacheBar').style.width = s.cacheRatio + '%';
  document.getElementById('vIn').textContent = fmt(s.totalIn);
  document.getElementById('vOut').textContent = fmt(s.totalOut);

  const liveScore = c?.probes?.length
    ? Math.round(c.probes.reduce((s2,p) => s2 + p.latestScore, 0) / c.probes.length)
    : null;
  const elScore = document.getElementById('vScore');
  if (liveScore !== null) {
    elScore.innerHTML = '<span class="' + scoreCls(liveScore) + '">' + liveScore + '</span><span class="text-sm text-slate-400 ml-1">%</span>';
  } else {
    elScore.innerHTML = '<span class="text-base text-slate-600">等待中</span>';
  }

  const liveLat = c?.probes?.length
    ? Math.round(c.probes.reduce((s2,p) => s2 + p.latestLatency, 0) / c.probes.length)
    : null;
  document.getElementById('vLat').textContent = liveLat !== null ? fmtMs(liveLat) : '-';
}

function updateGauge(c) {
  const inst = initChart('chartGauge');
  if (!inst) return;
  const liveScore = c?.probes?.length
    ? Math.round(c.probes.reduce((s,p) => s + p.latestScore, 0) / c.probes.length)
    : 100;
  inst.setOption({
    ...eBase(),
    series: [{
      type: 'gauge',
      startAngle: 210, endAngle: -30,
      min: 0, max: 100,
      center: ['50%', '55%'],
      radius: '90%',
      splitNumber: 10,
      axisLine: { show: true, lineStyle: { width: 16, color: [[0.5, '#ef4444'],[0.8, '#eab308'],[1, '#22c55e']] } },
      pointer: { length: '60%', width: 5, itemStyle: { color: '#f1f5f9' } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: { show: false },
      detail: {
        valueAnimation: true,
        formatter: '{value}%',
        color: '#f1f5f9',
        fontSize: 24,
        fontWeight: 'bold',
        offsetCenter: [0, '60%']
      },
      data: [{ value: liveScore }]
    }]
  }, true);
}

function updateHeatmap(s) {
  const inst = initChart('chartHeatmap');
  if (!inst) return;
  const buckets = s?.hourBuckets || [];
  if (buckets.length === 0) { inst.setOption({ ...eBase(), title: { text: '暂无数据', left: 'center', top: 'center', textStyle: { color: '#64748b', fontSize: 13 } } }, true); return; }

  const days = [...new Set(buckets.map(b => b.day))].sort().slice(-7);
  const hours = [...Array(24).keys()];
  const maxCnt = Math.max(...buckets.map(b => b.cnt), 1);
  const data = buckets.map(b => [hours.indexOf(b.hour), days.indexOf(b.day), b.cnt]);

  inst.setOption({
    ...eBase(),
    grid: { top: 8, right: 10, bottom: 8, left: 10 },
    tooltip: { formatter: p => p.value?.[2] + ' 请求' },
    xAxis: { type: 'category', data: hours.map(h => h + ':00'), axisLabel: { color: eColors.textDim, fontSize: 9, interval: 3 }, splitArea: { show: false } },
    yAxis: { type: 'category', data: days.map(d => d.slice(5)), axisLabel: { color: eColors.textDim, fontSize: 9 } },
    visualMap: { min: 0, max: maxCnt, calculable: false, orient: 'horizontal', left: 'center', bottom: 0,
      inRange: { color: ['#1e293b', '#1d4ed8', '#3b82f6', '#60a5fa', '#93c5fd'] },
      itemWidth: 10, itemHeight: 80, textStyle: { color: eColors.textDim, fontSize: 9 } },
    series: [{ type: 'heatmap', data, label: { show: false }, emphasis: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(59,130,246,0.4)' } } }]
  }, true);
}

function updateTokenChart(s) {
  const inst = initChart('chartToken');
  if (!inst || !s?.tsBuckets?.length) return;
  const bk = s.tsBuckets;
  inst.setOption({
    ...eBase(),
    grid: { top: 10, right: 15, bottom: 20, left: 50 },
    tooltip: { trigger: 'axis', valueFormatter: v => fmt(v) },
    legend: { data: ['输入','缓存','输出'], textStyle: { color: eColors.textDim, fontSize: 11 }, top: 0, right: 0 },
    xAxis: { type: 'category', data: bk.map(b => new Date(b.ts).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})), axisLabel: { color: eColors.textDim, fontSize: 9, interval: Math.max(1, Math.floor(bk.length/8)) }, axisLine: { lineStyle: { color: eColors.grid } } },
    yAxis: { type: 'value', axisLabel: { color: eColors.textDim, fontSize: 9, formatter: fmt }, splitLine: { lineStyle: { color: eColors.grid, type: 'dashed' } } },
    series: [
      { name: '输入', type: 'line', data: bk.map(b => b.inT), smooth: true, symbol: 'none', lineStyle: { color: eColors.blue, width: 2 }, areaStyle: { color: new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:'rgba(59,130,246,0.25)'},{offset:1,color:'rgba(59,130,246,0.02)'}]) } },
      { name: '缓存', type: 'line', data: bk.map(b => b.cachedT), smooth: true, symbol: 'none', lineStyle: { color: eColors.purple, width: 2 }, areaStyle: { color: new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:'rgba(168,85,247,0.2)'},{offset:1,color:'rgba(168,85,247,0.02)'}]) } },
      { name: '输出', type: 'line', data: bk.map(b => b.outT), smooth: true, symbol: 'none', lineStyle: { color: eColors.green, width: 2 }, areaStyle: { color: new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:'rgba(34,197,94,0.2)'},{offset:1,color:'rgba(34,197,94,0.02)'}]) } }
    ]
  }, true);
}

function updateCanarySection(c) {
  // Probe cards
  const probesDiv = document.getElementById('probeCards');
  if (!c?.probes?.length) {
    probesDiv.innerHTML = '<div class="col-span-3 text-center py-6 text-slate-600 text-sm">首次探测进行中...</div>';
    return;
  }

  // Per-probe recent history for sparklines (last 12 runs)
  const probeHistory = {};
  if (c.history) {
    for (const h of c.history.slice(-30)) {
      for (const pId in (h.probes||{})) {
        if (!probeHistory[pId]) probeHistory[pId] = [];
        probeHistory[pId].push(h.probes[pId]);
      }
    }
  }

  probesDiv.innerHTML = c.probes.map(p => {
    const trend = probeHistory[p.id]?.slice(-12) || [];
    const trendUp = trend.length >= 2 && trend[trend.length-1] > trend[trend.length-2];
    const trendDown = trend.length >= 2 && trend[trend.length-1] < trend[trend.length-2];
    const arrow = trendUp ? '↗' : trendDown ? '↘' : '→';
    const pct = Math.round(p.latestScore);
    const sparkId = 'spark_' + p.id;

    // Sparkline rendered after DOM insertion
    setTimeout(() => {
      const sparkDom = document.getElementById(sparkId);
      if (!sparkDom || trend.length < 2) return;
      const si = echarts.init(sparkDom);
      si.setOption({
        grid: { top: 2, right: 2, bottom: 2, left: 2 },
        xAxis: { show: false, data: trend.map((_,i) => i) },
        yAxis: { show: false, min: 0, max: 100 },
        series: [{
          type: 'line', data: trend.map(v => Math.round(v*100)),
          smooth: true, symbol: 'none',
          lineStyle: { color: pct >= 80 ? '#22c55e' : pct >= 50 ? '#eab308' : '#ef4444', width: 1.5 },
          areaStyle: { color: pct >= 80 ? 'rgba(34,197,94,0.15)' : pct >= 50 ? 'rgba(234,179,8,0.15)' : 'rgba(239,68,68,0.15)' }
        }]
      });
    }, 50);

    return '<div class="card-hover bg-slate-950/60 border border-slate-800 rounded-xl p-3">'
      + '<div class="flex justify-between items-start mb-1">'
      + '<span class="text-xs text-slate-400">' + p.name + '</span>'
      + '<span class="text-xs ' + scoreCls(pct) + '">' + arrow + '</span>'
      + '</div>'
      + '<div class="text-2xl font-bold ' + scoreCls(pct) + '">' + pct + '<span class="text-sm">%</span></div>'
      + '<div class="flex justify-between text-xs text-slate-600 mt-1">'
      + '<span>' + fmtMs(p.latestLatency) + '</span>'
      + '<span class="text-purple-400">思考 ' + fmt(p.latestThink||0) + '</span>'
      + '</div>'
      + '<div id="' + sparkId + '" style="width:100%;height:32px;margin-top:4px"></div>'
      + '</div>';
  }).join('');

  // Radar chart
  const radarInst = initChart('chartRadar');
  if (radarInst && c.probes.length) {
    const maxVals = { json: 100, reasoning: 100, code: 100 };
    const vals = {};
    for (const p of c.probes) vals[p.id] = Math.round(p.latestScore);
    radarInst.setOption({
      ...eBase(),
      grid: { top: 0, right: 0, bottom: 0, left: 0 },
      radar: {
        center: ['50%', '50%'],
        radius: '65%',
        indicator: [
          { name: '格式', max: 100 },
          { name: '推理', max: 100 },
          { name: '代码', max: 100 },
        ],
        axisName: { color: eColors.textDim, fontSize: 9 },
        splitArea: { areaStyle: { color: ['rgba(59,130,246,0.02)','rgba(59,130,246,0.02)','rgba(59,130,246,0.02)','rgba(59,130,246,0.02)','rgba(59,130,246,0.02)'] } },
        splitLine: { lineStyle: { color: eColors.grid } },
        axisLine: { lineStyle: { color: eColors.grid } }
      },
      series: [{
        type: 'radar',
        data: [{ value: [vals.json || 0, vals.reasoning || 0, vals.code || 0], name: '探针',
          areaStyle: { color: 'rgba(168,85,247,0.2)' },
          lineStyle: { color: '#a855f7', width: 2 },
          itemStyle: { color: '#a855f7' }
        }],
        symbol: 'circle', symbolSize: 4
      }]
    }, true);
  }

  // History chart
  const histInst = initChart('chartCanaryHist');
  if (histInst && c.history?.length) {
    const h = c.history;
    histInst.setOption({
      ...eBase(),
      grid: { top: 5, right: 50, bottom: 20, left: 45 },
      tooltip: { trigger: 'axis' },
      legend: { data: ['健康分','延迟'], textStyle: { color: eColors.textDim, fontSize: 10 }, top: 0, right: 0 },
      xAxis: { type: 'category', data: h.map(x => new Date(x.ts).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})), axisLabel: { color: eColors.textDim, fontSize: 9, interval: Math.max(1,Math.floor(h.length/8)) } },
      yAxis: [
        { type: 'value', name: '%', min: 0, max: 105, axisLabel: { color: eColors.textDim, fontSize: 9 }, splitLine: { lineStyle: { color: eColors.grid, type: 'dashed' } } },
        { type: 'value', name: 's', axisLabel: { color: eColors.textDim, fontSize: 9 }, splitLine: { show: false } }
      ],
      series: [
        { name: '健康分', type: 'line', yAxisIndex: 0, data: h.map(x => x.avgScore), smooth: true, symbol: 'none',
          lineStyle: { color: eColors.green, width: 2 },
          areaStyle: { color: new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:'rgba(34,197,94,0.2)'},{offset:1,color:'rgba(34,197,94,0)'}]) },
          markArea: { silent: true, data: [[{ yAxis: 0, itemStyle: { color: 'rgba(239,68,68,0.08)' } }, { yAxis: 50 }]] } },
        { name: '延迟', type: 'line', yAxisIndex: 1, data: h.map(x => +(x.avgLatency/1000).toFixed(1)), smooth: true, symbol: 'none',
          lineStyle: { color: eColors.orange, width: 1.5, type: 'dashed' } }
      ]
    }, true);
  }
}

function updateTable(entries) {
  const rows = (entries||[]).slice(-100).reverse();
  document.getElementById('tableBody').innerHTML = rows.map(e =>
    '<tr class="hover:bg-slate-800/40 transition-colors">'
    + '<td class="px-4 py-2 text-slate-400 whitespace-nowrap">' + new Date(e.ts).toLocaleTimeString('zh-CN') + '</td>'
    + '<td class="px-4 py-2 text-slate-300">' + e.model + '</td>'
    + '<td class="px-4 py-2 text-right text-slate-400">' + fmt(e.inputTokens) + '</td>'
    + '<td class="px-4 py-2 text-right text-purple-400">' + fmt(e.cachedTokens) + '</td>'
    + '<td class="px-4 py-2 text-right text-green-400">' + fmt(e.outputTokens) + '</td>'
    + '<td class="px-4 py-2"><span class="px-1.5 py-0.5 rounded text-xs ' + (e.stopReason === 'end_turn' ? 'bg-blue-500/10 text-blue-400' : 'bg-orange-500/10 text-orange-400') + '">' + e.stopReason + '</span></td>'
    + '</tr>'
  ).join('') || '<tr><td colspan="6" class="text-center py-8 text-slate-600">暂无数据</td></tr>';
  document.getElementById('tableCount').textContent = rows.length + ' 条记录';
}

// === Main refresh ===
async function refresh() {
  try {
    const { data, canary } = await loadData();
    if (data) {
      updateCards(data.summary, canary);
      updateHeatmap(data.summary);
      updateTokenChart(data.summary);
      updateTable(data.entries);
    }
    if (canary) {
      updateBanner(canary);
      updateGauge(canary);
      updateCanarySection(canary);
    }
    document.getElementById('clock').textContent = new Date().toLocaleTimeString('zh-CN');
  } catch(e) { console.error(e); }
}

// === Lifecycle ===
function toggleRefresh() {
  autoRefresh = !autoRefresh;
  const el = document.getElementById('refreshBadge');
  el.textContent = autoRefresh ? '自动刷新 15s' : '已暂停';
  el.className = 'text-xs px-2.5 py-1 rounded-full border cursor-pointer select-none ' + (autoRefresh ? 'bg-green-500/10 text-green-400 border-green-500/20' : 'bg-slate-500/10 text-slate-500 border-slate-500/20');
}

// Handle window resize for ECharts
window.addEventListener('resize', () => Object.values(chartInstances).forEach(i => i.resize()));

refresh();
setInterval(() => { if (autoRefresh) refresh(); }, 15000);
</script>
</body>
</html>`;

// === HTTP server ===
const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/dashboard")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML);
    return;
  }

  if (req.method === "GET" && req.url === "/data") {
    const { entries, summary } = parseTranscripts();
    const recent = entries.slice(-200);
    sendJson(res, 200, { summary, entries: recent });
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    sendJson(res, 200, { status: "ok", dir: TRANSCRIPT_DIR });
    return;
  }

  if (req.method === "GET" && req.url === "/canary") {
    sendJson(res, 200, canarySummary());
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.timeout = 0;
server.listen(PORT, () => {
  console.log(`[claude-mon] http://localhost:${PORT}`);
  console.log(`[claude-mon] Watching: ${TRANSCRIPT_DIR}`);
  const { summary } = parseTranscripts();
  console.log(`[claude-mon] Loaded ${summary.total} entries, ${summary.total24h || 0} in last 24h`);
  startCanary();
});
