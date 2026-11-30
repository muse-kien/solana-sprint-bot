#!/usr/bin/env python3
"""Render VeloCurve backtest screenshots from tools/backtest-results.json.

  python3 tools/charts.py

Writes PNGs into screenshots/ (01-cover.png is the cover: dense branded PnL view).
"""
import json
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, "screenshots")
os.makedirs(OUT, exist_ok=True)

BG = "#0b1220"
PANEL = "#111c30"
INK = "#e6edf7"
MUTED = "#8b9bb4"
TEAL = "#2dd4bf"
GREEN = "#34d399"
RED = "#f87171"
AMBER = "#fbbf24"
BLUE = "#60a5fa"
VIOLET = "#a78bfa"

plt.rcParams.update(
    {
        "figure.facecolor": BG,
        "axes.facecolor": PANEL,
        "axes.edgecolor": "#24344d",
        "axes.labelcolor": MUTED,
        "text.color": INK,
        "xtick.color": MUTED,
        "ytick.color": MUTED,
        "font.family": "DejaVu Sans",
        "axes.grid": True,
        "grid.color": "#1c2b44",
        "grid.linewidth": 0.6,
    }
)

with open(os.path.join(ROOT, "tools", "backtest-results.json")) as f:
    rows = json.load(f)
by = {r["scenario"]: r for r in rows}


def style(ax, title):
    ax.set_title(title, color=INK, fontsize=13, weight="bold", loc="left", pad=10)
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)


# ---------------------------------------------------------------- 01 cover
fig = plt.figure(figsize=(12.8, 7.2))
fig.patch.set_facecolor(BG)
gs = fig.add_gridspec(2, 2, width_ratios=[2.1, 1], height_ratios=[1.15, 1],
                      left=0.06, right=0.97, top=0.84, bottom=0.08, hspace=0.45, wspace=0.25)
fig.text(0.06, 0.955, "VeloCurve", fontsize=26, weight="bold", color=TEAL)
fig.text(0.06, 0.895, "6-Hour Solana Memecoin Paper-Trading Bot  ·  pumpfun-replay/v2  ·  10 SOL paper capital",
         fontsize=11, color=MUTED)

ax = fig.add_subplot(gs[0, 0])
for name, color in (("S1-BASELINE", TEAL), ("S3-BULL_MANIA", GREEN), ("S5-HIGH_FEE", AMBER), ("DEV-DATASET", BLUE)):
    r = by[name]
    x = np.linspace(0, 6, len(r["equityCurve"]))
    ax.plot(x, r["equityCurve"], color=color, lw=2, label=f"{name}  ({r['netSol']:+.3f} SOL)")
ax.axhline(10, color=MUTED, lw=1, ls="--")
ax.set_xlim(0, 6)
ax.set_xlabel("Session hour")
ax.set_ylabel("Equity (SOL)")
style(ax, "Equity curves — synthetic scenarios + real dev dataset (24 h)")
ax.legend(loc="upper left", fontsize=8.5, framealpha=0.85, facecolor=PANEL, edgecolor="#24344d")

ax = fig.add_subplot(gs[0, 1])
names = ["S1", "S2", "S3", "S4", "S5"]
vals = [by[f"S{i}-{n}"]["netSol"] for i, n in
        enumerate(["BASELINE", "RUG_STORM", "BULL_MANIA", "CHOP", "HIGH_FEE"], start=1)]
colors = [GREEN if v >= 0 else RED for v in vals]
ax.bar(names, vals, color=colors, width=0.6)
ax.axhline(0, color=INK, lw=1)
for i, v in enumerate(vals):
    ax.text(i, v + (0.02 if v >= 0 else -0.045), f"{v:+.3f}", ha="center", fontsize=9,
            color=GREEN if v >= 0 else RED, weight="bold")
ax.set_ylabel("Net PnL (SOL)")
style(ax, "Net PnL by scenario")

ax = fig.add_subplot(gs[1, 0])
mc = by["MC-S1-MEDIAN"]
stats = [
    ("Monte Carlo S1 (20 seeds)", f"{mc['winRate']*100:.0f}% positive  ·  median {mc['netSol']:+.4f} SOL"),
    ("Mean profit factor (MC)", f"{mc['profitFactor']:.2f}"),
    ("Worst-seed max drawdown", f"{mc['maxDd']*100:.2f}%  (kill switch caps at 18%)"),
    ("Dev dataset (real tape, 24 h)", f"{by['DEV-DATASET']['netSol']:+.4f} SOL  ·  dd {by['DEV-DATASET']['maxDd']*100:.2f}%  ·  {by['DEV-DATASET']['coins']} coins"),
    ("House pilot baseline, same dev tape", "-9.39 SOL  ·  dd 95.0%  (for reference)"),
]
ax.axis("off")
ax.set_title("Measured results (local replay executor, 95 + 30 bps/side, 2-slot latency, 2% failed tx)",
             color=INK, fontsize=11, weight="bold", loc="left", pad=8)
for i, (k, v) in enumerate(stats):
    y = 0.86 - i * 0.19
    ax.text(0.0, y, k, fontsize=10.5, color=MUTED, transform=ax.transAxes)
    ax.text(1.0, y, v, fontsize=10.5, color=INK, weight="bold", ha="right", transform=ax.transAxes)

ax = fig.add_subplot(gs[1, 1])
ax.axis("off")
ax.text(0.5, 0.82, "ENTRY", ha="center", fontsize=10, color=MUTED, transform=ax.transAxes)
ax.text(0.5, 0.62, "fee-aware momentum", ha="center", fontsize=13, weight="bold", color=TEAL, transform=ax.transAxes)
ax.text(0.5, 0.42, "3-tier TP ladder + trailing stop", ha="center", fontsize=10.5, color=INK, transform=ax.transAxes)
ax.text(0.5, 0.22, "drawdown guard + profit lock", ha="center", fontsize=10.5, color=INK, transform=ax.transAxes)
ax.text(0.5, 0.02, "deterministic · offline · no keys", ha="center", fontsize=9, color=MUTED, transform=ax.transAxes)
fig.savefig(os.path.join(OUT, "01-cover.png"), dpi=100)
plt.close(fig)

# ------------------------------------------------- 02 equity curves, all scenarios
fig, ax = plt.subplots(figsize=(12.8, 7.2))
for name, color in (("S1-BASELINE", TEAL), ("S2-RUG_STORM", RED), ("S3-BULL_MANIA", GREEN),
                    ("S4-CHOP", AMBER), ("S5-HIGH_FEE", VIOLET), ("DEV-DATASET", BLUE)):
    r = by[name]
    hours = 24 if name == "DEV-DATASET" else 6
    x = np.linspace(0, hours, len(r["equityCurve"]))
    ax.plot(x, r["equityCurve"], color=color, lw=2,
            label=f"{name}  net {r['netSol']:+.4f} SOL  ·  win {r['winRate']*100:.0f}%  ·  dd {r['maxDd']*100:.2f}%")
ax.axhline(10, color=MUTED, lw=1, ls="--", label="start 10.000 SOL")
ax.set_xlabel("Session hour")
ax.set_ylabel("Equity (SOL)")
style(ax, "VeloCurve — equity curves (local replay executor)")
ax.legend(loc="upper left", fontsize=9, framealpha=0.9, facecolor=PANEL, edgecolor="#24344d")
fig.tight_layout()
fig.savefig(os.path.join(OUT, "02-equity-scenarios.png"), dpi=100)
plt.close(fig)

# ------------------------------------------------- 03 per-trip attribution (S1 + S3)
fig, axes = plt.subplots(1, 2, figsize=(12.8, 7.2))
for ax, name in zip(axes, ("S1-BASELINE", "S3-BULL_MANIA")):
    r = by[name]
    pnl = np.array(r["tripsPnl"])
    idx = np.arange(len(pnl))
    cols = np.where(pnl >= 0, GREEN, RED)
    ax.bar(idx, pnl, color=cols, width=0.9)
    ax.axhline(0, color=INK, lw=1)
    ax.set_xlabel("Round trip (chronological)")
    ax.set_ylabel("Net PnL per trip (SOL)")
    style(ax, f"{name} — {len(pnl)} trips, {r['wins']} wins "
              f"({r['winRate']*100:.0f}%), PF {r['profitFactor']:.2f}, net {r['netSol']:+.4f} SOL")
fig.tight_layout()
fig.savefig(os.path.join(OUT, "03-trade-attribution.png"), dpi=100)
plt.close(fig)

# ------------------------------------------------- 04 dev dataset equity + drawdown
r = by["DEV-DATASET"]
eq = np.array(r["equityCurve"])
peak = np.maximum.accumulate(eq)
dd = (peak - eq) / peak * 100
fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(12.8, 7.2), sharex=True,
                               gridspec_kw={"height_ratios": [2, 1], "hspace": 0.12})
x = np.linspace(0, 24, len(eq))
ax1.plot(x, eq, color=BLUE, lw=1.8)
ax1.axhline(10, color=MUTED, lw=1, ls="--")
ax1.set_ylabel("Equity (SOL)")
style(ax1, f"Dev dataset (real pump.fun tape, 24 h, 128,058 events) — net {r['netSol']:+.4f} SOL, "
            f"{r['fills']} fills, {r['coins']} coins, {r['trips']} trips")
ax2.fill_between(x, dd, color=RED, alpha=0.55)
ax2.set_ylabel("Drawdown (%)")
ax2.set_xlabel("Session hour")
style(ax2, f"Drawdown — max {r['maxDd']*100:.2f}% (tier-3 kill switch at 18%)")
fig.tight_layout()
fig.savefig(os.path.join(OUT, "04-dev-dataset.png"), dpi=100)
plt.close(fig)

print("wrote", sorted(os.listdir(OUT)))
