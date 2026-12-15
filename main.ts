// Demand-gated ladder bot for the pump.fun 6h paper replay (paper money only).
//
// Shape, from the leaderboard of this template and dev-window testing: scan
// the whole mint universe, spend small on the opening tape of fresh curves
// that pass a rug filter (dev still in, not bundled by many wallets, buy-
// heavy flow), flip those fast, and ladder cap-margin adds only into the
// rare launch that graduates — still rising under a real crowd (net flow,
// buy share, distinct buyers, reserve filling) — harvesting in stages as
// the position multiples and cutting fast when demand dies. Five open
// positions max, so slots recycle constantly. Older-curve momentum and
// liquid-plinth entries were tested and dropped: they lost steadily.
//
// Everything is deterministic: state comes only from batches, no clock, no RNG.

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_HAIRCUT = 0.986; // approx curve fees on a sell, for marking positions

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  trades: number;
  flowFast: number; // decayed net signed SOL flow, ~25-slot half-life
  flowSlow: number; // decayed net signed SOL flow, ~160-slot half-life
  buyFast: number;
  sellFast: number;
  buyers: Map<string, number>; // user -> last buy slot
  hist: Array<[number, number, number]>; // [slot, price (SOL/token, scaled), realReserveSOL]
  decayedAt: number;
  creator: string | null;
  createSlot: number | null;
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  peakReserve: number;
  lastBigSellSlot: number; // a sell worth >12% of the reserve
}

interface Held {
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  adds: number;
  peakPrice: number;
  stage: number; // harvest stages already taken
  lastSellSlot: number;
  lane: 'launch' | 'liquid' | 'demand';
}

const stats = new Map<string, MintStats>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const everBought = new Set<string>();
let firstBatchSlot = -1;
let peakEquity = 10;
let equity = 10;
let haltedUntilSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt); // lamports per token unit; only ratios matter
}

function decay(s: MintStats, slot: number): void {
  const dt = slot - s.decayedAt;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / 25);
  const sl = Math.pow(0.5, dt / 160);
  s.flowFast *= f;
  s.buyFast *= f;
  s.sellFast *= f;
  s.flowSlow *= sl;
  s.decayedAt = slot;
}

function getStats(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = {
      firstSlot: slot, lastSlot: slot, trades: 0,
      flowFast: 0, flowSlow: 0, buyFast: 0, sellFast: 0,
      buyers: new Map(), hist: [], decayedAt: slot,
      creator: null, createSlot: null, createPrice: 0, devBuySol: 0, devSold: false,
      peakReserve: 0, lastBigSellSlot: -99999,
    };
    stats.set(mint, s);
  }
  return s;
}

function momentum(s: MintStats, slot: number, lookback: number, price: number): number {
  // price change vs the sample closest to `lookback` slots ago (0 if too young)
  let best: [number, number, number] | null = null;
  for (const h of s.hist) {
    if (h[0] <= slot - lookback) best = h;
    else break;
  }
  if (!best || best[1] <= 0) return 0;
  return price / best[1] - 1;
}

function distinctBuyers(s: MintStats, slot: number, window: number): number {
  let n = 0;
  for (const [user, at] of s.buyers) {
    if (slot - at <= window) n++;
    else if (slot - at > 1200) s.buyers.delete(user);
  }
  return n;
}

interface Candidate {
  mint: string;
  score: number;
  reserve: number;
  cap: bigint;
  price: number;
  flowFast: number;
  buyShare: number;
  buyers: number;
  mom30: number;
  mom120: number;
  vel30: number; // real reserve growth (SOL) over ~30 slots
  ageSlots: number | null; // slots since CreateEvent, null if pre-existing
  devSold: boolean;
  devBuySol: number;
  runup: number; // price vs create price, -1 when unknown
  volFast: number; // decayed two-sided volume (SOL)
  priceVsMean: number; // price / mean of recent price samples - 1
  reserveVsPeak: number; // current real reserve / peak reserve seen
  bigSellRecent: boolean;
}

function evaluate(mint: string, slot: number, curve: {
  virtual_quote_reserves: bigint; virtual_token_reserves: bigint;
  real_quote_reserves: bigint; complete: boolean; created_slot: number | null;
}, cap: bigint): Candidate | null {
  const s = stats.get(mint);
  if (!s || curve.complete) return null;
  decay(s, slot);
  const reserve = Number(curve.real_quote_reserves) / SOL;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const vol = s.buyFast + s.sellFast;
  const buyShare = vol > 0 ? s.buyFast / vol : 0;
  const buyers = distinctBuyers(s, slot, 220);
  const mom30 = momentum(s, slot, 30, price);
  const mom120 = momentum(s, slot, 120, price);
  let vel30 = 0;
  for (const h of s.hist) {
    if (h[0] <= slot - 30) vel30 = reserve - h[2];
    else break;
  }
  // Score: crowd breadth + net demand pressure + confirmed rise, penalise
  // vertical exhaustion and sell-heavy flow.
  let score = 0;
  score += Math.min(buyers, 40) * 0.14;
  score += Math.min(s.flowFast / Math.max(reserve, 2), 0.6) * 9;
  score += Math.max(0, buyShare - 0.5) * 7;
  score += Math.min(Math.max(mom30, -0.2), 0.9) * 3.2;
  score += Math.min(Math.max(mom120, -0.3), 1.6) * 1.1;
  score += Math.min(s.flowSlow / Math.max(reserve, 2), 1.2) * 1.6;
  if (mom30 > 1.4) score -= (mom30 - 1.4) * 2.5; // chasing a blow-off
  if (reserve > 55) score -= (reserve - 55) * 0.05; // late curve, less room
  // Reserve velocity is the completer signature: a curve filling toward the
  // 85 SOL completion in a few hundred slots is where the money is.
  score += Math.min(Math.max(vel30, -2), 9) * 0.55;
  const ageSlots = s.createSlot !== null ? slot - s.createSlot : null;
  const runup = s.createPrice > 0 ? price / s.createPrice - 1 : -1;
  const volFast = s.buyFast + s.sellFast;
  let priceVsMean = 0;
  if (s.hist.length >= 12) {
    const tail = s.hist.slice(-300);
    let sum = 0;
    for (const h of tail) sum += h[1];
    const mean = sum / tail.length;
    if (mean > 0) priceVsMean = price / mean - 1;
  }
  // Liquidity is the plinth lane's fuel: deep reserve plus heavy two-sided
  // flow means cap-margin orders are large and volatility can be harvested.
  score += Math.min(volFast, 6) * 0.7;
  score += Math.min(reserve, 70) * 0.045;
  if (priceVsMean < -0.04) score += Math.min(-priceVsMean, 0.3) * 4; // dip
  return {
    mint, score, reserve, cap, price, flowFast: s.flowFast, buyShare, buyers,
    mom30, mom120, vel30, ageSlots, devSold: s.devSold, devBuySol: s.devBuySol, runup,
    volFast, priceVsMean,
    reserveVsPeak: s.peakReserve > 0 ? reserve / s.peakReserve : 1,
    bigSellRecent: slot - s.lastBigSellSlot <= 40,
  };
}

function demandGate(c: Candidate, relaxed: boolean): boolean {
  // Entry is launch-only. Older-curve momentum and liquid-plinth entries
  // were both tested on the dev window and lost steadily: by the time a
  // crowd is visible on an older curve, the two-slot latency means we pay
  // the crowd's price and then fund its exit. The edge that survived is
  // the opening tape: buy a fresh curve small in its first slots, flip it
  // fast, and only ladder into the rare launch that keeps running under
  // real demand (graduation in the exit logic). A launch already bundled
  // by many wallets, or whose dev has sold, is a dump in waiting.
  const maxAge = relaxed ? 6 : 3;
  if (c.ageSlots === null || c.ageSlots > maxAge) return false;
  if (c.devSold) return false;
  if (c.bigSellRecent) return false;
  if (c.reserve < 0.3 || c.reserve > 30) return false;
  if (c.cap < 4_000_000n) return false;
  if (c.buyers > (relaxed ? 7 : 4)) return false;
  if (c.buyShare < (relaxed ? 0.65 : 0.8)) return false;
  if (c.flowFast <= 0) return false;
  if (c.runup > 1.6) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const elapsed = slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // ---- fold events into stats
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const cs = getStats(e.mint, slot);
        cs.creator = e.creator;
        cs.createSlot = slot;
        cs.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const s = getStats(e.mint, slot);
      decay(s, slot);
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      s.trades++;
      s.lastSlot = slot;
      if (!s.creator && e.creator) s.creator = e.creator;
      if (e.is_buy) {
        s.flowFast += amt; s.flowSlow += amt; s.buyFast += amt;
        s.buyers.set(e.user, slot);
        if (s.creator && e.user === s.creator) s.devBuySol += amt;
      } else {
        s.flowFast -= amt; s.flowSlow -= amt; s.sellFast += amt;
        if (s.creator && e.user === s.creator) s.devSold = true;
        const resAfter = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (amt > 0.12 * (resAfter + amt) && amt > 0.4) s.lastBigSellSlot = slot;
      }
      const curve = state.curves.get(e.mint);
      if (curve) {
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const reserve = Number(curve.real_quote_reserves) / SOL;
        const last = s.hist[s.hist.length - 1];
        if (!last || last[0] !== slot) s.hist.push([slot, price, reserve]);
        else { last[1] = price; last[2] = reserve; }
        if (s.hist.length > 900) s.hist.splice(0, s.hist.length - 900);
        if (reserve > s.peakReserve) s.peakReserve = reserve;
      }
      touched.add(e.mint);
    }

    // ---- equity / drawdown guard
    equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equity += (Number(pos.token_amount) * price * FEE_HAIRCUT) / SOL;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const ddScale = drawdown > 0.16 ? 0.35 : drawdown > 0.1 ? 0.6 : 1;
    if (drawdown > 0.24 && slot > haltedUntilSlot) haltedUntilSlot = slot + 900;

    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    // sync held bookkeeping with reality
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint)) held.delete(mint);
    }

    let freeCash = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const soldThisBatch = new Set<string>();

    // ---- exits first: harvest stages, stops, demand death, stale slots
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const s = stats.get(mint);
      if (s) decay(s, slot);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = (Number(pos.token_amount) * price * FEE_HAIRCUT) / SOL;
      if (value < 0.006) continue; // dust: a sell cannot cover its own fees
      const mult = cost > 0 ? value / cost : 1;
      const h = held.get(mint) ?? {
        firstBuySlot: slot, lastBuySlot: slot, lastBuyPrice: price, adds: 1, peakPrice: price, stage: 0, lastSellSlot: -9999, lane: 'demand',
      };
      held.set(mint, h);
      if (price > h.peakPrice) h.peakPrice = price;
      const age = slot - h.firstBuySlot;
      const sinceTrade = s ? slot - s.lastSlot : 9999;
      const flowFast = s ? s.flowFast : 0;
      const vol = s ? s.buyFast + s.sellFast : 0;
      const buyShare = vol > 0 && s ? s.buyFast / vol : 0.5;
      const offPeak = h.peakPrice > 0 ? price / h.peakPrice - 1 : 0;

      let sellFrac = 0;
      if (h.lane === 'launch') {
        // Flip the opening tape: bank a quick pop, cut a dud, never let a
        // launch position age into a rug. A launch that keeps running
        // graduates to the demand ladder instead of being sold whole.
        if (mult >= 1.35 && flowFast > 0) h.lane = 'demand';
        else if (mult >= 1.15) sellFrac = 1;
        else if (mult <= 0.88) sellFrac = 1;
        else if (s?.devSold) sellFrac = 1;
        else if (age > 10) sellFrac = 1;
      }
      const volFast = s ? s.buyFast + s.sellFast : 0;
      const liquid = reserve >= 16 && volFast >= 0.7;
      const targetValue = Math.max(0.7, (equity / 5) * 0.62);
      // Plinth harvest: when oscillation lifts the position well above its
      // target value, sell the excess back to target and bank the swing.
      if (liquid && value > targetValue * 1.28 && slot - h.lastSellSlot >= 6) {
        sellFrac = Math.min(0.6, 1 - targetValue / value);
      }
      // staged harvest on multiples: bank pieces, keep a runner
      const stages: Array<[number, number]> = [[1.5, 0.25], [2.2, 0.3], [3.5, 0.35], [6.0, 0.45]];
      if (h.stage < stages.length && mult >= stages[h.stage][0]) {
        sellFrac = Math.max(sellFrac, stages[h.stage][1]);
        h.stage++;
      }
      // hard stop / liquidity death / flow collapse / stale
      if (mult <= 0.7) sellFrac = 1;
      else if (s && slot - s.lastBigSellSlot <= 6 && mult < 1.25) sellFrac = 1;
      else if (s && s.peakReserve > 18 && reserve < 0.66 * s.peakReserve && mult < 1.05) sellFrac = 1;
      else if (reserve < 7 && age > 100 && !liquid) sellFrac = 1;
      else if (s?.devSold && mult < 1.3 && reserve < 16
        && s.createSlot !== null && slot - s.createSlot < 300) sellFrac = 1;
      else if (flowFast < -0.22 * Math.max(reserve, 2) && buyShare < 0.4) sellFrac = Math.max(sellFrac, 0.85);
      else if (!liquid && offPeak <= -0.18 && mult > 1.1) sellFrac = 1;
      else if (!liquid && age > 700 && mult < 1.2) sellFrac = 1;
      else if (!liquid && age > 260 && mult < 1.05 && flowFast <= 0) sellFrac = 1;
      // Rotation: five slots only. A plinth that has not paid in a long
      // hold is recycled into the next liquid crowd, however deep it is.
      else if (age > 2500 && mult < 1.3) sellFrac = 1;
      else if (age > 900 && mult < 1.08) sellFrac = 1;
      else if (sinceTrade > 900 && age > 100) sellFrac = 1;
      // near completion, hold the runner: the harness close pays the final
      // curve price, which is the best exit a completer offers.
      if (slot <= haltedUntilSlot && mult < 1.05) sellFrac = 1;

      if (sellFrac > 0 && slot - h.lastSellSlot >= 2) {
        // Chunk the exit: selling a position that is large versus the curve
        // reserve in one order moves the price past any sane slippage bound
        // and gets rejected forever, locking the slot. Sell at most ~10% of
        // the real reserve (in value) per order and come back next batches.
        let tokens = sellFrac >= 1
          ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        const chunkValueSol = Math.max(0.015, 0.08 * reserve);
        if (price > 0) {
          const chunkTokens = BigInt(Math.floor((chunkValueSol * SOL) / price));
          if (chunkTokens > 0n && tokens > chunkTokens) tokens = chunkTokens;
        }
        if (tokens > 0n && freeCash >= tx) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 9000 });
          freeCash -= tx;
          h.lastSellSlot = slot;
          soldThisBatch.add(mint);
          if (sellFrac >= 1) cooldownUntil.set(mint, slot + 250);
        }
      }
    }

    if (slot <= haltedUntilSlot) return orders;

    // ---- candidates from touched mints
    const cands: Candidate[] = [];
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const c = evaluate(mint, slot, curve, state.maxBuyLamports(mint));
      if (c) cands.push(c);
    }
    cands.sort((a, b) => b.score - a.score);

    const committed = state.committedPositionCount();
    let freeSlots = state.hello.caps.max_open_positions - committed;
    // coins sold in full this batch free their slot only after the fill lands;
    // do not count on it.
    const needBreadth = everBought.size < 24 && elapsed > 11000;
    const relaxed = needBreadth;

    for (const c of cands) {
      if (orders.length >= maxOrders) break;
      if (soldThisBatch.has(c.mint) || pendingBuyMints.has(c.mint) || pendingSellMints.has(c.mint)) continue;
      const isHeld = state.positions.has(c.mint);
      const pos = state.positions.get(c.mint);
      const cost = pos ? Number(pos.cost_lamports) / SOL : 0;

      if (!isHeld) {
        if (freeSlots <= 0) {
          // Eviction: an exceptional crowd (fast-filling curve) is worth
          // more than the weakest stale holding. Sell that holding now;
          // the freed slot can take this candidate in a later batch while
          // its demand persists. Only evict a loser/flat position.
          if (c.score >= 7.5 && demandGate(c, false) && orders.length < maxOrders) {
            let worstMint: string | null = null;
            let worstMult = 1.02;
            for (const [m2, p2] of state.positions) {
              if (soldThisBatch.has(m2) || pendingSellMints.has(m2)) continue;
              const cv = state.curves.get(m2);
              const h2 = held.get(m2);
              if (!cv || cv.complete || !h2 || slot - h2.firstBuySlot < 120) continue;
              if (slot - h2.lastSellSlot < 8) continue;
              const pr = priceOf(cv.virtual_quote_reserves, cv.virtual_token_reserves);
              const cost2 = Number(p2.cost_lamports) / SOL;
              const mult2 = cost2 > 0
                ? (Number(p2.token_amount) * pr * FEE_HAIRCUT) / SOL / cost2 : 1;
              if (mult2 < worstMult) { worstMult = mult2; worstMint = m2; }
            }
            if (worstMint && freeCash >= tx) {
              const p2 = state.positions.get(worstMint)!;
              const cv = state.curves.get(worstMint)!;
              const pr = priceOf(cv.virtual_quote_reserves, cv.virtual_token_reserves);
              const reserve2 = Number(cv.real_quote_reserves) / SOL;
              let tokens = p2.token_amount;
              const chunkValueSol = Math.max(0.004, 0.08 * reserve2);
              if (pr > 0) {
                const chunkTokens = BigInt(Math.floor((chunkValueSol * SOL) / pr));
                if (chunkTokens > 0n && tokens > chunkTokens) tokens = chunkTokens;
              }
              orders.push({ side: 'sell', mint: worstMint, token_amount: tokens, max_slippage_bps: 9000 });
              freeCash -= tx;
              soldThisBatch.add(worstMint);
              cooldownUntil.set(worstMint, slot + 500);
              const h2 = held.get(worstMint);
              if (h2) h2.lastSellSlot = slot;
            }
          }
          continue;
        }
        if ((cooldownUntil.get(c.mint) ?? -1) > slot) continue;
        if (!demandGate(c, relaxed)) continue;
        const isLaunch = c.ageSlots !== null && c.ageSlots <= 3;
        if (c.score < (relaxed ? 2.0 : isLaunch ? 0.8 : 4.2)) continue;
      } else {
        // ladder add: demand must still be alive and price not collapsing
        const h = held.get(c.mint);
        if (!h || slot - h.lastBuySlot < 3) continue;
        if (h.lane === 'launch') continue; // launches are flipped, not laddered
        const value = pos ? (Number(pos.token_amount) * c.price * FEE_HAIRCUT) / SOL : 0;
        const mult = cost > 0 ? value / cost : 1;
        const targetValue = Math.max(0.7, (equity / 5) * 0.62);
        const liquid = c.reserve >= 16 && c.volFast >= 0.7;
        if (liquid) {
          // Plinth rebalance: top the position back up toward target on a
          // dip or calm tape while two-sided flow stays alive. Never chase
          // a rip, never average into a collapsing curve.
          if (value >= targetValue) continue;
          if (c.buyShare < 0.4 || c.flowFast < -0.06 * c.reserve) continue;
          if (c.reserveVsPeak < 0.68) continue; // never average into decay
          if (c.mom120 < -0.28) continue;
          if (c.mom30 > 0.16) continue;
          // Grid spacing: a plinth add must be at a meaningfully lower
          // price than the last add, so the ladder spreads across the
          // oscillation instead of filling up at one top in a few slots.
          const gridOk = h.lastBuyPrice <= 0 || c.price <= h.lastBuyPrice * 0.94
            || (slot - h.lastBuySlot >= 70 && c.priceVsMean < -0.03);
          if (!gridOk) continue;
          if (c.priceVsMean > 0.14 && value > targetValue * 0.7) continue;
        } else {
          // Completer ladder: adds only while the crowd fill continues,
          // with a cost cap that grows with the earned multiple.
          if (c.devSold && c.ageSlots !== null && c.ageSlots < 300) continue;
          if (c.flowFast < Math.max(0.12, 0.045 * c.reserve) || c.buyShare < 0.6) continue;
          if (c.mom30 < -0.03) continue;
          if (c.vel30 < -0.4) continue;
          const costCap = (mult > 3 ? 4.0 : mult > 2 ? 2.2 : mult > 1.4 ? 1.1
            : mult > 1.15 ? 0.6 : 0.34) * Math.max(ddScale, 0.6);
          if (cost >= costCap) continue;
        }
        if (h.adds >= 400) continue;
      }

      // cap-margin sizing: spend most of this batch's size cap, scaled by
      // conviction and the drawdown guard, never past cash or a per-coin cap.
      const conviction = Math.min(1, 0.6 + c.score / 16);
      let amount = (c.cap * BigInt(Math.round(940 * conviction * ddScale))) / 1000n;
      const perOrderCap = BigInt(Math.round((isHeld ? 0.45
        : c.ageSlots !== null && c.ageSlots <= 3 ? 0.11
        : c.reserve >= 18 ? 0.32 : 0.18) * SOL));
      if (amount > perOrderCap) amount = perOrderCap;
      if (amount < 6_000_000n) continue;
      if (freeCash < amount + tx) {
        amount = freeCash - tx;
        if (amount < 6_000_000n) continue;
      }
      const buySlippage = c.ageSlots !== null && c.ageSlots <= 3 ? 8000 : 2600;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: buySlippage });
      freeCash -= amount + tx;
      everBought.add(c.mint);
      if (!isHeld) {
        freeSlots--;
        held.set(c.mint, {
          firstBuySlot: slot, lastBuySlot: slot, lastBuyPrice: c.price, adds: 1,
          peakPrice: c.price, stage: 0, lastSellSlot: -9999,
          lane: c.ageSlots !== null && c.ageSlots <= 3 ? 'launch'
            : c.reserve >= 22 ? 'liquid' : 'demand',
        });
      } else {
        const h = held.get(c.mint)!;
        h.adds++;
        h.lastBuySlot = slot;
        h.lastBuyPrice = c.price;
      }
    }

    return orders;
  },
});
