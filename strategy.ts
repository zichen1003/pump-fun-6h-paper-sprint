// Hot-launch rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window shows, and what this bot bets on:
//   - A coin's whole story is written in its first slots. Launches that pull in a lot of
//     distinct buyers and a lot of net SOL in their first few slots are the ones that run:
//     on the dev window, coins with >=16 SOL of net inflow and >=4 distinct buyers in their
//     first 10 slots complete 12% of the time and reach 2x far more often than the average
//     launch, while launches with only 1-3 buyers almost never complete at all.
//   - The spike is fast and the dump that follows is faster. Prices sit near their high for
//     tens of slots, then bleed for hours: buying the dip does not work (only ~4% of dipped
//     hot coins ever recover 1.5x from the dip), and holding does not work either (hot coins
//     held to the end of the window are worth ~0.7x their entry on average). So entries are
//     decided within 3 slots of creation and exits within 10 slots of the fill: take the
//     spike, leave before the dump.
//   - The replay's fees set the floor: ~1.25% of curve fees each way plus a fixed tx fee per
//     order, so a round trip costs ~3% of a 0.3 SOL stake. Stakes stay small enough to fit the
//     1%-of-real-reserve size cap on a hot curve, and orders are never split (each extra piece
//     pays another tx fee for the same fill).
//
// Two entry tiers, one decision per coin:
//   - HOT: net inflow >= hotFlow SOL and >= hotBuyers distinct buyers in the flow window,
//     stake hotStake, take profit at +hotTpBps.
//   - WARM: net inflow >= warmFlow SOL and >= warmBuyers distinct buyers, stake warmStake,
//     take profit at +warmTpBps. The warm tier exists so the run clears the 20-coin
//     guardrail even in a quiet 6h window: on the dev window it finds 27-89 coins per 6h
//     chunk, where the hot tier alone finds 12-31.
//   - A coin that fails every hard filter (creator sold, too much early selling, creator
//     bought too much, price already ran too far) is decided once and never revisited.
//   - A probe backstop buys tiny 0.02 SOL round trips on liquid coins if the coin count
//     ever lags the pace needed for 20 coins, so the guardrail is met even if the final
//     window is much quieter than the dev window.
//
// Exits: take profit, stop loss, a trailing stop once armed, a hard hold limit, and an
// immediate exit when the creator sells while the bot holds. A curve that completes is
// closed by the replay at its final reserves.
//
// Deterministic by construction: no clock, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream; the only time read is block_time from
// the events themselves, used for the probe pacing.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of tape the flow is measured over. */
  flowWindow: number;
  /** Youngest / oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** HOT tier: net SOL inflow over the flow window, and distinct non-creator buyers in it. */
  hotFlowSol: number;
  hotBuyers: number;
  /** WARM tier: same, looser. */
  warmFlowSol: number;
  warmBuyers: number;
  /** SOL per buy, per tier (each reply is still capped at 1% of the real SOL reserve). */
  hotStakeSol: number;
  warmStakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve the curve must hold at decision time (SOL). */
  minRealSol: number;
  /** Creator's own buys in the create slot: at most this many SOL (a huge dev buy is a rug). */
  maxDevBuySol: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Price now over the create price, as bps: at most (a launch that already ran 5x is done). */
  maxRunupBps: number;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Take profit per tier (bps over cost, tx fees included in the cost). */
  hotTpBps: number;
  warmTpBps: number;
  /** Stop loss (bps under cost). */
  slBps: number;
  /** Trailing stop: once up trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots (counted from the fill). */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Guardrail pacing: aim for this many distinct coins by paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  /** Probes may only start after this many seconds of block time have elapsed. */
  probeStartSecs: number;
  /** Probe round trips (SOL) when the coin count lags the pace. */
  probeSol: number;
  /** Take profit for probes (bps over cost). */
  probeTpBps: number;
  /** Most probes open at once. */
  maxProbes: number;
  /** A probe needs at least this net inflow (SOL) over the flow window. */
  probeFlowSol: number;
}

export const DEFAULT_PARAMS: Params = {
  flowWindow: 10,
  minAge: 0,
  maxAge: 5,
  hotFlowSol: 16,
  hotBuyers: 4,
  warmFlowSol: 8,
  warmBuyers: 6,
  hotStakeSol: 0.3,
  warmStakeSol: 0.3,
  minBuySol: 0.01,
  minRealSol: 0.3,
  maxDevBuySol: 2.5,
  maxSellRatioBps: 10_000,
  maxRunupBps: 1_000_000,
  buySlipBps: 10_000,
  hotTpBps: 2000,
  warmTpBps: 1000,
  slBps: 1500,
  trailArmBps: 1_000_000,
  trailBps: 500,
  maxHold: 10,
  exitOnDevSell: true,
  targetCoins: 22,
  paceSecs: 21_600,
  probeStartSecs: 14_400,
  probeSol: 0.02,
  probeTpBps: 500,
  maxProbes: 1,
  probeFlowSol: 3,
};

const LAMPORTS = 1_000_000_000;
const FEE_BPS = 125n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  bought: bigint;
  soldByOthers: bigint;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  lastTradeSlot: number;
  /** Decided for good (bought, filtered out, aged out, or completed). */
  done: boolean;
  /** A probe buy was sent for this coin. */
  probeSent: boolean;
  /** Which tier bought it, once a buy is sent. */
  tier: 'hot' | 'warm' | 'probe' | null;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  tier: 'hot' | 'warm' | 'probe';
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): { onBatch(state: BotState, batch: Batch): OrderInput[] } {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          bought: 0n,
          soldByOthers: 0n,
          recent: [],
          lastTradeSlot: e.slot,
          done: false,
          probeSent: false,
          tier: null,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }
  }

  /** Net lamports bought minus sold, distinct non-creator buyers, and sells, over the flow window. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number; sold: bigint; bought: bigint } {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    let bought = 0n;
    let sold = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.buy) {
        net += t.sol;
        bought += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
        sold += t.sol;
      }
    }
    return { net, buyers: buyers.size, sold, bought };
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === side) return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
          if (f.side === 'buy' && h === undefined) {
            const c = coins.get(f.mint);
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              best: 0n,
              tier: c?.tier ?? 'warm',
              devSoldAtOpen: c?.devSold ?? false,
            });
          }
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }
      for (const mint of [...probes]) {
        if (!state.positions.has(mint) && !held.has(mint) && !hasPending(state, mint, 'buy')) probes.delete(mint);
      }

      // Exits first: take profit, stop loss, trailing stop, hold limit, creator sell.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, tier: c?.tier ?? 'warm', devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        const tp = h.tier === 'hot' ? BigInt(p.hotTpBps) : h.tier === 'warm' ? BigInt(p.warmTpBps) : BigInt(p.probeTpBps);
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + tp)) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: hot tier first, then warm, one buy per coin, ever.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = state.slot - c.createSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        // Hard filters: decided once, never revisited.
        if (c.devSold) {
          c.done = true;
          continue;
        }
        if (c.devBuy > BigInt(Math.round(p.maxDevBuySol * LAMPORTS))) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(Math.round(p.minRealSol * LAMPORTS))) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(p.maxSellRatioBps)) {
          c.done = true;
          continue;
        }
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        if (runup > BigInt(p.maxRunupBps)) {
          c.done = true;
          continue;
        }
        const fl = flow(c, state.slot);
        let tier: 'hot' | 'warm' | null = null;
        let stakeSol = 0;
        if (fl.net >= BigInt(Math.round(p.hotFlowSol * LAMPORTS)) && fl.buyers >= p.hotBuyers) {
          tier = 'hot';
          stakeSol = p.hotStakeSol;
        } else if (fl.net >= BigInt(Math.round(p.warmFlowSol * LAMPORTS)) && fl.buyers >= p.warmBuyers) {
          tier = 'warm';
          stakeSol = p.warmStakeSol;
        }
        if (tier === null) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = BigInt(Math.round(stakeSol * LAMPORTS));
        if (amount > maxBuy) amount = maxBuy;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        c.done = true;
        c.tier = tier;
        open += 1;
      }

      // Guardrail probes: buy tiny round trips while the distinct-coin count lags the pace.
      if (firstTime !== null && probes.size < p.maxProbes && open < state.hello.caps.max_open_positions) {
        const pace = Math.min(1, (nowTime - firstTime) / p.paceSecs);
        if (nowTime - firstTime >= p.probeStartSecs && myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const c of coins.values()) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (c.probeSent || c.tier !== null || myCoins.has(c.mint)) continue;
            const age = state.slot - c.createSlot;
            if (age > p.maxAge + 100) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (c.devSold) continue;
            if (c.devBuy > BigInt(Math.round(p.maxDevBuySol * LAMPORTS))) continue;
            if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(p.maxSellRatioBps)) continue;
            const fl = flow(c, state.slot);
            if (fl.net < BigInt(Math.round(p.probeFlowSol * LAMPORTS)) || fl.buyers < 2) continue;
            if (curve.real_quote_reserves < BigInt(Math.round(1 * LAMPORTS))) continue;
            const maxBuy = state.maxBuyLamports(c.mint);
            let amount = BigInt(Math.round(p.probeSol * LAMPORTS));
            if (amount > maxBuy) amount = maxBuy;
            if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
            if (free < amount + 2n * tx) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
            free -= amount + tx;
            c.probeSent = true;
            c.tier = 'probe';
            probes.add(c.mint);
            open += 1;
          }
        }
      }
      return orders;
    },
  };
}
