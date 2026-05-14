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
const CACHE_TTL = 15000; // 15-second cache

function parseTranscripts() {
  const now = Date.now();
  if (_cache && now - _cacheTime < CACHE_TTL) return _cache;

  const entries = [];
  const dir = TRANSCRIPT_DIR;

  let files;
  try { files = fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")); }
  catch { return _cache || { entries: [], summary: { total: 0 } }; }

  // Sort by mtime descending, parse recent files first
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
        } catch { /* skip malformed lines */ }
      }
    } catch { /* skip unreadable files */ }
  }

  entries.sort((a, b) => a.ts - b.ts);

  // Build summary
  const total = entries.length;
  let summary = { total: 0 };
  if (total > 0) {
    // Bucket by 10-minute intervals for the last 24 hours
    const cutoff = now - 24 * 3600000;
    const buckets = new Map();
    let totalIn = 0, totalOut = 0, totalCached = 0;

    for (const e of entries) {
      if (e.ts < cutoff) continue;
      totalIn += e.inputTokens;
      totalOut += e.outputTokens;
      totalCached += e.cachedTokens;
      const key = Math.floor(e.ts / 600000); // 10-min bucket
      if (!buckets.has(key)) buckets.set(key, { ts: key * 600000, cnt: 0, inT: 0, outT: 0, cachedT: 0 });
      const b = buckets.get(key);
      b.cnt++; b.inT += e.inputTokens; b.outT += e.outputTokens; b.cachedT += e.cachedTokens;
    }

    // Model distribution (last 24h)
    const models = {};
    for (const e of entries) {
      if (e.ts < cutoff) continue;
      const m = e.model || "unknown";
      models[m] = (models[m] || 0) + 1;
    }

    // Cache hit ratio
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
    };
  }

  _cache = { entries, summary };
  _cacheTime = now;
  return _cache;
}

// === Dashboard HTML ===
const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Claude Code 监控</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,sans-serif;background:#0d1117;color:#c9d1d9;padding:20px}
h1{font-size:20px;margin-bottom:16px;display:flex;align-items:center;gap:10px}
.dot{width:8px;height:8px;border-radius:50%;background:#3fb950;animation:pulse 2s infinite}
@keyframes pulse{50%{opacity:.4}}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:20px}
.card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:16px}
.card .l{font-size:12px;color:#8b949e;margin-bottom:4px}
.card .v{font-size:28px;font-weight:600}
.card .u{font-size:14px;color:#8b949e;margin-left:4px}
.g{color:#3fb950}.w{color:#d29922}.b{color:#f85149}
.charts{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:20px}
@media(max-width:800px){.charts{grid-template-columns:1fr}}
.cb{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:16px}
.cb h3{font-size:14px;margin-bottom:12px;color:#8b949e}
table{width:100%;border-collapse:collapse;background:#161b22;border:1px solid #30363d;border-radius:8px}
th,td{padding:8px 12px;text-align:left;font-size:13px;white-space:nowrap}
th{background:#21262d;color:#8b949e;font-weight:500;position:sticky;top:0}
td{border-top:1px solid #30363d}tr:hover{background:#1c2128}
.ar{font-size:12px;color:#8b949e;margin-left:auto;cursor:pointer;user-select:none}
.on{color:#3fb950}.off{color:#f85149}
</style></head><body>
<h1><span class="dot"></span>Claude Code 监控<span class="ar on" id="rl" onclick="toggle()">自动刷新 15s</span></h1>
<div class="cards">
<div class="card"><div class="l">24h 请求数</div><div class="v" id="cnt">-</div></div>
<div class="card"><div class="l">缓存命中率</div><div class="v" id="ch">-</div></div>
<div class="card"><div class="l">24h 输入 Token</div><div class="v" id="in">-</div></div>
<div class="card"><div class="l">24h 输出 Token</div><div class="v" id="out">-</div></div>
<div class="card"><div class="l">金丝雀健康</div><div class="v" id="cscore">-</div></div>
<div class="card"><div class="l">金丝雀延迟</div><div class="v" id="clat">-</div></div>
</div>
<div class="charts">
<div class="cb"><h3>Token 消耗趋势 (10分钟桶)</h3><div style="height:300px"><canvas id="tc"></canvas></div></div>
<div class="cb"><h3>模型分布 (24h)</h3><div style="height:300px"><canvas id="mc"></canvas></div></div>
</div>
<div class="cb" id="canarySection"><h3>金丝雀探测 <span style="font-size:11px;color:#8b949e;font-weight:400">(每5分钟自动检测)</span></h3><div id="canaryProbes" style="display:flex;gap:12px;margin-bottom:12px;flex-wrap:wrap"></div><div style="height:200px"><canvas id="cc"></canvas></div></div>
<div class="cb"><h3>最近请求</h3><div style="max-height:350px;overflow:auto"><table><thead><tr><th>时间</th><th>模型</th><th>输入T</th><th>缓存T</th><th>输出T</th><th>停止原因</th></tr></thead><tbody id="tb"></tbody></table></div></div>
<script>
let ar=true,ch={};
async function load(){const r=await fetch('/data');return r.json();}
function fmt(n){return n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?(n/1e3).toFixed(1)+'K':String(n);}
function upd(s){
if(!s.total){['cnt','ch','in','out'].forEach(id=>document.getElementById(id).textContent='-');return;}
document.getElementById('cnt').textContent=s.total24h||0;
document.getElementById('ch').innerHTML=s.cacheRatio+'<span class="u">%</span>';
document.getElementById('in').innerHTML=fmt(s.totalIn);
document.getElementById('out').innerHTML=fmt(s.totalOut);
const bk=s.tsBuckets||[],lb=bk.map(b=>new Date(b.ts).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}));
if(ch.t){ch.t.data.labels=lb;ch.t.data.datasets[0].data=bk.map(b=>b.inT);ch.t.data.datasets[1].data=bk.map(b=>b.cachedT);ch.t.data.datasets[2].data=bk.map(b=>b.outT);ch.t.update('none');}
else{ch.t=new Chart(document.getElementById('tc'),{type:'bar',data:{labels:lb,datasets:[
{label:'输入',data:bk.map(b=>b.inT),backgroundColor:'#58a6ff',borderRadius:1},
{label:'缓存读取',data:bk.map(b=>b.cachedT),backgroundColor:'#a371f7',borderRadius:1},
{label:'输出',data:bk.map(b=>b.outT),backgroundColor:'#3fb950',borderRadius:1}]},
options:{responsive:true,maintainAspectRatio:false,
scales:{x:{ticks:{color:'#8b949e',maxTicksLimit:12},grid:{color:'#21262d'},stacked:true},y:{ticks:{color:'#8b949e',callback:fmt},grid:{color:'#21262d'},stacked:true}},
plugins:{legend:{labels:{color:'#8b949e',usePointStyle:true,boxWidth:8}}}}});}
if(ch.m){ch.m.data.labels=Object.keys(s.models);ch.m.data.datasets[0].data=Object.values(s.models);ch.m.update('none');}
else{ch.m=new Chart(document.getElementById('mc'),{type:'doughnut',data:{labels:Object.keys(s.models),datasets:[{data:Object.values(s.models),backgroundColor:['#58a6ff','#3fb950','#a371f7','#f0883e','#f85149']}]},
options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{labels:{color:'#8b949e',usePointStyle:true,boxWidth:8}}}}});}
}
function tbl(entries){
document.getElementById('tb').innerHTML=(entries||[]).slice(-100).reverse().map(e=>{
return'<tr><td>'+new Date(e.ts).toLocaleString('zh-CN')+'</td><td>'+e.model+'</td><td>'+fmt(e.inputTokens)+'</td><td>'+fmt(e.cachedTokens)+'</td><td>'+fmt(e.outputTokens)+'</td><td>'+e.stopReason+'</td></tr>';
}).join('')||'<tr><td colspan="6" style="text-align:center;padding:40px;color:#8b949e">暂无数据</td></tr>';
}
function toggle(){ar=!ar;const e=document.getElementById('rl');e.textContent=ar?'自动刷新 15s':'已暂停';e.className='ar '+(ar?'on':'off');}
async function rf(){try{const d=await load();upd(d.summary);tbl(d.entries);}catch(e){console.error(e);}}
async function loadCanary(){try{const r=await fetch('/canary');return r.json();}catch(e){return null;}}
function colorForScore(s){return s>=80?'g':s>=50?'w':'b';}

function updCanary(c){
  if(!c||!c.probes||c.probes.length===0){
    document.getElementById('cscore').innerHTML='<span class="u">等待中</span>';
    document.getElementById('clat').innerHTML='-';
    document.getElementById('canaryProbes').innerHTML='<span style="color:#8b949e;font-size:13px">首次探测进行中...</span>';
    return;
  }
  // Overall health: average of probe scores
  const avgScore=c.probes.reduce((s,p)=>s+p.avgScore,0)/c.probes.length;
  document.getElementById('cscore').innerHTML='<span class="'+colorForScore(avgScore)+'">'+Math.round(avgScore)+'</span><span class="u">%</span>';
  // Avg latency
  const avgLat=c.probes.reduce((s,p)=>s+p.avgLatency,0)/c.probes.length;
  document.getElementById('clat').innerHTML=(avgLat/1000).toFixed(1)+'<span class="u">s</span>';

  // Per-probe cards
  document.getElementById('canaryProbes').innerHTML=c.probes.map(p=>{
    const cls=colorForScore(p.avgScore);
    return'<div style="background:#161b22;border:1px solid #30363d;border-radius:6px;padding:10px;min-width:160px"><div style="font-size:12px;color:#8b949e;margin-bottom:4px">'+p.name+'</div><div style="font-size:22px;font-weight:600" class="'+cls+'">'+p.avgScore+'%</div><div style="font-size:11px;color:#8b949e;margin-top:2px">延迟 '+(p.avgLatency/1000).toFixed(1)+'s | 回复 '+p.avgLen+'字</div><div style="font-size:11px;color:#a371f7;margin-top:1px">思考 '+(p.avgThink||0)+'字</div></div>';
  }).join('');

  // History chart
  if(!c.history||c.history.length===0)return;
  const lb=c.history.map(h=>new Date(h.ts).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}));
  if(ch.c){
    ch.c.data.labels=lb;
    ch.c.data.datasets[0].data=c.history.map(h=>h.avgScore);
    ch.c.data.datasets[1].data=c.history.map(h=>h.avgLatency/1000);
    ch.c.update('none');
  }else{
    ch.c=new Chart(document.getElementById('cc'),{type:'line',data:{labels:lb,datasets:[
      {label:'健康分 %',data:c.history.map(h=>h.avgScore),borderColor:'#3fb950',borderWidth:2,pointRadius:0,tension:.3,yAxisID:'y'},
      {label:'延迟 s',data:c.history.map(h=>h.avgLatency/1000),borderColor:'#f0883e',borderWidth:1.5,pointRadius:0,tension:.3,borderDash:[4,2],yAxisID:'y1'}]},
      options:{responsive:true,maintainAspectRatio:false,
        scales:{
          x:{ticks:{color:'#8b949e',maxTicksLimit:12},grid:{color:'#21262d'}},
          y:{type:'linear',position:'left',min:0,max:105,ticks:{color:'#8b949e',callback:v=>v+'%'},grid:{color:'#21262d'}},
          y1:{type:'linear',position:'right',min:0,ticks:{color:'#8b949e',callback:v=>v.toFixed(1)+'s'},grid:{display:false}}
        },
        plugins:{legend:{labels:{color:'#8b949e',usePointStyle:true,boxWidth:8}}},
        interaction:{intersect:false,mode:'index'}
      }});
  }
}

async function rfAll(){await rf();const c=await loadCanary();updCanary(c);}
rfAll();setInterval(()=>{if(ar)rfAll();},15000);
</script></body></html>`;

// === HTTP server ===
const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/dashboard")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML);
    return;
  }

  if (req.method === "GET" && req.url === "/data") {
    const { entries, summary } = parseTranscripts();
    // Only send recent entries for table display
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
  // Warm the cache
  const { summary } = parseTranscripts();
  console.log(`[claude-mon] Loaded ${summary.total} entries, ${summary.total24h || 0} in last 24h`);
  // Start canary probes (needs CANARY_API_KEY or ANTHROPIC_AUTH_TOKEN env var)
  startCanary();
});
