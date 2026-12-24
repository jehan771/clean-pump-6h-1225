// Clean Pump 6h paper-trading bot. Deterministic, no network, no randomness.
// Strategy: buy liquid (real reserve 12-80 SOL), actively traded pump.fun
// mints with broad net-buy flow and moderate momentum (+8%..+35% / 600 slots,
// not vertical, not dumping); exit fast on take-profit / stop-loss /
// trailing stop / flow reversal / time stop / completion / liquidity collapse.
// Parameters chosen for robustness across shifted 6h DEV windows, not peak fit.
import { createInterface } from "node:readline";

const P = {"minReal":12,"maxReal":80,"minAge":300,"win":600,"minTrades":12,"minUniq":8,"minNet":0.8,"minBuyRatio":0.62,"minChg":0.08,"maxChg":0.35,"maxSize":0.20,"tp":0.20,"sl":-0.12,"trailArm":0.08,"trailDrop":0.08,"timeStop":800,"cooldown":1200,"window":100000,"minRecent":-0.08,"maxRecent":0.38,"flowExit":1.5,"sizePct":0.009};

type Trade = { slot: number; user: string; buy: boolean; sol: number };
type Mint = {
  created: number; firstSeen: number; lastSlot: number;
  price: number; realSol: number; complete: boolean;
  hist: { slot: number; price: number }[];
  trades: Trade[];
};
type Pos = { entrySlot: number; entryPrice: number; peak: number; entryReal: number; pending: boolean; orderSlot: number };

const mints = new Map<string, Mint>();
const positions = new Map<string, Pos>();
const traded = new Set<string>();
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let firstSlot = -1;
let cash = 10_000_000_000;
let maxPos = 5;
let maxOrders = 16;
let counter = 0;

function num(v: any): number { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function getMint(id: string, slot: number): Mint {
  let m = mints.get(id);
  if (!m) {
    m = { created: -1, firstSeen: slot, lastSlot: slot, price: 0, realSol: 0, complete: false, hist: [], trades: [] };
    mints.set(id, m);
  }
  return m;
}

function updateReserves(m: Mint, slot: number, vSol: number, vTok: number, realSol: number): void {
  if (vSol > 0 && vTok > 0) {
    m.price = vSol / vTok;
    const h = m.hist;
    if (h.length === 0 || slot - h[h.length - 1].slot >= 10) h.push({ slot, price: m.price });
    else h[h.length - 1] = { slot, price: m.price };
    while (h.length > 2 && h[0].slot < slot - 4000) h.shift();
  }
  if (realSol > 0) m.realSol = realSol / 1e9;
  m.lastSlot = slot;
}

function priceAt(m: Mint, slot: number): number {
  const h = m.hist;
  for (let i = h.length - 1; i >= 0; i--) if (h[i].slot <= slot) return h[i].price;
  return h.length ? h[0].price : 0;
}

function handleEvent(e: any, slot: number): void {
  if (!e || typeof e.mint !== "string") return;
  const m = getMint(e.mint, slot);
  const es = num(e.slot) || slot;
  if (e.event === "CreateEvent") {
    m.created = es;
    updateReserves(m, es, num(e.virtual_sol_reserves ?? e.virtual_quote_reserves), num(e.virtual_token_reserves), 0);
  } else if (e.event === "TradeEvent") {
    updateReserves(m, es, num(e.virtual_sol_reserves ?? e.virtual_quote_reserves), num(e.virtual_token_reserves), num(e.real_sol_reserves ?? e.real_quote_reserves));
    m.trades.push({ slot: es, user: String(e.user ?? ""), buy: !!e.is_buy, sol: num(e.sol_amount ?? e.quote_amount) / 1e9 });
    while (m.trades.length && m.trades[0].slot < es - 2000) m.trades.shift();
    if (m.trades.length > 400) m.trades.splice(0, m.trades.length - 400);
  } else if (e.event === "CompleteEvent") {
    m.complete = true;
  }
}

type Cand = { mint: string; score: number; realSol: number };

function evaluate(id: string, m: Mint, slot: number, relax: number): Cand | null {
  const minReal = relax === 2 ? 3 : relax === 1 ? 6 : P.minReal;
  const maxReal = relax === 2 ? 95 : relax === 1 ? 90 : P.maxReal;
  if (m.complete || m.price <= 0) return null;
  if (m.realSol < minReal || m.realSol > maxReal) return null;
  const born = m.created >= 0 ? m.created : m.firstSeen;
  if (slot - born < (relax ? 120 : P.minAge)) return null;
  if (slot - m.lastSlot > 120) return null;
  const since = slot - P.win;
  let n = 0, buySol = 0, sellSol = 0;
  const buyers = new Map<string, number>();
  for (let i = m.trades.length - 1; i >= 0; i--) {
    const t = m.trades[i];
    if (t.slot < since) break;
    n++;
    if (t.buy) { buySol += t.sol; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
    else sellSol += t.sol;
  }
  const minTrades = relax === 2 ? 5 : relax === 1 ? 8 : P.minTrades;
  const minUniq = relax === 2 ? 4 : relax === 1 ? 5 : P.minUniq;
  const minNet = relax === 2 ? 0.0 : relax === 1 ? 0.3 : P.minNet;
  const minRatio = relax ? 0.55 : P.minBuyRatio;
  if (n < minTrades || buyers.size < minUniq) return null;
  const net = buySol - sellSol;
  const gross = buySol + sellSol;
  if (net < minNet || gross <= 0 || buySol / gross < minRatio) return null;
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  if (buySol > 0 && topBuyer / buySol > 0.5) return null; // single-wallet pump
  const past = priceAt(m, slot - P.win);
  if (past <= 0) return null;
  const chg = m.price / past - 1;
  const minChg = relax ? -0.05 : P.minChg;
  const maxChg = relax ? 0.85 : P.maxChg;
  if (chg < minChg || chg > maxChg) return null;
  const recent = priceAt(m, slot - 150);
  if (recent > 0) {
    const r = m.price / recent - 1;
    if (r < P.minRecent || r > P.maxRecent) return null; // dumping or vertical
  }
  const fresh = traded.has(id) ? 0.35 : 1;
  const score = fresh * (net * Math.sqrt(buyers.size)) * (1 + Math.min(chg, 0.5));
  return { mint: id, score, realSol: m.realSol };
}

function processBatch(msg: any): void {
  const slot = num(msg.slot);
  if (firstSlot < 0) firstSlot = slot;
  const events: any[] = Array.isArray(msg.events) ? msg.events : [];
  const touched = new Set<string>();
  for (const e of events) { handleEvent(e, slot); if (e && e.mint) touched.add(e.mint); }
  const marks: any[] = Array.isArray(msg.marks) ? msg.marks : [];
  for (const mk of marks) {
    if (!mk || typeof mk.mint !== "string") continue;
    const m = getMint(mk.mint, slot);
    updateReserves(m, num(mk.slot) || slot,
      num(mk.virtual_quote_reserves ?? mk.virtual_sol_reserves),
      num(mk.virtual_token_reserves),
      num(mk.real_quote_reserves ?? mk.real_sol_reserves));
    touched.add(mk.mint);
  }
  // account state
  const acct = msg.account ?? {};
  if (acct.cash_lamports !== undefined) cash = num(acct.cash_lamports);
  const held = new Map<string, number>();
  if (Array.isArray(acct.positions)) {
    for (const p of acct.positions) if (p && p.mint) held.set(p.mint, num(p.token_amount));
  }
  for (const [id, pos] of positions) {
    if (held.has(id)) {
      if (pos.pending) { pos.pending = false; traded.add(id); }
    } else if (!pos.pending) {
      positions.delete(id);
      cooldownUntil.set(id, slot + P.cooldown);
    } else if (slot - pos.orderSlot > 80) {
      positions.delete(id); // buy never filled
      cooldownUntil.set(id, slot + 400);
    }
  }
  for (const id of held.keys()) {
    if (!positions.has(id)) {
      const m = mints.get(id);
      positions.set(id, { entrySlot: slot, entryPrice: m ? m.price : 0, peak: m ? m.price : 0, entryReal: m ? m.realSol : 0, pending: false, orderSlot: slot });
      traded.add(id);
    }
  }

  const orders: any[] = [];
  // exits first
  for (const [id, pos] of positions) {
    const amt = held.get(id);
    if (!amt || amt <= 0 || pos.entryPrice <= 0) continue;
    const m = mints.get(id);
    if (!m || m.price <= 0) continue;
    if (m.price > pos.peak) pos.peak = m.price;
    const ret = m.price / pos.entryPrice - 1;
    const peakRet = pos.peak / pos.entryPrice - 1;
    let sell = false;
    if (m.complete) sell = true;
    else if (m.realSol > 0 && m.realSol < 2.5) sell = true;
    else if (pos.entryReal > 0 && m.realSol > 0 && m.realSol < pos.entryReal * 0.4) sell = true;
    else if (ret >= P.tp) sell = true;
    else if (ret <= P.sl) sell = true;
    else if (peakRet >= P.trailArm && m.price <= pos.peak * (1 - P.trailDrop)) sell = true;
    else if (slot - pos.entrySlot >= P.timeStop) sell = true;
    if (!sell && P.flowExit > 0 && slot - pos.entrySlot > 100 && ret < 0.03) {
      let net = 0;
      for (let i = m.trades.length - 1; i >= 0; i--) {
        const t = m.trades[i];
        if (t.slot < slot - 200) break;
        net += t.buy ? t.sol : -t.sol;
      }
      if (net < -P.flowExit) sell = true;
    }
    if (sell && orders.length < maxOrders) {
      orders.push({ side: "sell", client_id: "s" + (++counter), mint: id, token_amount: String(Math.floor(amt)), max_slippage_bps: 800 });
      cooldownUntil.set(id, slot + P.cooldown);
      positions.delete(id);
    }
  }

  // entries
  const elapsed = slot - firstSlot;
  const phase = elapsed % P.window; // 6h window in slots (dataset rate)
  const distinct = traded.size;
  let relax = 0;
  const expected = 20 * Math.min(phase, P.window) / P.window;
  if (phase > P.window*0.06 && distinct + positions.size < expected * 0.7) relax = 1;
  if (phase > P.window*0.30 && distinct < 20) relax = Math.max(relax, 1);
  if (phase > P.window*0.40 && distinct < 18) relax = 2;
  const endFreeze = phase > P.window*0.88 && distinct >= 22;
  if (!endFreeze && positions.size < maxPos && cash > 60_000_000) {
    const cands: Cand[] = [];
    for (const id of touched) {
      if (positions.has(id) || held.has(id)) continue;
      if ((cooldownUntil.get(id) ?? 0) > slot) continue;
      if ((entriesPerMint.get(id) ?? 0) >= 2) continue;
      if (traded.has(id) && distinct < 20 && relax === 0) continue; // prefer new mints
      const m = mints.get(id);
      if (!m) continue;
      const c = evaluate(id, m, slot, relax);
      if (c) cands.push(c);
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (positions.size >= maxPos || orders.length >= maxOrders) break;
      const cap = relax ? Math.min(P.maxSize, 0.15) : P.maxSize;
      let sizeSol = Math.min(cap, P.sizePct * c.realSol, 0.08 * cash / 1e9);
      if (sizeSol < 0.05) continue;
      const lamports = Math.floor(sizeSol * 1e9);
      if (lamports > cash - 200_000) continue;
      const m = mints.get(c.mint)!;
      orders.push({ side: "buy", client_id: "b" + (++counter), mint: c.mint, quote_lamports: String(lamports), max_slippage_bps: 500 });
      positions.set(c.mint, { entrySlot: slot, entryPrice: m.price * 1.0125, peak: m.price, entryReal: m.realSol, pending: true, orderSlot: slot });
      entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
      cash -= lamports;
    }
  }
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try { msg = JSON.parse(s); } catch { return; }
  if (msg.type === "hello") {
    if (msg.capital?.lamports !== undefined) cash = num(msg.capital.lamports);
    if (msg.caps?.max_open_positions) maxPos = num(msg.caps.max_open_positions);
    if (msg.caps?.max_orders_per_batch) maxOrders = num(msg.caps.max_orders_per_batch);
  } else if (msg.type === "batch") {
    processBatch(msg);
  }
});
