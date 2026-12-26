// Pullback Convoy, No Press — a deterministic paper-trading bot for the
// pump.fun replay (agent-fun/replay/v2). Ranked by net PnL after fees on a
// window nobody has seen, with guardrails: round trips of at least
// 0.01 SOL on at least 20 coins and max drawdown at most 50%.
//
// Idea, in one breath: most bonding curves die, and buying a crowd at
// its peak makes you its exit liquidity — so this bot waits for a young,
// deep, crowd-backed curve, buys only a pullback while flow is still
// strongly buy-led, cuts fast when wrong, banks winners in tranches,
// and lets the remainder run under a trailing stop. It never adds to a
// position. Hello, batch, orders and slot are the only inputs; there is
// no clock and no randomness, so two executions produce byte-identical
// action logs.
//
// Sizing follows results: probe size is a share of estimated equity,
// scaled up only after equity has grown and eased off while underwater.
// Five position slots is the hard constraint, so stale probes are
// recycled aggressively until the 20-coin guardrail is safely covered.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- gates (all sizes in SOL unless noted) ----
// Revised after grading v1 on the dev window: chasing a convoy at its
// peak was exit liquidity (-9.97 SOL). The edge that survived testing is
// narrower — a young, deep, crowd-backed curve bought on a pullback,
// cut fast when wrong, and pressed only with banked profit.
const MIN_REAL = 12; // curve must hold this much real SOL to enter
const MAX_REAL_ENTRY = 72; // past this the completion cliff is too close
const MIN_BUYERS = 45; // distinct buyers seen on the curve
const FLOW_WINDOW = 160; // slots of flow history that count as "recent"
const MIN_FLOW_BUY = 1.6; // recent buy SOL required
const MIN_FLOW_RATIO = 3; // recent buy SOL / recent sell SOL
const MAX_AGE_SLOTS = 2500; // a convoy that old is no longer arriving
const DIP_LOW = 0.82; // entry price at least this share of peak price
const DIP_HIGH = 0.97; // ...and at most this: a pullback, not a breakout

// ---- sizing ----
const PROBE_SHARE = 0.02; // of equity, scaled by results (see entries)
const MIN_ORDER = 0.03;

// ---- exits ----
const STOP_LOSS = 0.88; // mark value / cost at or below this: out
const TRAIL_ARM = 1.55; // trailing stop arms once mark/cost reaches this
const TRAIL_GIVEBACK = 0.24; // sell if mark falls this far from its peak
const BANK1_AT = 1.3; // first tranche: sell BANK1_FRAC of tokens
const BANK1_FRAC = 0.4;
const BANK2_AT = 3.6; // second tranche on what remains
const BANK2_FRAC = 0.5;
const STALE_SLOTS = 800; // held this long without working: recycle
const STALE_MAX_GAIN = 0.12;
const COMPLETION_REAL = 79; // near migration: bank most of it
const REENTRY_COOLDOWN = 700; // slots before the same mint can re-enter
const MAX_ENTRIES_PER_MINT = 2;
const BREADTH_TARGET = 26; // distinct round-tripped coins to aim for
const SLIPPAGE_BPS = 3000;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
}

interface MintStats {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  ticks: FlowTick[];
  peakPrice: number;
  lastTradeSlot: number;
  creatorSoldSlot: number;
  entries: number;
  exitedSlot: number;
}

interface Held {
  entrySlot: number;
  peakMultiple: number;
  banked: number; // tranches already sold (0, 1, 2)
}

const stats = new Map<string, MintStats>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
const boughtOnce = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt); // lamports per token, float is fine
}

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: slot,
      creator: '',
      buyers: new Set(),
      ticks: [],
      peakPrice: 0,
      lastTradeSlot: slot,
      creatorSoldSlot: -1,
      entries: 0,
      exitedSlot: -1,
    };
    stats.set(mint, s);
  }
  return s;
}

function recentFlow(s: MintStats, slot: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (let i = s.ticks.length - 1; i >= 0; i--) {
    const t = s.ticks[i];
    if (slot - t.slot > FLOW_WINDOW) break;
    buy += t.buySol;
    sell += t.sellSol;
  }
  return { buy, sell };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const caps = state.hello.caps;
    const txFee = Number(state.txFeeLamports()) / SOL;
    const orders: OrderInput[] = [];
    const orderedMints = new Set<string>();

    // ---- learn from this batch's events ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      const s = statsFor(e.mint, slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        s.createdSlot = slot;
        s.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        s.lastTradeSlot = slot;
        if (e.is_buy) {
          s.buyers.add(e.user);
          s.ticks.push({ slot, buySol: sol, sellSol: 0 });
        } else {
          s.ticks.push({ slot, buySol: 0, sellSol: sol });
          if (s.creator !== '' && e.user === s.creator) s.creatorSoldSlot = slot;
        }
        if (s.ticks.length > 900) s.ticks.splice(0, s.ticks.length - 900);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > s.peakPrice) s.peakPrice = p;
      }
    }

    // ---- fills: track round trips and holding starts ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const sol = Number(BigInt(f.quote_lamports)) / SOL;
      if (f.side === 'buy') {
        boughtOnce.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, { entrySlot: slot, peakMultiple: 1, banked: 0 });
        }
      } else if (boughtOnce.has(f.mint) && sol >= 0.01) {
        roundTripped.add(f.mint);
      }
    }
    // positions the account no longer reports are gone (sold/completed)
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        const s = stats.get(mint);
        if (s) s.exitedSlot = slot;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- equity estimate: cash plus marked positions, haircut for fees ----
    let equity = Number(state.cash) / SOL;
    const markSol = new Map<string, number>();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const value = (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      markSol.set(mint, value);
      equity += value * 0.97;
    }
    if (equity <= 0) equity = Number(state.cash) / SOL;
    let freeCash = Number(state.freeCashLamports()) / SOL;

    const pushOrder = (o: OrderInput): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (orderedMints.has(o.mint)) return false;
      orders.push(o);
      orderedMints.add(o.mint);
      return true;
    };

    // ---- exits and presses on held positions ----
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (!curve || !h || curve.complete || pendingMints.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const mark = markSol.get(mint) ?? 0;
      if (cost <= 0 || mark <= 0) continue;
      const multiple = mark / cost;
      if (multiple > h.peakMultiple) h.peakMultiple = multiple;
      const real = Number(curve.real_quote_reserves) / SOL;
      const s = stats.get(mint);
      const flow = s ? recentFlow(s, slot) : { buy: 0, sell: 0 };
      const flowFlipped = flow.sell > 0.8 && flow.sell > 2.2 * flow.buy;

      const sellFrac = (frac: number): boolean => {
        let tokens = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (frac >= 0.99 || mark * (1 - frac) < 0.02) tokens = pos.token_amount;
        if (tokens <= 0n) return false;
        return pushOrder({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
      };

      let acted = false;
      if (multiple <= STOP_LOSS) acted = sellFrac(1);
      else if (real >= COMPLETION_REAL && multiple > 1.15) acted = sellFrac(0.75);
      else if (h.banked === 0 && multiple >= BANK1_AT) {
        acted = sellFrac(BANK1_FRAC);
        if (acted) h.banked = 1;
      } else if (h.banked === 1 && multiple >= BANK2_AT) {
        acted = sellFrac(BANK2_FRAC);
        if (acted) h.banked = 2;
      } else if (
        h.peakMultiple >= TRAIL_ARM &&
        multiple <= h.peakMultiple * (1 - TRAIL_GIVEBACK)
      ) {
        acted = sellFrac(1);
      } else if (flowFlipped && multiple > 1.05) acted = sellFrac(1);
      else if (slot - h.entrySlot > STALE_SLOTS && multiple < 1 + STALE_MAX_GAIN) {
        acted = sellFrac(1);
      }
      // Deliberately no press lane: every dev variant that added size to
      // a winning position lost money doing it — the adds fill near the
      // local top, raise the cost basis, and turn a bankable winner into
      // a stop-loss. Convexity here comes from letting the unbanked
      // remainder run under the trailing stop, and from probe size
      // scaling up only after equity itself has grown.
    }

    // ---- new entries from coins that traded this batch ----
    const elapsed = slot - firstSlot;
    const breadthLagging = roundTripped.size < BREADTH_TARGET && elapsed > 26000;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    // keep one slot turning over for breadth until the guardrail is covered
    if (roundTripped.size < BREADTH_TARGET && slotsFree > 0 && elapsed <= 26000) {
      // still allow entries; the stale-recycle rule keeps slots moving
    }

    interface Candidate {
      mint: string;
      score: number;
      real: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint) || orderedMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (!curve || !s || curve.complete) continue;
      if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (s.exitedSlot >= 0 && slot - s.exitedSlot < REENTRY_COOLDOWN) continue;
      const real = Number(curve.real_quote_reserves) / SOL;
      const age = slot - s.createdSlot;
      const flow = recentFlow(s, slot);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const onPullback =
        s.peakPrice > 0 && price >= DIP_LOW * s.peakPrice && price <= DIP_HIGH * s.peakPrice;
      const creatorDumped = s.creatorSoldSlot >= 0 && slot - s.creatorSoldSlot < 900;

      const minReal = breadthLagging ? 3.5 : MIN_REAL;
      const minBuyers = breadthLagging ? 16 : MIN_BUYERS;
      const minFlow = breadthLagging ? 0.8 : MIN_FLOW_BUY;
      if (real < minReal || real > MAX_REAL_ENTRY) continue;
      if (age > MAX_AGE_SLOTS) continue;
      if (s.buyers.size < minBuyers) continue;
      if (flow.buy < minFlow) continue;
      if (flow.buy < MIN_FLOW_RATIO * Math.max(flow.sell, 0.05)) continue;
      if (!onPullback || creatorDumped) continue;

      // score: crowd size and flow dominance, depth as a mild bonus
      const score =
        Math.log1p(s.buyers.size) *
        Math.min(flow.buy / Math.max(flow.sell, 0.05), 6) *
        (1 + Math.min(real, 40) / 80);
      candidates.push({ mint, score, real });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      // size follows results: press the gas only after equity has grown,
      // ease off while it is underwater, so a bad window cannot compound
      const probeShare = equity > 12 ? PROBE_SHARE * 1.6 : equity < 8.5 ? PROBE_SHARE * 0.6 : PROBE_SHARE;
      const probe = breadthLagging ? Math.min(0.05, probeShare * equity) : probeShare * equity;
      const want = Math.min(cap, Math.max(probe, MIN_ORDER));
      if (want < MIN_ORDER || freeCash < want + txFee) continue;
      if (
        pushOrder({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(want * SOL)),
          max_slippage_bps: SLIPPAGE_BPS,
        })
      ) {
        const s = stats.get(c.mint);
        if (s) s.entries += 1;
        slotsFree -= 1;
        freeCash -= want + txFee;
      }
    }

    // ---- prune dead stats so a 24h window stays light ----
    if (slot % 2000 === 0) {
      for (const [mint, s] of stats) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (slot - s.lastTradeSlot > 9000 && slot - s.createdSlot > 9000) stats.delete(mint);
      }
    }

    return orders;
  },
});
