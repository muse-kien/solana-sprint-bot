// Local replay executor: a dependency-free port of the pumpfun-replay/v2 market model
// (constant-product bonding curve, protocol + creator fees, per-tx fees, 2-slot latency,
// 1%-of-real-reserve buy cap, slippage rejects, seeded failed transactions, force-closes on
// CompleteEvent and a final flatten). Written from the protocol description; the bot under
// test never imports this file — the grader's own engine is what scores.
//
// Usage: simulate(batches, hello, bot, opts) -> SimResult

import { BotState, type Batch, type Bot, type Fill, type Hello, type Mark, type Order } from '../vendor/makefun-bot.ts';

const BPS = 10_000n;
const LAMPORTS = 1_000_000_000n;

/** Deterministic 32-bit PRNG (mulberry32) seeded from a string. */
export function rngFrom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 64-bit mix used for the seeded failed-transaction draw. */
function mix64(z0: bigint): bigint {
  const MASK = (1n << 64n) - 1n;
  let z = z0 & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}

export function makeHello(seed = '1'): Hello {
  // The harness seed is a u64 decimal string; hash an arbitrary label into one.
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const numericSeed = (BigInt(h >>> 0) * 2654435761n + 97n).toString();
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: numericSeed,
    universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 0 } },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
}

interface CurveState {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}
interface FeeBps {
  protocol: bigint;
  creator: bigint;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);
const sellQuoteOut = (t: bigint, s: CurveState): bigint => (t * s.vq) / (s.vt + t);
const buyQuoteInForTokens = (t: bigint, s: CurveState): bigint => (t * s.vq) / (s.vt - t) + 1n;
const buyTokensOutForQuote = (q: bigint, s: CurveState): bigint => (q <= 1n ? 0n : ((q - 1n) * s.vt) / (s.vq + q - 1n));

function quoteBuyExactIn(spend: bigint, s: CurveState, bps: FeeBps) {
  const net0 = (spend * BPS) / (BPS + bps.protocol + bps.creator);
  const fee = feeOf(net0, bps.protocol);
  const creatorFee = feeOf(net0, bps.creator);
  const over = net0 + fee + creatorFee > spend ? net0 + fee + creatorFee - spend : 0n;
  const q0 = net0 - over;
  const t = buyTokensOutForQuote(q0, s);
  if (t > s.rt) {
    const tc = s.rt;
    if (tc === 0n) return { q: 0n, t: 0n, paid: 0n, fees: 0n };
    const q = buyQuoteInForTokens(tc, s);
    return { q, t: tc, paid: q + feeOf(q, bps.protocol) + feeOf(q, bps.creator), fees: feeOf(q, bps.protocol) + feeOf(q, bps.creator) };
  }
  return { q: q0, t, paid: q0 + fee + creatorFee, fees: fee + creatorFee };
}

function quoteSell(t: bigint, s: CurveState, bps: FeeBps) {
  const q = sellQuoteOut(t, s);
  const fees = feeOf(q, bps.protocol) + feeOf(q, bps.creator);
  return { q, proceeds: q - fees, fees };
}

export interface SimResult {
  netPnl: bigint;
  fills: number;
  mints: number;
  rejected: number;
  failed: number;
  maxDrawdown: number;
  totalFees: bigint;
  trips: { mint: string; open: number; close: number; pnl: bigint }[];
  perMint: Map<string, bigint>;
  rejectReasons: Record<string, number>;
  /** Sampled equity curve in SOL (every 25th batch + final). */
  equityCurve: number[];
}

export interface SimOptions {
  feeMultiplier?: bigint;
  disableFailedTx?: boolean;
  endSlot?: number;
}

interface Pending {
  order: Order;
  seq: number;
  index: number;
  decidedSlot: number;
  fillSlot: number;
  reject: string | null;
  decision: CurveState | null;
}

interface MintRt {
  state: CurveState;
  stateSlot: number;
  lastTrade: any | null;
  lastTradeSlot: number;
  complete: boolean;
  offset: { quote: bigint; tokens: bigint };
}

export function simulate(
  batches: { slot: number; events: any[] }[],
  hello: Hello,
  bot: Bot,
  opts: SimOptions = {},
): SimResult {
  const mult = opts.feeMultiplier ?? 1n;
  const txFee = (BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports)) * mult;
  const latency = hello.latency_slots;
  const caps = hello.caps;
  const seedNum = BigInt(hello.seed);
  const mints = new Map<string, MintRt>();
  const pending: Pending[] = [];
  const usedIds = new Set<string>();
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const startCash = BigInt(hello.capital.lamports);
  let cash = startCash;
  let undelivered: Fill[] = [];
  let seq = 0;
  let closeCounter = 0;
  let fills = 0;
  let rejected = 0;
  let failed = 0;
  let totalFees = 0n;
  const rejectReasons: Record<string, number> = {};
  const filledMints = new Set<string>();
  const perMint = new Map<string, bigint>();
  const openPnl = new Map<string, { pnl: bigint; open: number }>();
  const trips: SimResult['trips'] = [];
  let peak = startCash;
  let maxDd = 0;
  const equityCurve: number[] = [Number(startCash) / 1e9];
  const endSlot = opts.endSlot ?? (batches.length > 0 ? batches[batches.length - 1]!.slot : 0);

  const flow = (mint: string, d: bigint) => {
    perMint.set(mint, (perMint.get(mint) ?? 0n) + d);
    const o = openPnl.get(mint);
    if (o) o.pnl += d;
  };
  const closeTrip = (mint: string, slot: number) => {
    const o = openPnl.get(mint);
    if (!o) return;
    trips.push({ mint, open: o.open, close: slot, pnl: o.pnl });
    openPnl.delete(mint);
  };
  const reserves = (m: MintRt): CurveState => {
    const o = m.offset;
    return { vq: m.state.vq + o.quote, vt: m.state.vt - o.tokens, rq: m.state.rq + o.quote, rt: m.state.rt - o.tokens };
  };
  const feesFor = (landing: any | null): FeeBps =>
    landing !== null && BigInt(landing.fee_basis_points ?? 0) > 0n
      ? { protocol: BigInt(landing.fee_basis_points) * mult, creator: BigInt(landing.creator_fee_basis_points ?? 0) * mult }
      : { protocol: BigInt(hello.fees.protocol_bps_fallback) * mult, creator: BigInt(hello.fees.creator_bps_fallback) * mult };
  const closeQuote = (m: MintRt, tokens: bigint) => {
    const s = reserves(m);
    const bps = feesFor(m.lastTrade);
    const raw = quoteSell(tokens, s, bps);
    const q = raw.q > s.rq ? s.rq : raw.q;
    const proceeds = q - feeOf(q, bps.protocol) - feeOf(q, bps.creator);
    return { q, proceeds, net: proceeds - txFee, abandon: proceeds - txFee <= 0n };
  };
  const equityNow = () => {
    let e = cash;
    for (const [mint, p] of positions) {
      const c = closeQuote(mints.get(mint)!, p.tokens);
      if (!c.abandon) e += c.net;
    }
    return e;
  };
  const pushEquity = (e: bigint) => {
    if (e > peak) peak = e;
    const dd = Number(peak - e) / Number(peak);
    if (dd > maxDd) maxDd = dd;
  };
  const deliver = (p: Pending, status: Fill['status'], reason: string | null, quote: bigint, tokens: bigint, fee: bigint): void => {
    if (status === 'rejected') {
      rejected++;
      rejectReasons[reason!] = (rejectReasons[reason!] ?? 0) + 1;
    }
    if (status === 'failed') failed++;
    if (status === 'filled') {
      fills++;
      filledMints.add(p.order.mint);
    }
    undelivered.push({
      client_id: p.order.client_id,
      mint: p.order.mint,
      side: p.order.side,
      status,
      reason: reason as Fill['reason'],
      decided_slot: p.decidedSlot,
      slot: p.fillSlot,
      quote_lamports: quote.toString(),
      token_amount: tokens.toString(),
      fee_lamports: fee.toString(),
      tx_fee_lamports: status === 'rejected' ? '0' : txFee.toString(),
      fee_fallback: false,
    });
  };
  const openCount = () => {
    let n = 0;
    for (const p of positions.values()) if (p.tokens > 0n) n++;
    return n;
  };
  const isFailed = (p: Pending) =>
    !opts.disableFailedTx &&
    mix64(seedNum + 0x6661696c65642d74n + BigInt(p.seq) * 1000003n + BigInt(p.index)) % 10_000n < BigInt(hello.fees.failed_tx_bps);
  const spent = { seq: -1, byMint: new Map<string, bigint>() };

  const resolve = (p: Pending): void => {
    if (p.reject !== null) return deliver(p, 'rejected', p.reject, 0n, 0n, 0n);
    const m = mints.get(p.order.mint)!;
    if (m.complete) return deliver(p, 'rejected', 'token_complete', 0n, 0n, 0n);
    const landing = m.lastTradeSlot === p.fillSlot ? m.lastTrade : null;
    const bps = feesFor(landing);
    const slip = BigInt(p.order.max_slippage_bps);
    const decision = p.decision!;
    const s = reserves(m);
    if (p.order.side === 'sell') {
      const pos = positions.get(p.order.mint);
      const t = BigInt(p.order.token_amount);
      if (pos === undefined || pos.tokens < t) return deliver(p, 'rejected', 'insufficient_tokens', 0n, 0n, 0n);
      const sq = quoteSell(t, s, bps);
      if (sq.q > s.rq) return deliver(p, 'rejected', 'max_order_size', 0n, 0n, 0n);
      if (sq.proceeds <= 0n) return deliver(p, 'rejected', 'zero_amount', 0n, 0n, 0n);
      const expected = quoteSell(t, decision, bps).proceeds;
      if (sq.proceeds * BPS < expected * (BPS - slip)) return deliver(p, 'rejected', 'max_slippage', 0n, 0n, 0n);
      if (cash < txFee) return deliver(p, 'rejected', 'insufficient_cash', 0n, 0n, 0n);
      if (isFailed(p)) {
        cash -= txFee;
        totalFees += txFee;
        flow(p.order.mint, -txFee);
        return deliver(p, 'failed', null, 0n, 0n, txFee);
      }
      cash += sq.proceeds - txFee;
      totalFees += sq.fees + txFee;
      flow(p.order.mint, sq.proceeds - txFee);
      const removed = pos.tokens === t ? pos.cost : (pos.cost * t) / pos.tokens;
      pos.tokens -= t;
      pos.cost -= removed;
      m.offset = { quote: m.offset.quote - sq.q, tokens: m.offset.tokens - t };
      if (pos.tokens === 0n) {
        positions.delete(p.order.mint);
        closeTrip(p.order.mint, p.fillSlot);
      }
      return deliver(p, 'filled', null, sq.proceeds, t, sq.fees);
    }
    const spend = BigInt(p.order.quote_lamports);
    const held = positions.get(p.order.mint);
    if ((held === undefined || held.tokens === 0n) && openCount() >= caps.max_open_positions) {
      return deliver(p, 'rejected', 'max_open_positions', 0n, 0n, 0n);
    }
    if (spent.seq !== p.seq) {
      spent.seq = p.seq;
      spent.byMint.clear();
    }
    const total = (spent.byMint.get(p.order.mint) ?? 0n) + spend;
    if (total * BPS > decision.rq * BigInt(caps.max_order_bps_of_real_reserve)) {
      return deliver(p, 'rejected', 'max_order_size', 0n, 0n, 0n);
    }
    spent.byMint.set(p.order.mint, total);
    const bq = quoteBuyExactIn(spend, s, bps);
    if (bq.t === 0n) return deliver(p, 'rejected', 'zero_amount', 0n, 0n, 0n);
    const expected = quoteBuyExactIn(spend, decision, bps).t;
    if (bq.t * BPS < expected * (BPS - slip)) return deliver(p, 'rejected', 'max_slippage', 0n, 0n, 0n);
    if (cash < spend + txFee) return deliver(p, 'rejected', 'insufficient_cash', 0n, 0n, 0n);
    if (isFailed(p)) {
      cash -= txFee;
      totalFees += txFee;
      flow(p.order.mint, -txFee);
      return deliver(p, 'failed', null, 0n, 0n, txFee);
    }
    cash -= bq.paid + txFee;
    totalFees += bq.fees + txFee;
    let pos = held;
    const opening = pos === undefined || pos.tokens === 0n;
    if (pos === undefined) {
      pos = { tokens: 0n, cost: 0n };
      positions.set(p.order.mint, pos);
    }
    if (opening) openPnl.set(p.order.mint, { pnl: 0n, open: p.fillSlot });
    flow(p.order.mint, -(bq.paid + txFee));
    pos.tokens += bq.t;
    pos.cost += bq.paid;
    m.offset = { quote: m.offset.quote + bq.q, tokens: m.offset.tokens + bq.t };
    return deliver(p, 'filled', null, bq.paid, bq.t, bq.fees);
  };

  const forceClose = (mint: string, why: string, slot: number) => {
    const pos = positions.get(mint)!;
    const m = mints.get(mint)!;
    const c = closeQuote(m, pos.tokens);
    const n = closeCounter++;
    const kind = c.abandon ? 'writeoff' : why;
    if (!c.abandon) {
      cash += c.net;
      totalFees += feeOf(c.q, feesFor(m.lastTrade).protocol) + feeOf(c.q, feesFor(m.lastTrade).creator) + txFee;
      flow(mint, c.net);
      m.offset = { quote: m.offset.quote - c.q, tokens: m.offset.tokens - pos.tokens };
    }
    undelivered.push({
      client_id: `_${kind}_${n}`,
      mint,
      side: 'sell',
      status: 'filled',
      reason: null,
      decided_slot: slot,
      slot,
      quote_lamports: c.abandon ? '0' : c.proceeds.toString(),
      token_amount: pos.tokens.toString(),
      fee_lamports: '0',
      tx_fee_lamports: c.abandon ? '0' : txFee.toString(),
      fee_fallback: false,
    });
    positions.delete(mint);
    closeTrip(mint, slot);
  };

  const account = () => ({
    cash_lamports: cash.toString(),
    positions: [...positions.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
  });
  const marks = (): Mark[] => {
    const want = new Set<string>(positions.keys());
    for (const p of pending) if (mints.has(p.order.mint)) want.add(p.order.mint);
    return [...want].sort().map((mint) => {
      const m = mints.get(mint)!;
      const s = reserves(m);
      return { mint, slot: m.stateSlot, virtual_token_reserves: s.vt.toString(), virtual_quote_reserves: s.vq.toString(), real_token_reserves: s.rt.toString(), real_quote_reserves: s.rq.toString() };
    });
  };

  const state = new BotState(hello);
  bot.onHello?.(state);
  for (const b of batches) {
    const x = b.slot;
    while (pending.length > 0 && pending[0]!.fillSlot < x) resolve(pending.shift()!);
    const completed: string[] = [];
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          state: { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) },
          stateSlot: x,
          lastTrade: null,
          lastTradeSlot: -1,
          complete: false,
          offset: { quote: 0n, tokens: 0n },
        });
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint)!;
        if (m === undefined) continue; // Trade for an unseen mint: ignore safely.
        const vq = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        const rq = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? 0);
        const rt = BigInt(e.real_token_reserves ?? 0);
        m.state = { vq, vt, rq, rt };
        m.stateSlot = x;
        m.lastTrade = e;
        m.lastTradeSlot = x;
      } else if (e.event === 'CompleteEvent') {
        mints.get(e.mint)!.complete = true;
        completed.push(e.mint);
      }
      // Unknown event types are ignored safely.
    }
    for (const mint of completed) if (positions.has(mint)) forceClose(mint, 'complete', x);
    while (pending.length > 0 && pending[0]!.fillSlot === x) resolve(pending.shift()!);
    const batch: Batch = { type: 'batch', seq, slot: x, events: b.events, marks: marks(), fills: undelivered, account: account() };
    undelivered = [];
    const eq = equityNow();
    pushEquity(eq);
    if (seq % 25 === 0) equityCurve.push(Number(eq) / 1e9);
    state.applyBatch(batch);
    const orders = state.toOrders(bot.onBatch(state, batch) as any);
    state.recordOrders(orders);
    orders.forEach((order, index) => {
      let reject: string | null = null;
      const amount = order.side === 'buy' ? order.quote_lamports : order.token_amount;
      if (index >= caps.max_orders_per_batch) reject = 'max_orders_per_batch';
      else if (usedIds.has(order.client_id)) reject = 'duplicate_client_id';
      else if (amount === '0') reject = 'zero_amount';
      else if (!mints.has(order.mint)) reject = 'not_in_universe';
      usedIds.add(order.client_id);
      const m = mints.get(order.mint);
      pending.push({ order, seq, index, decidedSlot: x, fillSlot: x + latency, reject, decision: m ? reserves(m) : null });
    });
    seq++;
  }
  while (pending.length > 0) {
    const p = pending.shift()!;
    if (p.fillSlot > endSlot) deliver(p, 'rejected', 'after_end', 0n, 0n, 0n);
    else resolve(p);
  }
  for (const mint of [...positions.keys()].sort()) forceClose(mint, 'flatten', endSlot);
  pushEquity(cash);
  equityCurve.push(Number(cash) / 1e9);
  return { netPnl: cash - startCash, fills, mints: filledMints.size, rejected, failed, maxDrawdown: maxDd, totalFees, trips, perMint, rejectReasons, equityCurve };
}
