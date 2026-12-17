// Cloudflare Worker: fast scalp alerts on Telegram (free-plan friendly).
// Every minute: handle Telegram commands and check tracked trades.
// In the 3 minutes after each 5m candle closes: scan the most active coins in 3 groups.
// Scalp rules (same as the chart page's Scalp mode):
//   1h trend up (close > 1h EMA 50, EMA 21 > EMA 50)
//   15m momentum (close > 15m EMA 21, EMA 9 > EMA 21)
//   5m breakout on the last closed candle: close > upper BB(20,2), > EMA 50, > VWAP, EMA 9 > EMA 21,
//   volume >= 3x its 20-bar average, not stretched (< 2.5 ATR above EMA 21, RSI <= 78),
//   stop = middle band, at least 1% away. Target 2R. Max hold 1 hour.
// State lives in a D1 table (strongly consistent, so alerts and commands are never doubled).
// Binance blocks Cloudflare's servers (HTTP 403/451), so candles come from MEXC, which uses the same API format
// and symbols. Prices track Binance closely; the alert says so. The probe below shows which sources are reachable.
const HOSTS = ['https://api.mexc.com'];
const BINANCE = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com', 'https://api2.binance.com', 'https://api3.binance.com'];
const ITV = { '1h': '60m' }; // MEXC names the hourly interval 60m
const PAGE = 'https://elitelegalgroup.github.io/market-charts/';
const GROUPS = 3, PER_GROUP = 14, MAX_TRADES = 5, HOLD_MS = 3600e3;
const DEFAULT_COINS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'SUIUSDT', 'ADAUSDT', 'PEPEUSDT', 'LINKUSDT', 'AVAXUSDT', 'WIFUSDT', 'ENAUSDT', 'TRXUSDT'];

async function get(p) {
  let err;
  for (const h of HOSTS) { try { const r = await fetch(h + p); if (r.ok) return await r.json(); err = new Error(`${h} HTTP ${r.status}`); } catch (e) { err = e; } }
  throw err;
}
const toC = a => ({ t: a[0] / 1000, open: +a[1], high: +a[2], low: +a[3], close: +a[4], volume: +a[5] });
const ema = (a, n) => { const k = 2 / (n + 1); let e; return a.map((v, i) => (e = i ? v * k + e * (1 - k) : v)); };
const avg = (a, from, to) => { let s = 0; for (let j = from; j <= to; j++) s += a[j]; return s / (to - from + 1); };
async function closed(s, itv, limit, sec) { const k = await get(`/api/v3/klines?symbol=${s}&interval=${ITV[itv] || itv}&limit=${limit}`); const now = Date.now() / 1000; return k.map(toC).filter(d => d.t + sec <= now); }

function breakout(c) {
  const n = c.length, i = n - 1; if (n < 60) return null;
  const cl = c.map(d => d.close), vol = c.map(d => d.volume), E9 = ema(cl, 9), E21 = ema(cl, 21), E50 = ema(cl, 50);
  const m = avg(cl, i - 19, i); let sd = 0; for (let j = i - 19; j <= i; j++) sd += (cl[j] - m) ** 2; sd = Math.sqrt(sd / 20);
  const day = Math.floor(c[i].t / 86400); let pv = 0, vv = 0; for (let j = i; j >= 0 && Math.floor(c[j].t / 86400) === day; j--) { pv += (c[j].high + c[j].low + c[j].close) / 3 * c[j].volume; vv += c[j].volume; }
  const vw = vv ? pv / vv : undefined, d = c[i], vm = avg(vol, i - 19, i);
  if (!(d.close > m + 2 * sd && d.close > E50[i] && vw !== undefined && d.close > vw && E9[i] > E21[i])) return null;
  const volx = d.volume / vm; if (volx < 3) return null;
  let atr = 0; for (let j = i - 13; j <= i; j++) atr += Math.max(c[j].high - c[j].low, Math.abs(c[j].high - c[j - 1].close), Math.abs(c[j].low - c[j - 1].close)); atr /= 14;
  let g = 0, l = 0; for (let j = 1; j < n; j++) { const ch = cl[j] - cl[j - 1], u = Math.max(ch, 0), w = Math.max(-ch, 0); if (j <= 14) { g += u; l += w; if (j === 14) { g /= 14; l /= 14; } } else { g = (g * 13 + u) / 14; l = (l * 13 + w) / 14; } }
  const rsi = l ? 100 - 100 / (1 + g / l) : 100;
  if (d.close - E21[i] > 2.5 * atr || rsi > 78) return null;
  const entry = d.close, risk = entry - m; if (!(risk > 0) || risk / entry < 0.01) return null;
  return { t: d.t, entry, stop: m, riskPct: risk / entry * 100, target: entry + 2 * risk, volx, rsi };
}
// "All setups" (chart page): Breakout = close > upper band, > EMA 50, volume > 1.5x, in an uptrend
// (above EMA 50 and VWAP, EMA 9 > EMA 21), not stretched; stop just under min(VWAP, EMA 50).
// Pullback = uptrend, previous low touched EMA 21 / VWAP, green close above EMA 9 on above-average volume;
// stop under the last 3 lows. Only the last closed candle counts.
function setups(c) {
  const n = c.length, i = n - 1; if (n < 60) return null;
  const cl = c.map(d => d.close), vol = c.map(d => d.volume), E9 = ema(cl, 9), E21 = ema(cl, 21), E50 = ema(cl, 50);
  const m = avg(cl, i - 19, i); let sd = 0; for (let j = i - 19; j <= i; j++) sd += (cl[j] - m) ** 2; sd = Math.sqrt(sd / 20);
  const vwapAt = k => { const day = Math.floor(c[k].t / 86400); let pv = 0, vv = 0; for (let j = k; j >= 0 && Math.floor(c[j].t / 86400) === day; j--) { pv += (c[j].high + c[j].low + c[j].close) / 3 * c[j].volume; vv += c[j].volume; } return vv ? pv / vv : undefined; };
  const vw = vwapAt(i), vwp = vwapAt(i - 1), d = c[i], vm = avg(vol, i - 19, i);
  if (vw === undefined) return null;
  let atr = 0; for (let j = i - 13; j <= i; j++) atr += Math.max(c[j].high - c[j].low, Math.abs(c[j].high - c[j - 1].close), Math.abs(c[j].low - c[j - 1].close)); atr /= 14;
  let g = 0, l = 0; for (let j = 1; j < n; j++) { const ch = cl[j] - cl[j - 1], u = Math.max(ch, 0), w = Math.max(-ch, 0); if (j <= 14) { g += u; l += w; if (j === 14) { g /= 14; l /= 14; } } else { g = (g * 13 + u) / 14; l = (l * 13 + w) / 14; } }
  const rsi = l ? 100 - 100 / (1 + g / l) : 100, p = d.close;
  const up = p > E50[i] && p > vw && E9[i] > E21[i];
  if (!up || p - E21[i] > 2.5 * atr || rsi > 78) return null;
  let type = null, stop;
  if (p > m + 2 * sd && d.volume > 1.5 * vm) { type = 'Breakout'; stop = Math.min(vw, E50[i]) - 0.1 * atr; }
  else { const lvl = Math.max(E21[i - 1] || 0, vwp || 0); if (c[i - 1].low <= lvl * 1.001 && d.close > d.open && d.close > E9[i] && d.volume > vm) { type = 'Pullback'; stop = Math.min(c[i].low, c[i - 1].low, c[i - 2].low) - 0.1 * atr; } }
  if (!type || !(stop < p)) return null;
  const r = p - stop;
  return { type, t: d.t, entry: p, stop, riskPct: r / p * 100, t2: p + 2 * r, t3: p + 3 * r, volx: d.volume / vm, rsi };
}
const trendUp1h = h => { const cl = h.map(d => d.close), e21 = ema(cl, 21), e50 = ema(cl, 50), i = cl.length - 1; return cl[i] > e50[i] && e21[i] > e50[i]; };
const momentum15 = h => { const cl = h.map(d => d.close), e9 = ema(cl, 9), e21 = ema(cl, 21), i = cl.length - 1; return cl[i] > e21[i] && e9[i] > e21[i]; };

// ---------- Telegram ----------
const tg = (env, method, body) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).catch(() => null);
const send = (env, chat, text) => tg(env, 'sendMessage', { chat_id: chat, text, disable_web_page_preview: true });
const fmt = p => { p = +p; const d = p >= 1000 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.01 ? 6 : 8; return p.toFixed(d); };
const sym = s => { s = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return s && !s.endsWith('USDT') ? s + 'USDT' : s; };
const clock = ms => new Date(ms).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', timeZone: 'Australia/Sydney' });
const HELP = 'Commands:\n/track COIN ENTRY [STOP] [TARGET]: watch a trade and alert you at the stop, target or after 1 hour. If you leave out STOP, the last signal\'s stop is used.\n/trades: your tracked trades\n/close COIN: stop tracking\n/all on|off: Breakout and Pullback alerts on the top gainers\n/report [days]: paper-trading results (every alert is traded on paper automatically; daily report at 8pm)\n/status: scanner status\n/stop: unsubscribe';

async function handleUpdates(env, st) {
  const r = await tg(env, 'getUpdates', { offset: (st.upd || 0) + 1, timeout: 0, allowed_updates: ['message'] });
  if (!r || !r.ok) return false;
  let changed = false;
  for (const u of r.result) {
    st.upd = Math.max(st.upd || 0, u.update_id); changed = true;
    const msg = u.message; if (!msg || !msg.chat || msg.chat.type !== 'private') continue;
    const id = String(msg.chat.id), parts = (msg.text || '').trim().split(/\s+/), cmd = (parts[0] || '').toLowerCase().replace(/@.*/, '');
    if (cmd === '/start') {
      if (!st.chats.includes(id)) st.chats.push(id);
      await send(env, id, `Subscribed. You'll get:\n• ⚡ Scalp entries (1h → 15m → 5m), checked every minute on the ${PER_GROUP * GROUPS} most active coins\n• 🟢🔵 Breakouts and Pullbacks on the top gainers (All setups; /all off to stop)\n• ★ 4h quality breakouts\n• 📊 A daily 8pm report of how all alerts would have done (paper trading)\nEach alert gives the entry, stop loss and take-profit.\n\n${HELP}\n\nAlerts are analysis, not financial advice.`);
    } else if (cmd === '/stop') { st.chats = st.chats.filter(c => c !== id); await send(env, id, 'Unsubscribed. Send /start to subscribe again.'); }
    else if (cmd === '/status') {
      await send(env, id, `Scanner running. Last scan ${st.lastScan ? clock(st.lastScan) : 'not yet'}${st.health ? ` (${st.health.ok}/${st.health.of} coins loaded)` : ''} · watching ${(st.coins && st.coins.list || DEFAULT_COINS).length} active coins + ${((st.coins && st.coins.gainers) || []).slice(0, 26).length} top gainers · all-setups alerts ${(st.allOff || []).includes(id) ? 'off' : 'on'} · ${st.chats.length} subscriber(s) · ${(st.trades[id] || []).length} tracked trade(s).`);
    } else if (cmd === '/track') {
      const s = sym(parts[1]), en = +parts[2]; let sp = +parts[3], tp = +parts[4];
      const last = st.lastSig && st.lastSig[s];
      if (!s || !(en > 0)) { await send(env, id, 'Usage: /track COIN ENTRY [STOP] [TARGET], e.g. /track SOL 123.4 or /track SOL 123.4 121.9 126.4'); continue; }
      if (!(sp > 0) && last && Date.now() - last.at < 2 * 3600e3) sp = last.stop;
      if (!(sp > 0 && sp < en)) { await send(env, id, `I need a stop below your entry, e.g. /track ${s.replace(/USDT$/, '')} ${en} ${fmt(en * 0.99)}`); continue; }
      if (!(tp > en)) tp = en + 2 * (en - sp);
      const all = Object.values(st.trades).reduce((a, b) => a + b.length, 0);
      if (all >= MAX_TRADES) { await send(env, id, `The free scanner can watch ${MAX_TRADES} trades at once. Close one with /close COIN first.`); continue; }
      (st.trades[id] = st.trades[id] || []).push({ s, entry: en, stop: sp, target: tp, at: Date.now(), chk: Date.now() });
      await send(env, id, `Tracking ${s.replace(/USDT$/, '')}: entry ${fmt(en)}, stop ${fmt(sp)}, target ${fmt(tp)}. I'll message you at the stop, the target, or at ${clock(Date.now() + HOLD_MS)} (1 hour).`);
    } else if (cmd === '/trades') {
      const t = st.trades[id] || [];
      await send(env, id, t.length ? t.map(x => `${x.s.replace(/USDT$/, '')}: entry ${fmt(x.entry)}, stop ${fmt(x.stop)}, target ${fmt(x.target)}, time limit ${clock(x.at + HOLD_MS)}`).join('\n') : 'No tracked trades. Use /track COIN ENTRY.');
    } else if (cmd === '/close') {
      const s = sym(parts[1]); const before = (st.trades[id] || []).length;
      st.trades[id] = (st.trades[id] || []).filter(x => x.s !== s);
      await send(env, id, before > st.trades[id].length ? `Stopped tracking ${s.replace(/USDT$/, '')}.` : `No tracked trade for ${s.replace(/USDT$/, '') || 'that coin'}.`);
    } else if (cmd === '/report') {
      const days = Math.min(30, Math.max(1, +parts[1] || 1));
      await send(env, id, reportText(st, Date.now() - days * 864e5, `Paper-trading report (last ${days} day${days > 1 ? 's' : ''})`));
    } else if (cmd === '/all') {
      const on = (parts[1] || '').toLowerCase() !== 'off'; st.allOff = (st.allOff || []).filter(c => c !== id); if (!on) st.allOff.push(id);
      await send(env, id, on ? 'All-setups alerts (Breakout and Pullback on the top gainers) are ON.' : 'All-setups alerts are OFF. You still get scalp and 4h alerts. Send /all on to turn them back on.');
    } else if (cmd === '/help') await send(env, id, HELP);
  }
  if (r.result.length) await tg(env, 'getUpdates', { offset: st.upd + 1, limit: 1, timeout: 0 });
  return changed;
}

async function checkTrades(env, st) {
  let changed = false;
  for (const [chat, list] of Object.entries(st.trades)) {
    const keep = [];
    for (const t of list) {
      let exit = null;
      try {
        const k = await get(`/api/v3/klines?symbol=${t.s}&interval=1m&startTime=${t.chk}&limit=60`);
        for (const a of k) {
          const tm = a[0], o = +a[1], hi = +a[2], lo = +a[3];
          if (lo <= t.stop) { exit = { why: 'Stop loss hit', px: Math.min(t.stop, o) }; break; }
          if (hi >= t.target) { exit = { why: 'Take-profit hit', px: Math.max(t.target, o) }; break; }
          if (tm + 60000 <= Date.now()) { t.chk = tm + 60000; changed = true; }
          t.last = +a[4];
        }
      } catch (e) { keep.push(t); continue; }
      if (!exit && Date.now() - t.at >= HOLD_MS) exit = { why: '1 hour is up: exit now', px: t.last || t.entry };
      if (exit) {
        const r = (exit.px - t.entry) / (t.entry - t.stop), pc = (exit.px / t.entry - 1) * 100;
        await send(env, chat, `${exit.why.startsWith('Take') ? '✅' : exit.why.startsWith('Stop') ? '🛑' : '⏰'} EXIT ${t.s.replace(/USDT$/, '')}: ${exit.why}\nPrice ${fmt(exit.px)} (${pc >= 0 ? '+' : ''}${pc.toFixed(2)}%, ${r >= 0 ? '+' : ''}${r.toFixed(2)}R before fees)`);
        changed = true;
      } else keep.push(t);
    }
    st.trades[chat] = keep;
  }
  return changed;
}

async function scan(env, st, group) {
  const coins = (st.coins && st.coins.list && st.coins.list.length ? st.coins.list : DEFAULT_COINS).slice(0, GROUPS * PER_GROUP);
  const mine = coins.filter((_, i) => i % GROUPS === group);
  const found = [];let okN = 0, lastErr = '';
  await Promise.all(mine.map(async s => {
    try { const c = await closed(s, '5m', 300, 300); okN++; const b = breakout(c); if (b) found.push({ s, ...b, live: null }); } catch (e) { lastErr = String(e.message || e).slice(0, 120); }
  }));
  st.health = { at: Date.now(), group, ok: okN, of: mine.length, err: lastErr, found: found.length };
  const out = [];
  for (const f of found.slice(0, 4)) {
    try {
      const h15 = await closed(f.s, '15m', 60, 900); if (!momentum15(h15)) continue;
      const h1 = await closed(f.s, '1h', 120, 3600); if (!trendUp1h(h1)) continue;
      out.push(f);
    } catch (e) {}
  }
  let changed = false;
  for (const f of out) {
    const key = `${f.s}|${f.t}`; if (st.sent[key]) continue; st.sent[key] = Date.now(); changed = true;
    st.lastSig = st.lastSig || {}; st.lastSig[f.s] = { stop: f.stop, target: f.target, at: Date.now() };
    paperOpen(st, f, 'Scalp', f.target, HOLD_MS);
    const c = f.s.replace(/USDT$/, '');
    const text = `⚡ Scalp entry: ${c}/USDT (5m)\nEntry ≈ ${fmt(f.entry)}\nStop loss ${fmt(f.stop)} (${f.riskPct.toFixed(1)}% risk)\nTake profit (2R) ${fmt(f.target)}\nExit by ${clock(Date.now() + HOLD_MS)} if neither is hit\nVolume ${f.volx.toFixed(1)}× · RSI ${Math.round(f.rsi)} · 1h and 15m trending up\n(Levels from MEXC prices, usually within 0.1% of Binance. Check the Binance price before entering.)\n\nTook it? Send: /track ${c} YOUR_ENTRY\nCheck the chart: ${PAGE}`;
    for (const chat of st.chats) await send(env, chat, text);
  }
  for (const [k, v] of Object.entries(st.sent)) if (Date.now() - v > 2 * 864e5) { delete st.sent[k]; changed = true; }
  st.lastScan = Date.now();
  return changed;
}

// ---------- Paper trading ----------
// Every alert is "taken" on paper at the alert's entry with its stop and 2R target, Binance's 0.1% fee each way.
// Exits: stop, target, or time limit (Scalp 1 hour, Breakout/Pullback 2 hours). Checked on 1-minute candles.
const FEE = 0.001, PAPER_MAX_CHECKS = 10, PAPER_MAX_OPEN = 40;
function paperOpen(st, f, type, target, holdMs) {
  st.paper = st.paper || []; if (st.paper.length >= PAPER_MAX_OPEN) return;
  st.paper.push({ s: f.s, type, entry: f.entry, stop: f.stop, target, at: Date.now(), chk: (f.t + 300) * 1000, hold: holdMs });
}
function paperResult(t, px, why) {
  const risk = t.entry - t.stop, r = (px - t.entry) / risk - (t.entry + px) * FEE / risk, pct = (px / t.entry - 1) * 100 - 2 * FEE * 100;
  return { s: t.s, type: t.type, entry: t.entry, exit: px, r, pct, why, openedAt: t.at, closedAt: Date.now() };
}
async function checkPaper(env, st) {
  const open = st.paper || []; if (!open.length) return false;
  open.sort((a, b) => a.chk - b.chk);
  const keep = [], log = st.paperLog = st.paperLog || [];
  let n = 0;
  for (const t of open) {
    if (n >= PAPER_MAX_CHECKS) { keep.push(t); continue; }
    n++; let done = null;
    try {
      const k = await get(`/api/v3/klines?symbol=${t.s}&interval=1m&startTime=${t.chk}&limit=500`);
      for (const a of k) {
        const tm = a[0], o = +a[1], hi = +a[2], lo = +a[3], cl = +a[4];
        if (tm + 60000 > Date.now()) break; // only closed minutes
        if (tm >= t.at + t.hold) { done = paperResult(t, o, 'time'); break; }
        if (lo <= t.stop) { done = paperResult(t, Math.min(t.stop, o), 'stop'); break; }
        if (hi >= t.target) { done = paperResult(t, Math.max(t.target, o), 'target'); break; }
        t.chk = tm + 60000; t.last = cl;
      }
    } catch (e) {}
    if (done) log.push(done); else keep.push(t);
  }
  st.paper = keep; if (log.length > 600) st.paperLog = log.slice(-600);
  return true;
}
function summarize(list) {
  if (!list.length) return null;
  const w = list.filter(x => x.r > 0).length, R = list.reduce((a, x) => a + x.r, 0), P = list.reduce((a, x) => a + x.pct, 0);
  return { n: list.length, win: w / list.length * 100, avg: R / list.length, tot: R, pct: P };
}
const sgn = x => (x >= 0 ? '+' : '') + x.toFixed(2);
function reportText(st, sinceMs, title) {
  const all = (st.paperLog || []).filter(x => x.closedAt >= sinceMs);
  const line = (name, l) => { const x = summarize(l); return x ? `${name}: ${x.n} trades · ${x.win.toFixed(0)}% wins · avg ${sgn(x.avg)}R · total ${sgn(x.tot)}R (${sgn(x.pct)}% if 1 unit each)` : `${name}: no closed trades`; };
  const types = ['Scalp', 'Breakout', 'Pullback'];
  const ever = st.paperLog || [];
  return `📊 ${title}\n` + line('All signals', all) + '\n' + types.map(t => line(t, all.filter(x => x.type === t))).join('\n')
    + `\n\nOpen paper trades: ${(st.paper || []).length}`
    + `\nSince paper trading started (${ever.length ? new Date(ever[0].openedAt).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'Australia/Sydney' }) : 'today'}): ` + (summarize(ever) ? `${summarize(ever).n} trades, avg ${sgn(summarize(ever).avg)}R, total ${sgn(summarize(ever).tot)}R` : 'no closed trades yet')
    + '\n\nPaper trades: each alert taken at its entry with its stop and 2R target, Binance 0.1% fee each way. R = profit measured in units of risk. Not real money.';
}
function sydneyHM(ms) { const p = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)); return { h: +p.find(x => x.type === 'hour').value, m: +p.find(x => x.type === 'minute').value }; }

async function scanGainers(env, st, half) {
  const g = (st.coins && st.coins.gainers) || []; if (!g.length) return false;
  const mine = g.slice(0, 26).filter((_, i) => i % 2 === half);
  const found = []; let okN = 0;
  await Promise.all(mine.map(async s => { try { const c = await closed(s, '5m', 300, 300); okN++; const x = setups(c); if (x) found.push({ s, ...x }); } catch (e) {} }));
  st.healthG = { at: Date.now(), ok: okN, of: mine.length, found: found.length };
  const subs = st.chats.filter(c => !(st.allOff || []).includes(c));
  for (const f of found) {
    const key = `G|${f.s}|${f.type}|${f.t}`; if (st.sent[key]) continue; st.sent[key] = Date.now();
    st.lastSig = st.lastSig || {}; st.lastSig[f.s] = { stop: f.stop, target: f.t2, at: Date.now() };
    paperOpen(st, f, f.type, f.t2, 2 * HOLD_MS);
    const c = f.s.replace(/USDT$/, '');
    const text = `${f.type === 'Breakout' ? '🟢' : '🔵'} ${f.type} (All setups): ${c}/USDT (5m, top gainer)\nEntry ≈ ${fmt(f.entry)}\nStop loss ${fmt(f.stop)} (${f.riskPct.toFixed(1)}% risk)\nTarget 2R ${fmt(f.t2)} · 3R ${fmt(f.t3)}\nVolume ${f.volx.toFixed(1)}× · RSI ${Math.round(f.rsi)}\n(MEXC prices, check Binance before entering. /all off to stop these.)\n\nTook it? Send: /track ${c} YOUR_ENTRY`;
    for (const chat of subs) await send(env, chat, text);
  }
  return true;
}

async function dbGet(env, k) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)').run(); return env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first('v'); }
async function dbPut(env, k, v) { await env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, v).run(); }

async function run(env) {
  if (!env.TELEGRAM_BOT_TOKEN) { console.log('No TELEGRAM_BOT_TOKEN'); return; }
  const raw = await dbGet(env, 'state');
  const coinsRaw = await dbGet(env, 'coins');
  const st = { upd: 0, chats: [], sent: {}, trades: {}, ...(raw ? JSON.parse(raw) : {}) };
  st.coins = coinsRaw ? JSON.parse(coinsRaw) : null;
  let changed = await handleUpdates(env, st);
  if (Object.values(st.trades).some(l => l.length)) changed = (await checkTrades(env, st)) || changed;
  await checkPaper(env, st);
  const hm = sydneyHM(Date.now()), today = new Date().toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney' });
  if (hm.h === 20 && st.reportDay !== today) {
    st.reportDay = today;
    const text = reportText(st, Date.now() - 864e5, 'Daily paper-trading report (last 24 hours)');
    for (const chat of st.chats) await send(env, chat, text);
  }
  const m5 = Math.floor(Date.now() / 60000) % 5;
  if (m5 < GROUPS) changed = (await scan(env, st, m5)) || changed;
  else changed = (await scanGainers(env, st, m5 - GROUPS)) || changed;
  delete st.coins;
  await dbPut(env, 'state', JSON.stringify(st));
}

async function keyOf(token) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    const ok = env.TELEGRAM_BOT_TOKEN && req.headers.get('x-key') === await keyOf(env.TELEGRAM_BOT_TOKEN);
    if (url.pathname === '/subscribers' && ok) { const st = JSON.parse(await dbGet(env, 'state') || '{}'); return Response.json(st.chats || []); }
    if (url.pathname === '/coins' && req.method === 'POST' && ok) {
      const body = await req.json(), clean = a => (a || []).filter(s => /^[A-Z0-9]{2,20}USDT$/.test(s));
      let list = clean(Array.isArray(body) ? body : body.active), gainers = clean(Array.isArray(body) ? [] : body.gainers);
      // Keep only coins MEXC can serve (some Binance coins aren't listed there).
      try { const ok = new Set((await (await fetch('https://api.mexc.com/api/v3/defaultSymbols')).json()).data || []); if (ok.size) { list = list.filter(s => ok.has(s)); gainers = gainers.filter(s => ok.has(s)); } } catch (e) {}
      list = list.slice(0, GROUPS * PER_GROUP); gainers = gainers.slice(0, 26);
      await dbPut(env, 'coins', JSON.stringify({ list, gainers, at: Date.now() }));
      return Response.json({ ok: true, n: list.length, gainers: gainers.length });
    }
    if (url.pathname === '/probe') {
      const out = {};
      for (const h of BINANCE) { try { const r = await fetch(h + '/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=2'); out[h] = r.status; } catch (e) { out[h] = String(e.message || e).slice(0, 60); } }
      const alt = { mexc: 'https://api.mexc.com/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=2', okx: 'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=5m&limit=2', bybit: 'https://api.bybit.com/v5/market/kline?category=spot&symbol=BTCUSDT&interval=5&limit=2', kucoin: 'https://api.kucoin.com/api/v1/market/candles?type=5min&symbol=BTC-USDT', gate: 'https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=BTC_USDT&interval=5m&limit=2', bitget: 'https://api.bitget.com/api/v2/spot/market/candles?symbol=BTCUSDT&granularity=5min&limit=2' };
      for (const [k, u] of Object.entries(alt)) { try { const r = await fetch(u); out[k] = r.status; } catch (e) { out[k] = String(e.message || e).slice(0, 60); } }
      out.colo = (req.cf && req.cf.colo) || null;
      return Response.json(out);
    }
    return new Response('Scalp signals worker is running.');
  },
};
