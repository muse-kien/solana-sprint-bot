// Backtest runner: synthetic scenarios S1-S5 (per the build spec) plus the kit's dev
// dataset, all through the local executor in tools/sim.ts.
//
//   node tools/backtest.ts <kit dir> [--synth-only] [--dev-only] [--seeds N] [--json out.json]
//
// Prints one metrics row per scenario: net PnL, fills, coins, trips, win rate, avg win /
// avg loss, profit factor, max drawdown, total fees.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { makeHello, simulate, type SimResult } from './sim.ts';
import { generateTape, type Archetype } from './synth.ts';

const sol = (x: bigint): string => (Number(x) / 1e9).toFixed(4);

export interface Row {
  scenario: string;
  netSol: number;
  fills: number;
  coins: number;
  trips: number;
  wins: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number;
  maxDd: number;
  feesSol: number;
  rejected: number;
  failed: number;
  rejectReasons: Record<string, number>;
  equityCurve: number[];
  /** Per-trip net PnL in SOL (for attribution charts). */
  tripsPnl: number[];
}

function summarize(name: string, r: SimResult): Row {
  const wins = r.trips.filter((t) => t.pnl > 0n);
  const losses = r.trips.filter((t) => t.pnl <= 0n);
  const avgWin = wins.length > 0 ? Number(wins.reduce((s, t) => s + t.pnl, 0n)) / wins.length / 1e9 : 0;
  const avgLoss = losses.length > 0 ? Number(losses.reduce((s, t) => s + t.pnl, 0n)) / losses.length / 1e9 : 0;
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0n);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0n);
  const pf = grossLoss > 0n ? Number(grossWin) / Number(grossLoss) : grossWin > 0n ? Infinity : 0;
  return {
    scenario: name,
    netSol: Number(r.netPnl) / 1e9,
    fills: r.fills,
    coins: r.mints,
    trips: r.trips.length,
    wins: wins.length,
    winRate: r.trips.length > 0 ? wins.length / r.trips.length : 0,
    avgWin,
    avgLoss,
    profitFactor: pf,
    maxDd: r.maxDrawdown,
    feesSol: Number(r.totalFees) / 1e9,
    rejected: r.rejected,
    failed: r.failed,
    rejectReasons: r.rejectReasons,
    equityCurve: r.equityCurve,
    tripsPnl: r.trips.map((t) => Number(t.pnl) / 1e9),
  };
}

function printRow(r: Row): void {
  console.log(
    `${r.scenario.padEnd(12)} net ${r.netSol >= 0 ? '+' : ''}${r.netSol.toFixed(4)} SOL  fills ${String(r.fills).padStart(4)}  coins ${String(r.coins).padStart(3)}  trips ${String(r.trips).padStart(3)}  win ${(r.winRate * 100).toFixed(1)}%  avgW ${r.avgWin.toFixed(4)} / avgL ${r.avgLoss.toFixed(4)}  PF ${r.profitFactor === Infinity ? 'inf' : r.profitFactor.toFixed(2)}  dd ${(r.maxDd * 100).toFixed(2)}%  fees ${r.feesSol.toFixed(4)}  rej ${r.rejected} ${JSON.stringify(r.rejectReasons)} fail ${r.failed}`,
  );
}

const SCENARIOS: { name: string; launches: number; mix: Partial<Record<Archetype, number>>; seed: string }[] = [
  { name: 'S1-BASELINE', launches: 150, mix: { A: 0.55, B: 0.15, C: 0.15, D: 0.09, E: 0.04, F: 0.02 }, seed: 's1-101' },
  { name: 'S2-RUG_STORM', launches: 150, mix: { A: 0.75, B: 0.18, C: 0.06, D: 0.01 }, seed: 's2-102' },
  { name: 'S3-BULL_MANIA', launches: 200, mix: { A: 0.4, B: 0.1, C: 0.15, D: 0.18, E: 0.11, F: 0.06 }, seed: 's3-103' },
  { name: 'S4-CHOP', launches: 120, mix: { A: 0.35, B: 0.2, C: 0.43, D: 0.02 }, seed: 's4-104' },
  { name: 'S5-HIGH_FEE', launches: 150, mix: { A: 0.55, B: 0.15, C: 0.15, D: 0.09, E: 0.04, F: 0.02 }, seed: 's1-101' },
];

function runSynth(params: Params, mcSeeds: number): Row[] {
  const rows: Row[] = [];
  for (const sc of SCENARIOS) {
    const tape = generateTape(sc.seed, { launches: sc.launches, mix: sc.mix });
    const opts = sc.name === 'S5-HIGH_FEE' ? { feeMultiplier: 2n } : {};
    const r = simulate(tape, makeHello(sc.seed), createStrategy(params), opts);
    const row = summarize(sc.name, r);
    printRow(row);
    rows.push(row);
  }
  if (mcSeeds > 0) {
    const nets: number[] = [];
    let positive = 0;
    let worstDd = 0;
    const pfs: number[] = [];
    for (let i = 0; i < mcSeeds; i++) {
      const seed = `mc-${1001 + i}`;
      const tape = generateTape(seed, { launches: 150, mix: SCENARIOS[0]!.mix });
      const r = simulate(tape, makeHello(seed), createStrategy(params));
      const row = summarize(`MC-${seed}`, r);
      nets.push(row.netSol);
      if (row.netSol > 0) positive++;
      if (row.maxDd > worstDd) worstDd = row.maxDd;
      if (Number.isFinite(row.profitFactor)) pfs.push(row.profitFactor);
    }
    nets.sort((a, b) => a - b);
    const median = nets[Math.floor(nets.length / 2)]!;
    const meanPf = pfs.reduce((s, x) => s + x, 0) / Math.max(1, pfs.length);
    console.log(
      `MC S1 x${mcSeeds}: positive ${positive}/${mcSeeds}  median net ${median >= 0 ? '+' : ''}${median.toFixed(4)} SOL  min ${nets[0]!.toFixed(4)}  max ${nets[nets.length - 1]!.toFixed(4)}  mean PF ${meanPf.toFixed(2)}  worst DD ${(worstDd * 100).toFixed(2)}%`,
    );
    rows.push({
      scenario: 'MC-S1-MEDIAN',
      netSol: median,
      fills: 0,
      coins: 0,
      trips: 0,
      wins: positive,
      winRate: positive / mcSeeds,
      avgWin: 0,
      avgLoss: 0,
      profitFactor: meanPf,
      maxDd: worstDd,
      feesSol: 0,
      rejected: 0,
      failed: 0,
      rejectReasons: {},
      equityCurve: [],
      tripsPnl: [],
    });
  }
  return rows;
}

/** Load the kit's dev dataset (universe sample residue 15), grouped into slot batches. */
export function loadDevDataset(kit: string): { slot: number; events: any[] }[] {
  const manifest = JSON.parse(readFileSync(`${kit}/dataset/manifest.json`, 'utf8'));
  const dir = `${kit}/dataset`;
  const listed: unknown = manifest?.files;
  const paths: string[] = Array.isArray(listed) && listed.length > 0
    ? listed.map((f: any) => String(f?.path))
    : readdirSync(`${dir}/events`).map((n) => `events/${n}`).filter((p) => /^events\/part-\d{5}\.ndjson\.gz$/.test(p)).sort();
  const { modulus, residue } = manifest.universe.sample;
  const excluded = new Set<string>(manifest.excluded_mints ?? []);
  const members = new Set<string>();
  const events: any[] = [];
  for (const p of paths) {
    const text = gunzipSync(readFileSync(`${dir}/${p}`)).toString('utf8');
    for (const line of text.split('\n')) {
      if (line.length === 0) continue;
      const e = JSON.parse(line);
      if (e.event === 'CreateEvent' && !members.has(e.mint)) {
        const h = BigInt('0x' + createHash('sha256').update(e.mint, 'utf8').digest('hex'));
        if (e.quote_mint === '11111111111111111111111111111111' && !e.is_mayhem_mode && !e.is_cashback_enabled && !excluded.has(e.mint) && h % BigInt(modulus) === BigInt(residue)) {
          members.add(e.mint);
        }
      }
      if (members.has(e.mint)) events.push(e);
    }
  }
  const batches: { slot: number; events: any[] }[] = [];
  for (const e of events) {
    const tail = batches[batches.length - 1];
    if (tail !== undefined && tail.slot === e.slot) tail.events.push(e);
    else batches.push({ slot: e.slot, events: [e] });
  }
  return batches;
}

function main(): void {
  const args = process.argv.slice(2);
  const kit = args[0];
  const synthOnly = args.includes('--synth-only');
  const devOnly = args.includes('--dev-only');
  const mcIdx = args.indexOf('--seeds');
  const mcSeeds = mcIdx >= 0 ? Number(args[mcIdx + 1] ?? 0) : 0;
  const jsonIdx = args.indexOf('--json');
  const jsonOut = jsonIdx >= 0 ? args[jsonIdx + 1] : undefined;
  const overrides = args.find((a) => a.startsWith('{'));
  const params: Params = { ...DEFAULT_PARAMS, ...(overrides ? (JSON.parse(overrides) as Partial<Params>) : {}) };
  const rows: Row[] = [];
  if (!devOnly) rows.push(...runSynth(params, mcSeeds));
  if (!synthOnly && kit !== undefined) {
    console.log('loading dev dataset…');
    const batches = loadDevDataset(kit);
    console.log(`dev batches: ${batches.length}, events: ${batches.reduce((s, b) => s + b.events.length, 0)}`);
    const r = simulate(batches, makeHello('dev'), createStrategy(params));
    const row = summarize('DEV-DATASET', r);
    printRow(row);
    rows.push(row);
  }
  if (jsonOut !== undefined) {
    writeFileSync(jsonOut, JSON.stringify(rows, null, 2));
    console.log(`wrote ${jsonOut}`);
  }
  void sol;
}

main();
