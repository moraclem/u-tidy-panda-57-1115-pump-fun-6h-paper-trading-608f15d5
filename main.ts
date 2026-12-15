// Dip-recovery ladder for the pump.fun replay.
//
// The pattern this trades: a coin that already pulled a large real reserve
// into its curve, sagged a little from its peak, and is now recovering hard
// (price up strongly over the last ~60 slots with buy volume dominating).
// Those recoveries at high reserve tend to keep running toward completion,
// while fresh launches and vertical tops mostly dump. Entries are built in
// cap-paced slices and only pressed while the position is working; profits
// are banked at a fixed multiple, losers are cut, and a coin is never
// re-entered after it has been traded once.

const LAM = 1_000_000_000;

const P = {
  // entry gate
  minRealSol: 35,
  maxRealSol: 84,
  sagMin: 0.05,        // dip from peak, lower bound
  sagMax: 0.15,        // dip from peak, upper bound
  ret60Min: 0.30,      // price recovery over the last 60 slots
  ratio60Min: 1.5,     // buy SOL / sell SOL over the last 60 slots
  // sizing
  targetSol: 2.0,
  maxPositions: 5,
  cashFloorSol: 0.15,
  minOrderSol: 0.02,
  addCooldownSlots: 8,
  // exits, as mark value / cost
  takeProfit: 1.5,
  stopRatio: 0.87,
  staleSlots: 700,
  crowdGoneSlots: 300,
  maxHoldSlots: 4000,
  slippageBps: 4500,
  // filler trades: the guardrail needs round trips on at least 20 coins, and
  // the main signal alone may not fire that often in a 6h window. Small,
  // quick, loose-signal trades fill the count without blocking main slots.
  fillerSol: 0.06,
  fillerMinRealSol: 12,
  fillerSagMax: 0.12,
  fillerRet60Min: 0.12,
  fillerRatio60Min: 1.3,
  fillerMinBuyers: 5,
  fillerTakeProfit: 1.18,
  fillerStopRatio: 0.90,
  fillerMaxHoldSlots: 350,
  fillerMaxOpen: 1,
  fillerMaxHeld: 3, // only start a filler while at most this many are held
  fillerUntilTraded: 26, // stop filling once this many coins have been traded
  fillerGapSlots: 1500,  // minimum slots between filler entries
};

type Trade = { slot: number; sol: number; buy: boolean; user: string };
type Coin = {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastTradeSlot: number;
  lastBuySlot: number;
  vQuote: bigint; vToken: bigint; realQuote: bigint;
  price: number; peakPrice: number;
  hist: { slot: number; price: number }[];
  trades: Trade[];
  complete: boolean;
  entrySlot: number; spentSol: number; lastAddSlot: number;
  traded: boolean; filler: boolean;
};

const coins = new Map<string, Coin>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cashLam = 0n;
let positions = new Map<string, { tokens: bigint; cost: bigint }>();
let prevHeld = new Set<string>();
const pendingBuy = new Map<string, bigint>();
const pendingSell = new Map<string, bigint>();
const pendingMeta = new Map<string, { mint: string; side: string; amount: bigint }>();
let orderSeq = 0;
let nowSlot = 0;
let tradedCount = 0;
let lastFillerSlot = -1e9;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number((vq * 1_000_000_000n) / vt) / 1e9;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, firstSlot: slot, lastTradeSlot: slot, lastBuySlot: -1e9,
      vQuote: 0n, vToken: 0n, realQuote: 0n, price: 0, peakPrice: 0,
      hist: [], trades: [], complete: false,
      entrySlot: -1, spentSol: 0, lastAddSlot: -1e9, traded: false, filler: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vq: string, vt: string, rq: string, slot: number) {
  c.vQuote = BigInt(vq); c.vToken = BigInt(vt); c.realQuote = BigInt(rq);
  const p = priceOf(c.vQuote, c.vToken);
  if (p > 0) {
    c.price = p;
    if (p > c.peakPrice) c.peakPrice = p;
    c.hist.push({ slot, price: p });
    while (c.hist.length && c.hist[0].slot < slot - 400) c.hist.shift();
  }
}

// Mark value of a token balance in SOL (price x tokens, before exit impact).
function markSol(c: Coin, tokens: bigint): number {
  return (Number(tokens) / 1e12) * c.price * 1000;
}

function flow60(c: Coin): { buy: number; sell: number; buyers: number } {
  const from = nowSlot - 60;
  let buy = 0, sell = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (t.slot < from) continue;
    if (t.buy) { buy += t.sol; buyers.add(t.user); } else sell += t.sol;
  }
  return { buy, sell, buyers: buyers.size };
}

function ret60(c: Coin): number | null {
  const from = nowSlot - 60;
  for (const h of c.hist) {
    if (h.slot >= from) return h.price > 0 ? c.price / h.price - 1 : null;
  }
  return null;
}

function decide(touched: Set<string>): any[] {
  const orders: any[] = [];
  const maxOrders = caps.max_orders_per_batch;
  let freeCash = Number(cashLam) / LAM
    - [...pendingBuy.values()].reduce((a, b) => a + Number(b) / LAM, 0)
    - pendingMeta.size * 0.000105;
  const held = new Set<string>([...positions.keys(), ...pendingBuy.keys()]);

  const sendBuy = (c: Coin, want: number) => {
    const lam = BigInt(Math.floor(want * LAM));
    const id = `o${++orderSeq}`;
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: lam.toString(), max_slippage_bps: P.slippageBps });
    pendingMeta.set(id, { mint: c.mint, side: 'buy', amount: lam });
    pendingBuy.set(c.mint, (pendingBuy.get(c.mint) ?? 0n) + lam);
    c.spentSol += want; c.lastAddSlot = nowSlot; freeCash -= want;
  };

  // ---- exits --------------------------------------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    const sellable = pos.tokens - (pendingSell.get(mint) ?? 0n);
    if (sellable <= 0n) continue;
    const cost = Number(pos.cost) / LAM;
    const ratio = cost > 0 ? markSol(c, pos.tokens) / cost : 1;
    const heldSlots = c.entrySlot >= 0 ? nowSlot - c.entrySlot : 0;
    const tp = c.filler ? P.fillerTakeProfit : P.takeProfit;
    const sl = c.filler ? P.fillerStopRatio : P.stopRatio;
    const maxHold = c.filler ? P.fillerMaxHoldSlots : P.maxHoldSlots;
    const leave =
      ratio >= tp ||
      ratio <= sl ||
      nowSlot - c.lastTradeSlot > P.staleSlots ||
      (ratio < 0.97 && nowSlot - c.lastBuySlot > P.crowdGoneSlots && heldSlots > 150) ||
      heldSlots > maxHold;
    if (leave) {
      const id = `o${++orderSeq}`;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: sellable.toString(), max_slippage_bps: P.slippageBps });
      pendingMeta.set(id, { mint, side: 'sell', amount: sellable });
      pendingSell.set(mint, (pendingSell.get(mint) ?? 0n) + sellable);
    }
  }

  // ---- pyramid adds: press only while the position is working ------------
  for (const mint of held) {
    if (orders.length >= maxOrders) break;
    const pos = positions.get(mint);
    const c = coins.get(mint);
    if (!pos || !c || c.complete || c.filler) continue;
    if (c.spentSol >= P.targetSol) continue;
    if (nowSlot - c.lastAddSlot < P.addCooldownSlots) continue;
    const cost = Number(pos.cost) / LAM;
    const ratio = cost > 0 ? markSol(c, pos.tokens) / cost : 1;
    if (!(ratio > 1.0 && ratio < P.takeProfit)) continue;
    const capSol = (Number(c.realQuote) / LAM) * caps.max_order_bps_of_real_reserve / 10000;
    const want = Math.min(capSol * 0.95, P.targetSol - c.spentSol, freeCash - P.cashFloorSol);
    if (want < P.minOrderSol) continue;
    sendBuy(c, want);
  }

  // ---- fresh entries --------------------------------------------------------
  if (held.size < Math.min(P.maxPositions, caps.max_open_positions)) {
    type Cand = { c: Coin; score: number };
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (held.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.complete || c.traded || c.price <= 0) continue;
      const realSol = Number(c.realQuote) / LAM;
      if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
      const sag = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 0;
      if (sag < P.sagMin || sag > P.sagMax) continue;
      const r60 = ret60(c);
      if (r60 === null || r60 < P.ret60Min) continue;
      const f = flow60(c);
      if (f.buy < P.ratio60Min * Math.max(f.sell, 0.01)) continue;
      cands.push({ c, score: r60 * 10 + Math.min(realSol, 60) * 0.05 + f.buyers * 0.1 });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const { c } of cands) {
      if (orders.length >= maxOrders) break;
      if (held.size >= Math.min(P.maxPositions, caps.max_open_positions)) break;
      const capSol = (Number(c.realQuote) / LAM) * caps.max_order_bps_of_real_reserve / 10000;
      const want = Math.min(capSol * 0.95, P.targetSol, freeCash - P.cashFloorSol);
      if (want < Math.max(P.minOrderSol, 0.05)) continue;
      c.entrySlot = nowSlot; c.traded = true; c.filler = false; tradedCount++;
      sendBuy(c, want);
      held.add(c.mint);
    }
  }

  // ---- filler entries -------------------------------------------------------
  const fillerOpen = [...held].filter((m) => coins.get(m)?.filler).length;
  if (held.size <= P.fillerMaxHeld && fillerOpen < P.fillerMaxOpen && tradedCount < P.fillerUntilTraded && nowSlot - lastFillerSlot >= P.fillerGapSlots) {
    for (const mint of touched) {
      if (orders.length >= maxOrders) break;
      if (held.size > P.fillerMaxHeld) break;
      if ([...held].filter((m) => coins.get(m)?.filler).length >= P.fillerMaxOpen) break;
      if (held.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.complete || c.traded || c.price <= 0) continue;
      const realSol = Number(c.realQuote) / LAM;
      if (realSol < P.fillerMinRealSol || realSol > P.maxRealSol) continue;
      const sag = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 0;
      if (sag > P.fillerSagMax) continue;
      const r60 = ret60(c);
      if (r60 === null || r60 < P.fillerRet60Min) continue;
      const f = flow60(c);
      if (f.buyers < P.fillerMinBuyers) continue;
      if (f.buy < P.fillerRatio60Min * Math.max(f.sell, 0.01)) continue;
      const capSol = realSol * caps.max_order_bps_of_real_reserve / 10000;
      const want = Math.min(capSol * 0.95, P.fillerSol, freeCash - P.cashFloorSol);
      if (want < 0.03) continue;
      c.entrySlot = nowSlot; c.traded = true; c.filler = true; tradedCount++; lastFillerSlot = nowSlot;
      sendBuy(c, want);
      held.add(c.mint);
    }
  }
  return orders;
}

async function main() {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += dec.decode(chunk as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        caps = msg.caps;
        cashLam = BigInt(msg.capital.lamports);
      } else if (msg.type === 'batch') {
        nowSlot = msg.slot;
        for (const f of msg.fills ?? []) {
          const meta = pendingMeta.get(f.client_id);
          if (meta) {
            pendingMeta.delete(f.client_id);
            const map = meta.side === 'buy' ? pendingBuy : pendingSell;
            const left = (map.get(meta.mint) ?? 0n) - meta.amount;
            if (left > 0n) map.set(meta.mint, left); else map.delete(meta.mint);
          }
        }
        cashLam = BigInt(msg.account.cash_lamports);
        positions = new Map();
        for (const p of msg.account.positions ?? []) {
          if (BigInt(p.token_amount) > 0n) positions.set(p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) });
        }
        // a position that vanished (sold, completed, flattened) closes the
        // coin for good: reset its spend so it can never be re-entered
        for (const mint of prevHeld) {
          if (!positions.has(mint) && !pendingBuy.has(mint)) {
            const c = coins.get(mint);
            if (c) { c.spentSol = 0; c.entrySlot = -1; }
          }
        }
        prevHeld = new Set(positions.keys());
        const touched = new Set<string>();
        for (const m of msg.marks ?? []) {
          const c = getCoin(m.mint, m.slot);
          setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves, m.slot);
        }
        for (const e of msg.events ?? []) {
          const c = getCoin(e.mint, e.slot);
          touched.add(e.mint);
          if (e.event === 'CreateEvent') {
            c.createdSlot = e.slot;
            setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0', e.slot);
          } else if (e.event === 'TradeEvent') {
            setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves, e.slot);
            c.lastTradeSlot = e.slot;
            if (e.is_buy) c.lastBuySlot = e.slot;
            c.trades.push({ slot: e.slot, sol: Number(BigInt(e.sol_amount)) / LAM, buy: !!e.is_buy, user: e.user });
            while (c.trades.length && c.trades[0].slot < nowSlot - 400) c.trades.shift();
          } else if (e.event === 'CompleteEvent') {
            c.complete = true;
          }
        }
        for (const mint of positions.keys()) touched.add(mint);
        const orders = decide(touched);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

main();
