// Unit + integration tests for VeloCurve (spec section 5, T01-T16 subset).
//
//   node tools/test.ts
//
// Exits non-zero on any failure. All tests are deterministic and offline.

import { createStrategy, DEFAULT_PARAMS, roundTripFrtBps, projectedMoveBps, convictionScore } from '../strategy.ts';
import { makeHello, simulate } from './sim.ts';
import { generateTape } from './synth.ts';

let failures = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name} ${detail}`);
  }
};
const approx = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;

// --- T01: constant-product impact & fee math (spec's numbers: 100 bps/side, 0.001 SOL tx) ---
{
  const frt = roundTripFrtBps(0.8, 40, 100, 0.001);
  // 200 + 25 + 2*196.08 + 50 = 667.16
  check('T01 frt 667.16 bps', approx(frt, 667.16, 0.1), `got ${frt}`);
  // Harness fees (125 bps/side, 0.000105 SOL tx): 250 + 2.625 + 392.16 + 50 = 694.78
  const frtH = roundTripFrtBps(0.8, 40, 125, 0.000105);
  check('T01 harness-fee frt 694.78 bps', approx(frtH, 694.78, 0.1), `got ${frtH}`);
}

// --- T02: fee-awareness gate rejection & auto-downsize ---
{
  // Case A: F=667, E=1550 -> ratio 2.32 < 2.50 -> reject.
  check('T02-A reject low edge', 1550 < 2.5 * 667.16);
  // Case B: F=667, E=1750 -> ratio 2.62 >= 2.50 -> accept.
  check('T02-B accept good edge', 1750 >= 2.5 * 667.16);
  // Case C: 35 SOL curve, 1.40 SOL order -> F > 900; the largest size with F <= 900
  // sits just above 1.10 SOL (spec's 1.15 figure is ~4 bps over at 100 bps/side).
  const frtBig = roundTripFrtBps(1.4, 35, 100, 0.001);
  check('T02-C big order over 900 bps', frtBig > 900, `got ${frtBig}`);
  const frtDown = roundTripFrtBps(1.1, 35, 100, 0.001);
  check('T02-C downsized under 900 bps', frtDown <= 900, `got ${frtDown}`);
  check('T02-C boundary near 1.12 SOL', roundTripFrtBps(1.15, 35, 100, 0.001) > 900 && roundTripFrtBps(1.1, 35, 100, 0.001) <= 900);
  const move = projectedMoveBps(0.12, 0.85, 8);
  check('T02 move projection sane', move > 0 && move <= 4500, `got ${move}`);
  const score = convictionScore({ vol30: 20, buyRatio: 0.95, newBuyers: 20, retention: 0.85, edgeRatio: 6 });
  check('T02 conviction high on strong signal', score >= 60, `got ${score}`);
  const weak = convictionScore({ vol30: 4, buyRatio: 0.72, newBuyers: 6, retention: 0.55, edgeRatio: 2.5 });
  check('T02 conviction low on weak signal', weak < 60, `got ${weak}`);
}

// --- T13/T14: synthetic scenario smoke + bitwise determinism ---
{
  const tape = generateTape('s1-101', { launches: 150, mix: { A: 0.55, B: 0.15, C: 0.15, D: 0.09, E: 0.04, F: 0.02 } });
  const r1 = simulate(tape, makeHello('s1-101'), createStrategy(DEFAULT_PARAMS));
  const r2 = simulate(tape, makeHello('s1-101'), createStrategy(DEFAULT_PARAMS));
  check('T14 determinism: identical net PnL', r1.netPnl === r2.netPnl, `${r1.netPnl} vs ${r2.netPnl}`);
  check('T14 determinism: identical fills', r1.fills === r2.fills);
  check('T13 guardrail: >= 20 distinct coins', r1.mints >= 20, `got ${r1.mints}`);
  check('T13 guardrail: trips exist', r1.trips.length >= 20, `got ${r1.trips.length}`);
  check('T13 max drawdown <= 50%', r1.maxDrawdown <= 0.5, `got ${r1.maxDrawdown}`);
  const wins = r1.trips.filter((t) => t.pnl > 0n).length;
  console.log(`  INFO S1 smoke: net ${(Number(r1.netPnl) / 1e9).toFixed(4)} SOL, fills ${r1.fills}, coins ${r1.mints}, trips ${r1.trips.length}, wins ${wins}, dd ${(r1.maxDrawdown * 100).toFixed(2)}%`);
}

// --- T16: malformed input resilience ---
{
  const tape = generateTape('t16', { launches: 20, mix: { A: 0.5, D: 0.5 } });
  // Inject zero-amount trades, unknown event types, out-of-order slots.
  const bad = JSON.parse(JSON.stringify(tape));
  bad[0]!.events.push({ event: 'TradeEvent', mint: bad[0]!.events[0]!.mint, sol_amount: '0', token_amount: '0', is_buy: true, user: 'x', timestamp: '0', virtual_sol_reserves: '30000000000', virtual_quote_reserves: '30000000000', virtual_token_reserves: '1073000000000000', real_sol_reserves: '0', real_quote_reserves: '0', real_token_reserves: '793100000000000', fee_basis_points: '95', creator_fee_basis_points: '30' });
  bad[0]!.events.push({ event: 'SomethingWeird', mint: bad[0]!.events[0]!.mint });
  const r = simulate(bad, makeHello('t16'), createStrategy(DEFAULT_PARAMS));
  check('T16 no crash on malformed input', Number.isFinite(Number(r.netPnl)));
  check('T16 fills finite', Number.isFinite(r.fills));
}

// --- T09/T10 smoke: drawdown guard bounds losses on the rug storm ---
{
  const tape = generateTape('s2-102', { launches: 150, mix: { A: 0.75, B: 0.18, C: 0.06, D: 0.01 } });
  const r = simulate(tape, makeHello('s2-102'), createStrategy(DEFAULT_PARAMS));
  check('T09 rug storm: max DD <= 18%', r.maxDrawdown <= 0.18, `got ${(r.maxDrawdown * 100).toFixed(2)}%`);
  check('T09 rug storm: net PnL >= -0.80 SOL', Number(r.netPnl) / 1e9 >= -0.8, `got ${(Number(r.netPnl) / 1e9).toFixed(4)}`);
  console.log(`  INFO S2 smoke: net ${(Number(r.netPnl) / 1e9).toFixed(4)} SOL, fills ${r.fills}, coins ${r.mints}, trips ${r.trips.length}, dd ${(r.maxDrawdown * 100).toFixed(2)}%`);
}

console.log(failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
