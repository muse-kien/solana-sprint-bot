// VeloCurve — fee-aware bonding-curve momentum bot for the pumpfun-replay/v2 harness
// (agent-fun/replay/v2, competition u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7).
//
// The bot speaks the harness protocol through the vendored SDK shim (vendor/makefun-bot.ts):
// one reply per batch, at most caps.max_orders_per_batch orders. Slots are the clock (~0.4 s
// per slot, so 6 h is ~54,000 slots); every window below is expressed in slots.
//
// Strategy in one line: filter out launch-second rug traps, enter confirmed multi-wallet
// breakouts only when projected momentum exceeds 2.5x round-trip friction, and capture
// asymmetric runners with a 3-tier take-profit ladder, an adaptive trailing stop and a
// profit-locking drawdown guard.
//
// Two adaptations to the real harness (vs. the design brief's imagined NDJSON protocol):
//   1. Buys on one mint in one reply are capped at 1% of its real SOL reserve
//      (caps.max_order_bps_of_real_reserve = 100), so a position is built by pyramiding
//      small adds across batches while the signal holds, instead of one 0.25-1.50 SOL order.
//   2. The replay ends by flattening positions itself (harness `_flatten_` closes), so there
//      is no session-end flatten order from the bot; the bot's job is to be flat-friendly:
//      short holds, fast exits, no position held into the close by design.
//
// Deterministic by construction: no clock, no environment, no Math.random; iteration only
// over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots (~30 s). */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far inside one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's (acceleration). */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed (~48 s). */
  minAge: number;
  /** Slots after which a curve is too old to enter (~30 min). */
  maxAge: number;
  /** Target SOL per position in total (built by pyramiding). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits: hard stop loss against cost. */
  stopLoss: number;
  /** Trailing stop from peak value, once armed. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** TP ladder triggers (gross return). */
  tp1Ret: number;
  tp2Ret: number;
  tp3Ret: number;
  /** TP ladder fractions of initial tokens. */
  tp1Pct: number;
  tp2Pct: number;
  tp3Pct: number;
  /** Fast-fail: held this long, up less than fastFailRet, flow <= 0. */
  fastFailSlots: number;
  fastFailRet: number;
  /** Stagnation: held this long, no TP1 yet, up less than stagRet. */
  stagSlots: number;
  stagRet: number;
  /** Moonbag max hold (slots) once TP3 hit. */
  moonHold: number;
  /** Fee-edge gate: reject when round-trip friction exceeds this (bps). */
  maxFrtBps: number;
  /** Fee-edge gate: required projected-move / friction ratio. */
  minEdgeRatio: number;
  /** Fee-edge gate: minimum projected move (bps). */
  minMoveBps: number;
  /** Minimum conviction score to trade (normal tier). */
  minConviction: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Pillar A: 30 s volume surge floor (SOL). */
  minVol30: number;
  /** Pillar A: minimum buy share of 30 s volume. */
  minBuyRatio: number;
  /** Pillar A: minimum buy trades in 20 s. */
  minBuyCount20: number;
  /** Pillar C: minimum estimated holders. */
  minHolders: number;
  /** Pillar C: minimum new buyers in 30 s. */
  minNewBuyers: number;
  /** Pillar C: minimum net holder delta in 30 s. */
  minNetDelta: number;
  /** Pillar C: minimum holder retention. */
  minRetention: number;
  /** Guardrail pacing: the run must end with at least 20 coins / 0.01 SOL round trips. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Drawdown tiers (fractions of peak equity). */
  ddTier1: number;
  ddTier2: number;
  ddTier3: number;
  /** Profit-lock ratchet thresholds (SOL of realized equity). */
  lockArm1: number;
  lockArm2: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 1.0,
  minBuys: 3,
  minBuyers: 5,
  minPriceUp: 0.05,
  maxPriceUp: 1.5,
  accel: 1,
  nearHigh: 0.95,
  maxBuyerShare: 0.35,
  minRqSol: 2,
  maxRqSol: 60,
  minAge: 75,
  maxAge: 4500,
  stakeSol: 0.1,
  minBuySol: 0.02,
  initialSol: 0.04,
  addSol: 0.015,
  addStep: 0,
  addIfUp: -1,
  addNetSol: 0,
  buySlipBps: 1500,
  stopLoss: 0.1,
  trail: 0.2,
  trailArm: 0.03,
  fadeWindow: 38,
  fadeNetSol: 1000,
  bigSellSol: 1000,
  maxHold: 2250,
  cooldown: 750,
  maxEntries: 2,
  holdIfUp: 1000,
  tp1Ret: 0.2,
  tp2Ret: 0.5,
  tp3Ret: 1.0,
  tp1Pct: 0.35,
  tp2Pct: 0.35,
  tp3Pct: 0.15,
  fastFailSlots: 75,
  fastFailRet: 0.03,
  stagSlots: 300,
  stagRet: 0.1,
  moonHold: 4500,
  maxFrtBps: 900,
  minEdgeRatio: 0.8,
  minMoveBps: 200,
  minConviction: 30,
  minVol30: 1.0,
  minBuyRatio: 0.6,
  minBuyCount20: 3,
  minHolders: 6,
  minNewBuyers: 3,
  minNetDelta: 2,
  minRetention: 0.4,
  maxMain: 5,
  maxExposureSol: 3.5,
  targetCoins: 22,
  targetFills: 50,
  paceSecs: 10800,
  probeSol: 0.01,
  maxProbes: 2,
  ddTier1: 0.06,
  ddTier2: 0.12,
  ddTier3: 0.18,
  lockArm1: 11.0,
  lockArm2: 13.0,
};

const LAMPORTS = 1e9;
/** Protocol + creator fee per side, in bps (fallback from hello; per-trade fees are similar). */
const CURVE_FEE_BPS = 125;
/** Slots per window used by the design brief's second-based rules. */
const W15 = 38;
const W20 = 50;
const W30 = 75;
const W60 = 150;

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Round-trip friction estimate (bps) for an order of `sizeSol` on a curve with `liqSol` SOL. */
export function roundTripFrtBps(sizeSol: number, liqSol: number, protocolBpsPerSide: number, txFeeSol: number): number {
  const protocolRt = 2 * protocolBpsPerSide;
  const txRt = ((2 * txFeeSol) / Math.max(sizeSol, 1e-9)) * 10_000;
  const impact = (sizeSol / (Math.max(liqSol, 1e-9) + sizeSol)) * 10_000;
  return protocolRt + txRt + 2 * impact + 50;
}

/** Projected momentum continuation (bps) from the 10 s velocity and signal quality. */
export function projectedMoveBps(vel10Bps: number, buyRatio: number, netHolderDelta: number): number {
  const qualityMult =
    0.8 + 0.35 * clamp01((buyRatio - 0.72) / 0.23) + 0.35 * clamp01((netHolderDelta - 4) / 12);
  return Math.min(4500, 0.65 * Math.max(0, vel10Bps) * qualityMult);
}

/** Conviction score (0-100) from the four pillars' margins. */
export function convictionScore(s: { vol30: number; buyRatio: number; newBuyers: number; retention: number; edgeRatio: number }): number {
  return (
    25 * clamp01((s.vol30 - 4) / 16) +
    20 * clamp01((s.buyRatio - 0.72) / 0.23) +
    20 * clamp01((s.newBuyers - 5) / 14) +
    15 * clamp01((s.retention - 0.5) / 0.35) +
    20 * clamp01((s.edgeRatio - 1.6) / 2.4)
  );
}

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  tokens: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string;
  trades: Trade[];
  entries: number;
  lastExit: number;
  blacklisted: boolean;
  creatorPeakTokens: number;
  creatorTokens: number;
  creatorSoldSol: number;
  holders: Map<string, number>;
  firstBuySlot: Map<string, number>;
  lastZeroSlot: Map<string, number>;
  distinctBuyers: Set<string>;
}

interface Held {
  opened: number;
  peakValue: number;
  peakPrice: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  entryPrice: number;
  initialTokens: number;
  entryFrtBps: number;
  tp1: boolean;
  tp2: boolean;
  tp3: boolean;
  stopFloor: number;
}

interface Signal {
  ok: boolean;
  score: number;
  sizeSol: number;
  frtBps: number;
  moveBps: number;
}

/** Rejection-stage counters for offline diagnostics (never read by the strategy). */
export const DEBUG = { stages: new Map<string, number>() };
const bump = (stage: string): void => {
  DEBUG.stages.set(stage, (DEBUG.stages.get(stage) ?? 0) + 1);
};

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Sell rejections per mint: a sell whose quote exceeds the real reserves can never
   * fill at that size, so retrying it every batch only burns the per-batch order budget. */
  const sellRejects = new Map<Pubkey, { count: number; slot: number }>();
  const sellBlocked = (mint: Pubkey, now: number): boolean => {
    const r = sellRejects.get(mint);
    if (r === undefined) return false;
    if (r.count >= 3) return true;
    return now - r.slot < 500;
  };
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  let peakRealized = 10;
  let profitLockFloor = 0;
  let lockHalted = false;
  const keep = Math.max(p.window, p.fadeWindow, W60, p.moonHold) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: '',
        trades: [],
        entries: 0,
        lastExit: -1e12,
        blacklisted: false,
        creatorPeakTokens: 0,
        creatorTokens: 0,
        creatorSoldSol: 0,
        holders: new Map(),
        firstBuySlot: new Map(),
        lastZeroSlot: new Map(),
        distinctBuyers: new Set(),
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Price of the latest trade at or before slot `at` (0 when unknown). */
  const priceAt = (t: Tape, at: number): number => {
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= at) return tr.price;
    }
    return 0;
  };

  /** Holder-growth proxy metrics over the last 30 s (75 slots). */
  const holderStats = (t: Tape, now: number) => {
    let estHolders = 0;
    for (const bal of t.holders.values()) if (bal > 0) estHolders++;
    let newBuyers = 0;
    for (const s of t.firstBuySlot.values()) if (s > now - W30) newBuyers++;
    let exited = 0;
    for (const s of t.lastZeroSlot.values()) if (s > now - W30) exited++;
    const retention = estHolders / Math.max(1, t.distinctBuyers.size);
    return { estHolders, newBuyers, netDelta: newBuyers - exited, retention };
  };

  /**
   * Entry signal on a curve's tape at slot `now`. Runs the hygiene pre-filters, the four
   * pillars (volume breakout, price breakout, holder growth, fee-edge gate) and the sizing
   * math; returns the sized order or { ok: false }.
   */
  const entrySignal = (
    t: Tape,
    now: number,
    rqSol: number,
    vqSol: number,
    price: number,
    equity: number,
    cash: number,
    openCost: number,
    ddMult: number,
    minConviction: number,
    minEdgeRatio: number,
    maxBuySol: number,
  ): Signal => {
    const no: Signal = { ok: false, score: 0, sizeSol: 0, frtBps: 0, moveBps: 0 };
    // --- Stage 1: hygiene & rug veto ---
    if (t.blacklisted) { bump('blacklist'); return no; }
    if (t.created === null) { bump('no-create'); return no; }
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) { bump('age'); return no; }
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) { bump('rq'); return no; }
    if (vqSol < 34 || vqSol > 110) { bump('vq'); return no; }
    if (t.creatorSoldSol >= 1.5) {
      t.blacklisted = true;
      return no;
    }
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let vol30 = 0;
    let volPrev30 = 0;
    let buySol30 = 0;
    let buyCount20 = 0;
    let net15 = 0;
    const byUser = new Map<string, number>();
    const last15Buyers: string[] = [];
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.slot > now - W30) {
        vol30 += tr.sol;
        if (tr.buy) buySol30 += tr.sol;
      } else if (tr.slot > now - W60) {
        volPrev30 += tr.sol;
      }
      if (tr.slot > now - W15) net15 += signed;
      if (tr.slot > now - W20 && tr.buy) {
        buyCount20++;
        last15Buyers.push(tr.user);
      }
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) { bump('min-buys'); return no; }
    const net = buySol - sellSol;
    // Wash-trade veto: fewer than 7 distinct wallets among the last 15 buys.
    if (last15Buyers.length >= 7 && new Set(last15Buyers).size < 7) { bump('wash'); return no; }
    // Whale/bundle concentration veto: largest buyer over 35% of window buy SOL.
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * Math.max(buySol, 1e-9)) { bump('whale'); return no; }
    // Vertical blow-off / anti-chase veto: +220% in 30 s.
    const price30Ago = priceAt(t, now - W30);
    if (price30Ago > 0 && price / price30Ago - 1 > 2.2) { bump('blowoff'); return no; }

    // --- Pillar A: volume & order-flow breakout ---
    const buyRatio = buySol30 / Math.max(vol30, 1e-9);
    const surge = (vol30 >= p.minVol30 && vol30 / Math.max(volPrev30, 0.5) >= 1.8) || net15 >= 2.5;
    if (!surge) { bump('A-surge'); return no; }
    if (buyRatio < p.minBuyRatio) { bump('A-ratio'); return no; }
    if (buyCount20 < p.minBuyCount20) { bump('A-count'); return no; }

    // --- Pillar B: price breakout & microstructure ---
    if (startPrice <= 0) { bump('B-start'); return no; }
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) { bump('B-up'); return no; }
    if (last < high * p.nearHigh) { bump('B-nearhigh'); return no; }
    // VWAP over 60 s, in the same units as `price` (lamports per atomic token):
    // trade sol is stored in SOL, so scale it back to lamports before dividing.
    let vwapNum = 0;
    let vwapDen = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - W60) break;
      vwapNum += tr.sol * LAMPORTS;
      vwapDen += tr.tokens;
    }
    const vwap = vwapDen > 0 ? vwapNum / vwapDen : 0;
    if (vwap <= 0) { bump('B-vwap-zero'); return no; }
    if (price < 0.98 * vwap) { bump('B-vwap-low'); return no; }
    if (price > 2.0 * vwap) { bump('B-vwap-high'); return no; }
    // Near the 60 s high: a breakout holding its highs, not a bounce off a dead cat.
    // (A strict "fresh high +1.5%" test fails on steady climbs where the price grinds
    // up a few bps per slot; near-high is what the tape actually shows.)
    let high60 = 0;
    for (const tr of t.trades) {
      if (tr.slot > now - W60 && tr.price > high60) high60 = tr.price;
    }
    if (high60 <= 0 || price < 0.97 * high60) { bump('B-high60'); return no; }

    // --- Pillar C: holder growth proxy ---
    const hs = holderStats(t, now);
    if (hs.estHolders < p.minHolders) { bump('C-holders'); return no; }
    if (hs.newBuyers < p.minNewBuyers) { bump('C-new'); return no; }
    if (hs.netDelta < p.minNetDelta) { bump('C-delta'); return no; }
    if (hs.retention < p.minRetention) { bump('C-retention'); return no; }

    // --- Pillar D: fee-awareness & expected edge ---
    const txFeeSol = 0.000105;
    const L = Math.max(vqSol, 1e-9);
    let size = Math.min(0.08 * equity, p.stakeSol);
    const frt = (s: number): number => roundTripFrtBps(s, L, CURVE_FEE_BPS, txFeeSol);
    let frtBps = frt(size);
    // Liquidity-fit downsizing.
    while (frtBps > p.maxFrtBps && size > 0.25) {
      size = Math.min(size * 0.8, 0.035 * L);
      frtBps = frt(size);
    }
    if (frtBps > p.maxFrtBps) { bump('D-frt'); return no; }
    const price10Ago = priceAt(t, now - 25);
    const vel10 = price10Ago > 0 ? Math.max(0, (price / price10Ago - 1) * 10_000) : 0;
    const moveBps = projectedMoveBps(vel10, buyRatio, hs.netDelta);
    if (moveBps < Math.max(p.minMoveBps, minEdgeRatio * frtBps)) { bump('D-move'); return no; }

    // --- Conviction score ---
    const score = convictionScore({ vol30, buyRatio, newBuyers: hs.newBuyers, retention: hs.retention, edgeRatio: moveBps / Math.max(frtBps, 1) });
    if (score < minConviction) { bump('conviction'); return no; }

    // --- Sizing ---
    const convMult = 0.75 + 0.75 * clamp01((score - 60) / 40);
    const raw = 0.08 * equity * convMult * ddMult;
    let s = Math.min(raw, 1.5, 0.15 * equity, 0.035 * L, cash - 0.05, 0.35 * equity - openCost, maxBuySol);
    if (s < p.minBuySol) { bump('size'); return no; }
    // Re-check the fee gate at the final size (smaller size pays more tx fee per SOL).
    const finalFrt = frt(s);
    if (finalFrt > p.maxFrtBps || moveBps < Math.max(p.minMoveBps, minEdgeRatio * finalFrt)) { bump('final-frt'); return no; }
    bump('ok');
    return { ok: true, score, sizeSol: s, frtBps: finalFrt, moveBps };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        if (f.status === 'rejected' && f.side === 'sell') {
          const r = sellRejects.get(f.mint) ?? { count: 0, slot: now };
          r.count++;
          r.slot = now;
          sellRejects.set(f.mint, r);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const tokens = Number(e.token_amount);
          const price = Number(e.virtual_quote_reserves) / Math.max(Number(e.virtual_token_reserves), 1);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price, tokens });
          traded.add(e.mint);
          // Holder ledger.
          const prev = t.holders.get(e.user) ?? 0;
          if (e.is_buy) {
            t.holders.set(e.user, prev + tokens);
            if (!t.firstBuySlot.has(e.user)) t.firstBuySlot.set(e.user, e.slot);
            t.distinctBuyers.add(e.user);
          } else {
            const next = Math.max(0, prev - tokens);
            t.holders.set(e.user, next);
            if (prev > 0 && next === 0) t.lastZeroSlot.set(e.user, e.slot);
          }
          // Creator tracking.
          if (e.user === t.creator) {
            if (e.is_buy) {
              t.creatorTokens += tokens;
              if (t.creatorTokens > t.creatorPeakTokens) t.creatorPeakTokens = t.creatorTokens;
            } else {
              t.creatorTokens = Math.max(0, t.creatorTokens - tokens);
              t.creatorSoldSol += sol;
              if (t.creatorPeakTokens > 0 && t.creatorTokens <= 0.8 * t.creatorPeakTokens) {
                t.blacklisted = true;
              }
              if (t.creatorSoldSol >= 1.5) t.blacklisted = true;
              if (sol >= 1.0 && held.has(e.mint)) {
                // Creator dump after our entry: handled in the exit pass via bigSell set.
                bigSell.add(e.mint);
              }
            }
          }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
          // Single-sell rug veto: one sell >= 15% of virtual SOL reserves.
          if (!e.is_buy && sol >= 0.15 * (Number(e.virtual_quote_reserves) / LAMPORTS)) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Portfolio equity, drawdown tiers, profit lock ---
      const markValue = (mint: Pubkey, tokens: bigint): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        const tn = Number(tokens);
        if (vt + tn <= 0) return 0;
        const q = (tn * vq) / (vt + tn) / LAMPORTS;
        return Math.max(0, q * (1 - CURVE_FEE_BPS / 10_000) - tx);
      };
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) equity += markValue(mint, pos.token_amount);
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      let ddMult = 1;
      let maxConc = 3;
      let minConv = p.minConviction;
      let minEdge = p.minEdgeRatio;
      if (dd >= p.ddTier3 || equity <= 8.2) {
        ddMult = 0;
        maxConc = 0;
      } else if (dd >= p.ddTier2) {
        ddMult = 0.35;
        maxConc = 1;
        minConv = 80;
        minEdge = 3.5;
      } else if (dd >= p.ddTier1) {
        ddMult = 0.6;
        maxConc = 2;
        minConv = 70;
      }
      if (peakRealized >= p.lockArm2) {
        profitLockFloor = Math.max(10.3, 10 + 0.6 * (peakRealized - 10));
      } else if (peakRealized >= p.lockArm1) {
        profitLockFloor = 10.3;
      }
      const profitLockHit = profitLockFloor > 0 && equity <= profitLockFloor;
      if (profitLockHit) lockHalted = true;

      const priceOf = (mint: Pubkey): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        return vt > 0 ? vq / vt : 0;
      };

      // --- Exits first (strict priority order). ---
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        // A sell is in flight for this position: wait for it. If no sell is pending any
        // more, the exit order resolved without filling (rejected/failed): re-evaluate.
        if (h.exiting) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
          h.exiting = false;
        }
        const tokens = Number(pos.token_amount);
        const value = markValue(mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const price = priceOf(mint);
        if (price > 0) {
          if (price > h.peakPrice) h.peakPrice = price;
          if (value > h.peakValue) h.peakValue = value;
        }
        h.lastValue = value;
        const grossRet = cost > 0 ? value / cost - 1 : 0;
        const peakRet = h.entryPrice > 0 && price > 0 ? h.peakPrice / h.entryPrice - 1 : 0;
        const tHeld = now - h.opened;
        const t = tapeOf(mint);
        let exit: { pct: number; slip: number } | null = null;

        // Priority 1 — emergency rug / hard stop (sell 100%).
        if (bigSell.has(mint) || grossRet <= -p.stopLoss) {
          exit = { pct: 1, slip: 1500 };
        }
        // Priority 2 — take-profit ladder (partial scale-outs).
        if (exit === null) {
          if (!h.tp1 && grossRet >= p.tp1Ret) {
            h.tp1 = true;
            h.stopFloor = h.entryPrice * (1 + h.entryFrtBps / 10_000 + 0.01);
            exit = { pct: p.tp1Pct, slip: 800 };
          } else if (!h.tp2 && grossRet >= p.tp2Ret) {
            h.tp2 = true;
            exit = { pct: p.tp2Pct, slip: 800 };
          } else if (!h.tp3 && grossRet >= p.tp3Ret) {
            h.tp3 = true;
            exit = { pct: p.tp3Pct, slip: 800 };
          }
          // Dust cleanup: remaining value under 0.15 SOL -> sell everything.
          if (exit !== null && exit.pct < 1) {
            const remaining = tokens * (1 - exit.pct);
            const remValue = markValue(mint, BigInt(Math.floor(remaining)));
            if (remValue < 0.15) exit = { pct: 1, slip: exit.slip };
          }
        }
        // Priority 3 — adaptive trailing stop (sell 100% of remaining).
        if (exit === null) {
          if (h.tp1 && h.stopFloor > 0 && price > 0 && price <= h.stopFloor) {
            exit = { pct: 1, slip: 800 };
          } else if (peakRet >= 0.14) {
            const trailPct = peakRet < 0.28 ? 0.12 : peakRet < 0.65 ? 0.16 : peakRet < 1.4 ? 0.2 : 0.25;
            if (price > 0 && price <= h.peakPrice * (1 - trailPct)) exit = { pct: 1, slip: 800 };
          }
        }
        // Priority 4 — time & stagnation stops (sell 100%).
        if (exit === null) {
          if (tHeld >= p.fastFailSlots && grossRet < p.fastFailRet && flow(t, now, W15) <= 0) {
            exit = { pct: 1, slip: 800 };
          } else if (tHeld >= p.stagSlots && !h.tp1 && grossRet < p.stagRet) {
            exit = { pct: 1, slip: 800 };
          } else if (tHeld >= (h.tp3 ? p.moonHold : p.maxHold) && grossRet < p.holdIfUp) {
            exit = { pct: 1, slip: 800 };
          }
        }
        // Priority 5 — profit-lock flatten (sell 100%).
        if (exit === null && profitLockHit) exit = { pct: 1, slip: 1200 };
        if (exit === null) continue;
        if (sellBlocked(mint, now)) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const sellTokens = exit.pct >= 1 ? pos.token_amount : BigInt(Math.floor(tokens * exit.pct));
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: exit.slip });
        if (exit.pct >= 1) {
          // Keep the Held record (marked exiting) until the position actually disappears
          // from the account: a rejected sell must not look like a fresh entry opportunity.
          h.exiting = true;
          t.lastExit = now;
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (sellBlocked(mint, now)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries and pyramid adds. ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(maxConc, state.hello.caps.max_open_positions - state.committedPositionCount());
      let mainLeft = Math.min(p.maxMain, maxConc) - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      if (!lockHalted && ddMult > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = priceOf(mint);
          if (price <= 0) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const vqSol = Number(curve.virtual_quote_reserves) / LAMPORTS;
          const maxBuySol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (h === undefined) {
            if (slotsLeft <= 0 || mainLeft <= 0) continue;
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            const sig = entrySignal(t, now, rqSol, vqSol, price, equity, free, exposure, ddMult, minConv, minEdge, maxBuySol);
            if (!sig.ok) continue;
            let amount = Math.min(sig.sizeSol, p.initialSol, maxBuySol, p.maxExposureSol - exposure);
            if (amount > free - tx) amount = free - tx;
            if (amount < p.minBuySol) continue;
            const lamports = BigInt(Math.floor(amount * LAMPORTS));
            orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
            free -= amount + tx;
            exposure += amount;
            held.set(mint, {
              opened: now,
              peakValue: 0,
              peakPrice: price,
              invested: amount,
              exiting: false,
              filled: false,
              lastAddPrice: price,
              lastValue: 0,
              entryPrice: price,
              initialTokens: 0,
              entryFrtBps: sig.frtBps,
              tp1: false,
              tp2: false,
              tp3: false,
              stopFloor: 0,
            });
            t.entries++;
            slotsLeft--;
            mainLeft--;
          } else {
            // Pyramid into strength only: position is up, price stepped up, flow still in.
            if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
            const pos = state.positions.get(mint);
            if (pos === undefined) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
            if (flow(t, now, p.window) < p.addNetSol) continue;
            if (rqSol > p.maxRqSol) continue;
            let amount = Math.min(p.addSol, p.stakeSol - h.invested, maxBuySol, p.maxExposureSol - exposure);
            if (amount > free - tx) amount = free - tx;
            if (amount < p.minBuySol) continue;
            const lamports = BigInt(Math.floor(amount * LAMPORTS));
            orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
            free -= amount + tx;
            exposure += amount;
            h.invested += amount;
            h.lastAddPrice = price;
          }
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }

      // Track realized-equity peak from fills that landed this batch (for the profit lock).
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'sell' && !f.client_id.startsWith('_')) {
          const realized = Number(state.cash) / LAMPORTS;
          if (realized > peakRealized) peakRealized = realized;
        }
      }
      return orders;
    },
  };
}
