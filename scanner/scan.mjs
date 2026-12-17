// Quality-mode scanner for Binance USDT pairs. Sends Telegram messages for new
// quality breakouts and when the BTC market filter turns on or off.
// Same rules as the chart page's Quality mode:
//   strategy B breakout (close > upper BB 20/2, > EMA 50, > VWAP, EMA 9 > EMA 21)
//   volume >= 3x its 20-bar average, stop at BB middle >= 1% away, not stretched,
//   coin 1h trend up (close > 1h EMA 50, EMA 21 > EMA 50),
//   BTC above its 1h EMA 21 and its ~50-day average (EMA 1200 on 1h).
import fs from 'node:fs';
import path from 'node:path';

const TF = process.env.TF || '4h';
const MIN_VOL = +(process.env.MIN_VOL || 1e6);
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const FIXED_CHATS = (process.env.TELEGRAM_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
const STATE_FILE = process.env.STATE_FILE || '.state/state.json';
const PAGE = 'https://elitelegalgroup.github.io/market-charts/';
// When the Cloudflare worker is set, it owns Telegram commands (/start etc.); this scanner only sends
// 4h signals to the worker's subscribers and gives the worker its list of the most active coins.
const WORKER_URL = (process.env.WORKER_URL || '').replace(/\/$/, '');
import crypto from 'node:crypto';
const workerKey = () => crypto.createHash('sha256').update(TOKEN).digest('hex');
async function workerSubscribers() { const r = await fetch(WORKER_URL + '/subscribers', { headers: { 'x-key': workerKey() } }); if (!r.ok) throw new Error('worker HTTP ' + r.status); return (await r.json()).map(String); }
async function workerCoins(list) { const r = await fetch(WORKER_URL + '/coins', { method: 'POST', headers: { 'x-key': workerKey(), 'content-type': 'application/json' }, body: JSON.stringify(list) }); console.log('Sent coins to worker:', r.status, await r.text()); }
const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com', 'https://api2.binance.com', 'https://api3.binance.com'];
const TF_SEC = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };

let getImpl = async p => {
  let err;
  for (const h of HOSTS) {
    try { const r = await fetch(h + p); if (r.ok) return r.json(); err = new Error(`${h} HTTP ${r.status}`); } catch (e) { err = e; }
  }
  throw err;
};
export const setGet = f => { getImpl = f; };
const get = p => getImpl(p);

// ---------- indicators ----------
export const toC = a => ({ t: a[0] / 1000, open: +a[1], high: +a[2], low: +a[3], close: +a[4], volume: +a[5] });
export const ema = (a, n) => { const k = 2 / (n + 1); let e; return a.map((v, i) => (e = i ? v * k + e * (1 - k) : v)); };
const smaAt = (a, n, i) => { let s = 0; for (let j = i - n + 1; j <= i; j++) s += a[j]; return s / n; };
function vwapAt(c, i) { const day = Math.floor(c[i].t / 86400); let pv = 0, v = 0; for (let j = i; j >= 0 && Math.floor(c[j].t / 86400) === day; j--) { pv += (c[j].high + c[j].low + c[j].close) / 3 * c[j].volume; v += c[j].volume; } return v ? pv / v : undefined; }
function rsiAt(c, n = 14) { let g = 0, l = 0; for (let i = 1; i < c.length; i++) { const ch = c[i].close - c[i - 1].close, u = Math.max(ch, 0), w = Math.max(-ch, 0); if (i <= n) { g += u; l += w; if (i === n) { g /= n; l /= n; } } else { g = (g * (n - 1) + u) / n; l = (l * (n - 1) + w) / n; } } return l ? 100 - 100 / (1 + g / l) : 100; }
function atrAt(c, i, n = 14) { let s = 0; for (let j = i - n + 1; j <= i; j++) s += Math.max(c[j].high - c[j].low, Math.abs(c[j].high - c[j - 1].close), Math.abs(c[j].low - c[j - 1].close)); return s / n; }

// c = closed candles only. Returns a signal object if the LAST closed candle is a quality breakout.
export function quality(c) {
  const n = c.length, i = n - 1; if (n < 60) return null;
  const cl = c.map(d => d.close), vol = c.map(d => d.volume);
  const E9 = ema(cl, 9), E21 = ema(cl, 21), E50 = ema(cl, 50);
  const m = smaAt(cl, 20, i); let sd = 0; for (let j = i - 19; j <= i; j++) sd += (cl[j] - m) ** 2; sd = Math.sqrt(sd / 20);
  const bu = m + 2 * sd, bm = m, vm = smaAt(vol, 20, i), vw = vwapAt(c, i), d = c[i];
  if (!(d.close > bu && d.close > E50[i] && vw !== undefined && d.close > vw && E9[i] > E21[i])) return null;
  const volx = d.volume / vm; if (volx < 3) return null;
  const atr = atrAt(c, i), rsi = rsiAt(c);
  if (d.close - E21[i] > 2.5 * atr || rsi > 78) return null; // stretched
  const entry = d.close, risk = entry - bm; if (!(risk > 0) || risk / entry < 0.01) return null;
  return { t: d.t, entry, stop: bm, riskPct: risk / entry * 100, t2: entry + 2 * risk, t3: entry + 3 * risk, volx, rsi };
}
export function h1TrendUp(h) { const cl = h.map(d => d.close), e21 = ema(cl, 21), e50 = ema(cl, 50), i = cl.length - 1; return cl[i] > e50[i] && e21[i] > e50[i]; }
export function marketState(h) { const cl = h.map(d => d.close), e21 = ema(cl, 21), ed = ema(cl, 1200), i = cl.length - 1; return { p: cl[i], h1: cl[i] > e21[i], d: cl[i] > ed[i], avg: ed[i] }; }

async function klines(s, itv, n) {
  let out = [], end;
  while (out.length < n + 1) {
    const lim = Math.min(1000, n + 1 - out.length);
    const k = await get(`/api/v3/klines?symbol=${s}&interval=${itv}&limit=${lim}` + (end ? `&endTime=${end}` : ''));
    if (!k.length) break; out = k.concat(out); end = k[0][0] - 1; if (k.length < lim) break;
  }
  // drop the candle still forming
  const now = Date.now() / 1000, sec = itv === '1h' ? 3600 : TF_SEC[itv];
  return out.map(toC).filter(d => d.t + sec <= now);
}
async function pool(arr, k, fn) { let i = 0; await Promise.all(Array.from({ length: k }, async () => { while (i < arr.length) await fn(arr[i++]); })); }

// ---------- Telegram ----------
async function tg(method, body) {
  if (!TOKEN) { console.log('No TELEGRAM_BOT_TOKEN set'); return null; }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json().catch(() => null);
}
const send = (chat, text) => tg('sendMessage', { chat_id: chat, text, disable_web_page_preview: true });
const fmt = p => { p = +p; const d = p >= 1000 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.01 ? 6 : 8; return p.toFixed(d); };
const usd = x => '$' + Math.round(x).toLocaleString('en-US');
const mktText = M => `Market: ${M.h1 && M.d ? 'OK for longs ✅' : 'not OK for longs ⛔'}\nBTC ${usd(M.p)} is ${M.d ? 'above' : 'below'} its 50-day average (${usd(M.avg)}) and ${M.h1 ? 'above' : 'below'} its 1-hour EMA 21.`;

async function handleUpdates(state, M) {
  if (!TOKEN) return;
  const r = await tg('getUpdates', { offset: (state.upd || 0) + 1, timeout: 0, allowed_updates: ['message'] });
  if (!r || !r.ok) { console.log('getUpdates failed', r && r.description); return; }
  console.log(`Telegram: ${r.result.length} new update(s)` + r.result.map(u => ` [${Object.keys(u).filter(k => k !== 'update_id').join(',')}${u.message ? ' ' + (u.message.chat && u.message.chat.type) + ' ' + JSON.stringify((u.message.text || '').slice(0, 10)) : ''}]`).join(''));
  for (const u of r.result) {
    state.upd = Math.max(state.upd || 0, u.update_id);
    const msg = u.message; if (!msg || !msg.chat || msg.chat.type !== 'private') continue;
    const id = String(msg.chat.id), text = (msg.text || '').trim().toLowerCase();
    if (text.startsWith('/start')) {
      if (!state.chats.includes(id)) state.chats.push(id);
      await send(id, `Subscribed to quality breakout signals (${TF} chart, Binance USDT pairs, checked every 15 minutes).\n\n${M ? mktText(M) : ''}\n\nSend /status any time, or /stop to unsubscribe. Signals are analysis, not financial advice.`);
    } else if (text.startsWith('/stop')) {
      state.chats = state.chats.filter(c => c !== id);
      await send(id, 'Unsubscribed. Send /start to subscribe again.');
    } else if (text.startsWith('/status')) {
      await send(id, `${M ? mktText(M) : 'Could not check the market.'}\nLast scan: ${state.lastScan ? new Date(state.lastScan).toUTCString() : 'never'} (${state.lastCount || 0} coins).`);
    }
  }
}

// ---------- main ----------
async function main() {
  let state = { sent: {}, chats: [], mkt: null, upd: 0 };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
  const chats = () => [...new Set([...FIXED_CHATS, ...state.chats])];

  let M = null;
  try { M = marketState(await klines('BTCUSDT', '1h', 2300)); } catch (e) { console.log('BTC fetch failed:', e.message); }
  if (WORKER_URL && TOKEN) {
    try { const subs = await workerSubscribers(); state.chats = [...new Set([...state.chats, ...subs])]; console.log(`Worker subscribers: ${subs.length}`); }
    catch (e) { console.log('Could not read worker subscribers:', e.message); }
  } else await handleUpdates(state, M);
  if (!M) { if (!state.errSent) { for (const c of chats()) await send(c, '⚠️ Signal scanner could not reach Binance this run. It will keep retrying.'); state.errSent = true; } save(state); process.exitCode = 1; return; }
  state.errSent = false;

  const ok = M.h1 && M.d, was = state.mkt;
  if (was !== null && was !== undefined && was !== ok) for (const c of chats()) await send(c, (ok ? '✅ Market filter ON: quality long signals are back on.\n' : '⛔ Market filter OFF: no quality long signals until BTC recovers.\n') + mktText(M));
  state.mkt = ok;

  const tick = await get('/api/v3/ticker/24hr');
  const coins = tick.filter(x => x.symbol.endsWith('USDT') && !/(UP|DOWN|BULL|BEAR)USDT$/.test(x.symbol)
    && !/^(USDC|FDUSD|TUSD|USDP|DAI|BUSD|USD1|RWUSD|USDE|PYUSD|EUR|AEUR|EURI|BFUSD|XUSD|USDS|USTC|PAXG|XAUT)USDT$/.test(x.symbol)
    && !(Math.abs(+x.lastPrice - 1) < 0.03 && +x.highPrice / +x.lowPrice < 1.01) && +x.quoteVolume >= MIN_VOL && +x.lastPrice > 0);
  state.lastScan = Date.now(); state.lastCount = coins.length;
  if (WORKER_URL && TOKEN) {
    const active = coins.filter(x => +x.quoteVolume >= 2e6).sort((a, b) => (+b.highPrice / +b.lowPrice) - (+a.highPrice / +a.lowPrice)).slice(0, 70).map(x => x.symbol); // the worker keeps the first 42 that MEXC lists
    const gainers = coins.filter(x => +x.quoteVolume >= 1e6).sort((a, b) => +b.priceChangePercent - +a.priceChangePercent).slice(0, 40).map(x => x.symbol);
    try { await workerCoins({ active, gainers }); } catch (e) { console.log('Could not send coins to worker:', e.message); }
  }
  console.log(`Market ok=${ok} BTC=${M.p} avg50d=${M.avg.toFixed(0)}; scanning ${coins.length} coins on ${TF}`);

  const found = [];
  if (ok) {
    await pool(coins, 8, async x => {
      try {
        const c = await klines(x.symbol, TF, 300); const q = quality(c); if (!q) return;
        const h = await klines(x.symbol, '1h', 150); if (!h1TrendUp(h)) return;
        found.push({ s: x.symbol, chg: +x.priceChangePercent, ...q });
      } catch (e) { console.log(x.symbol, e.message); }
    });
  }
  for (const f of found) {
    const key = `${f.s}|${TF}|${f.t}`; if (state.sent[key]) continue; state.sent[key] = Date.now();
    const text = `★ Quality breakout: ${f.s.replace(/USDT$/, '')}/USDT (${TF})\n`
      + `Entry ≈ ${fmt(f.entry)} (next candle open)\nStop ${fmt(f.stop)} (${f.riskPct.toFixed(1)}% risk)\nTarget 2R ${fmt(f.t2)} · 3R ${fmt(f.t3)}\n`
      + `Volume ${f.volx.toFixed(1)}× · RSI ${Math.round(f.rsi)} · 24h ${f.chg >= 0 ? '+' : ''}${f.chg.toFixed(1)}%\n`
      + `Exit: stop, 3R target, or after 48 candles.\nCheck the chart first: ${PAGE}\nAnalysis, not financial advice.`;
    for (const c of chats()) await send(c, text);
    console.log('sent', key);
  }
  // forget alerts older than 14 days
  for (const [k, v] of Object.entries(state.sent)) if (Date.now() - v > 14 * 864e5) delete state.sent[k];
  save(state);
  console.log(`Done: ${found.length} signal(s), ${chats().length} subscriber(s).`);
}
function save(state) { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(state)); }

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exitCode = 1; });
