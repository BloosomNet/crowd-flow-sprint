// Crowd-flow bot for the six-hour pump.fun paper sprint.
//
// Ten places share a small pool, so the bot trades for a positive
// finish rather than a lottery ticket: it only buys coins where a
// crowd is already arriving (many trades, several distinct recent
// buyers, net SOL still flowing in), the curve holds enough real
// reserve to exit through, and the price has lifted without going
// vertical. Stakes stay small (0.08 SOL), winners bank at +25%,
// losers cut at -10%, a trailing stop protects a run, and a hard
// clock recycles every slot so the guardrail of round trips on 20+
// coins is met by steady qualifying setups, never by chasing the
// same coin twice.
//
// Deterministic: batch data only, insertion-order iteration, no
// clock reads, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  stakeSol: number;
  minBuySol: number;
  minTrades: number;
  minRealSol: number;
  maxRealSol: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRise: number;
  maxRise: number;
  flowWindowSlots: number;
  minFlowSol: number;
  minRecentBuyers: number;
  maxBuyerShare: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  maxHoldSlots: number;
  buySlipBps: number;
  maxOpen: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.08,
  minBuySol: 0.015,
  minTrades: 120,
  minRealSol: 8,
  maxRealSol: 80,
  minAgeSlots: 150,
  maxAgeSlots: 700,
  minRise: 1.05,
  maxRise: 1.5,
  flowWindowSlots: 150,
  minFlowSol: 1.5,
  minRecentBuyers: 8,
  maxBuyerShare: 0.35,
  takeProfit: 1.25,
  stopLoss: 0.9,
  trailArm: 1.1,
  trailGiveback: 0.88,
  maxHoldSlots: 200,
  buySlipBps: 2000,
  maxOpen: 5,
};

const LAMPORTS = 1_000_000_000;

interface TapeEntry {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Held {
  entryPrice: number;
  openedSlot: number;
  peakPrice: number;
  selling: boolean;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number | null {
  if (virtualToken <= 0n) return null;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const firstPrice = new Map<Pubkey, number>();
  const tapes = new Map<Pubkey, TapeEntry[]>();
  const held = new Map<Pubkey, Held>();
  const decided = new Set<Pubkey>();

  function recentFlow(mint: Pubkey, now: number): { net: number; buyers: number; topShare: number } {
    const tape = tapes.get(mint) ?? [];
    let net = 0;
    let buySol = 0;
    const byUser = new Map<string, number>();
    for (const t of tape) {
      if (t.slot <= now - p.flowWindowSlots) continue;
      net += t.buy ? t.sol : -t.sol;
      if (t.buy) {
        buySol += t.sol;
        byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      }
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return { net, buyers: byUser.size, topShare: buySol > 0 ? top / buySol : 1 };
  }

  function exitWanted(h: Held, price: number, now: number): boolean {
    const ratio = price / h.entryPrice;
    const peakRatio = h.peakPrice / h.entryPrice;
    if (ratio >= p.takeProfit) return true;
    if (ratio <= p.stopLoss) return true;
    if (peakRatio >= p.trailArm && ratio <= peakRatio * p.trailGiveback) return true;
    return now - h.openedSlot >= p.maxHoldSlots;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const caps = state.hello.caps;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const orders: OrderInput[] = [];

      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const tape = tapes.get(e.mint) ?? [];
        tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
        });
        while (tape.length > 0 && tape[0]!.slot <= now - p.flowWindowSlots - 10) tape.shift();
        tapes.set(e.mint, tape);
        const curve = state.curves.get(e.mint);
        if (curve && !firstPrice.has(e.mint)) {
          const px = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (px !== null) firstPrice.set(e.mint, px);
        }
      }

      // Exits before entries: a slot freed now can be reused now.
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const px = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (px === null) continue;
        let h = held.get(mint);
        if (!h) {
          h = { entryPrice: px, openedSlot: now, peakPrice: px, selling: false };
          held.set(mint, h);
        }
        if (px > h.peakPrice) h.peakPrice = px;
        if (h.selling || !exitWanted(h, px, now)) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        h.selling = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        free -= tx;
      }

      let slots = Math.min(p.maxOpen, caps.max_open_positions) - state.committedPositionCount();
      for (const e of batch.events) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const mint = e.mint;
        if (decided.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        const age = now - curve.created_slot;
        if (age > p.maxAgeSlots) {
          decided.add(mint);
          continue;
        }
        if (age < p.minAgeSlots) continue;
        if (curve.trades < p.minTrades) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        const px = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const base = firstPrice.get(mint);
        if (px === null || base === undefined || base <= 0) continue;
        const rise = px / base;
        if (rise < p.minRise || rise > p.maxRise) continue;
        const flow = recentFlow(mint, now);
        if (flow.net < p.minFlowSol) continue;
        if (flow.buyers < p.minRecentBuyers) continue;
        if (flow.topShare > p.maxBuyerShare) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.round(p.stakeSol * LAMPORTS));
        const amount = cap < stake ? cap : stake;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
        if (free < amount + tx) continue;
        decided.add(mint);
        held.set(mint, { entryPrice: px, openedSlot: now, peakPrice: px, selling: false });
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        slots -= 1;
      }
      return orders;
    },
  };
}
