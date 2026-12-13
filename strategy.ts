// Crowd-flow strategy for the six-hour pump.fun paper sprint.
//
// The pool pays ten places, so this bot trades for a positive finish,
// not a lottery ticket. It buys only where a crowd is already
// arriving: a long trade tape, at least eight distinct recent
// buyers, net SOL still flowing in over the last 150 slots, enough
// real reserve to exit through, and a price that has lifted off its
// first print without going vertical. One buyer dominating the flow
// disqualifies the coin. Stakes are small (0.08 SOL); winners bank
// at +25%, losers cut at -10%, a trailing stop guards a run that
// peaked above +10%, and a 200-slot clock recycles every position
// so the 20-coin round-trip guardrail is met by steady qualifying
// setups. A coin is never chased twice.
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

const LAMPORTS_PER_SOL = 1_000_000_000;

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
}

interface Position {
  entryPrice: number;
  openedAtSlot: number;
  peakPrice: number;
  exitSent: boolean;
}

interface Flow {
  netSol: number;
  buyerCount: number;
  largestBuyerShare: number;
}

// Spot price of the bonding curve, in SOL per token unit.
function spotPrice(virtualQuote: bigint, virtualToken: bigint): number | null {
  if (virtualToken <= 0n) return null;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const firstSeenPrice = new Map<Pubkey, number>();
  const tapes = new Map<Pubkey, TapePrint[]>();
  const positions = new Map<Pubkey, Position>();
  const alreadyDecided = new Set<Pubkey>();

  // Net flow, distinct buyers and whale share over the flow window.
  function measureFlow(mint: Pubkey, now: number): Flow {
    const tape = tapes.get(mint) ?? [];
    let netSol = 0;
    let boughtSol = 0;
    const perWallet = new Map<string, number>();
    for (const print of tape) {
      if (print.slot <= now - p.flowWindowSlots) continue;
      netSol += print.isBuy ? print.sol : -print.sol;
      if (print.isBuy) {
        boughtSol += print.sol;
        perWallet.set(print.wallet, (perWallet.get(print.wallet) ?? 0) + print.sol);
      }
    }
    let largest = 0;
    for (const amount of perWallet.values()) {
      if (amount > largest) largest = amount;
    }
    return {
      netSol,
      buyerCount: perWallet.size,
      largestBuyerShare: boughtSol > 0 ? largest / boughtSol : 1,
    };
  }

  // Bank the win, cut the loss, trail a peaked run, or obey the clock.
  function shouldExit(pos: Position, price: number, now: number): boolean {
    const ratio = price / pos.entryPrice;
    const peakRatio = pos.peakPrice / pos.entryPrice;
    if (ratio >= p.takeProfit) return true;
    if (ratio <= p.stopLoss) return true;
    if (peakRatio >= p.trailArm && ratio <= peakRatio * p.trailGiveback) return true;
    return now - pos.openedAtSlot >= p.maxHoldSlots;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      const orders: OrderInput[] = [];

      // Record the tape and each coin's first seen price.
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent') continue;
        const tape = tapes.get(event.mint) ?? [];
        tape.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol: Number(event.sol_amount) / LAMPORTS_PER_SOL,
          wallet: event.user,
        });
        while (tape.length > 0 && tape[0]!.slot <= now - p.flowWindowSlots - 10) {
          tape.shift();
        }
        tapes.set(event.mint, tape);
        const curve = state.curves.get(event.mint);
        if (curve && !firstSeenPrice.has(event.mint)) {
          const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price !== null) firstSeenPrice.set(event.mint, price);
        }
      }

      // Exits first: a slot freed in this batch can be reused in it.
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price === null) continue;
        let pos = positions.get(mint);
        if (!pos) {
          pos = { entryPrice: price, openedAtSlot: now, peakPrice: price, exitSent: false };
          positions.set(mint, pos);
        }
        if (price > pos.peakPrice) pos.peakPrice = price;
        if (pos.exitSent || !shouldExit(pos, price, now)) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        pos.exitSent = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        freeCash -= txFee;
      }

      // Entries: only a crowd already arriving earns a stake.
      let freeSlots = Math.min(p.maxOpen, caps.max_open_positions) - state.committedPositionCount();
      for (const event of batch.events) {
        if (freeSlots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const mint = event.mint;
        if (alreadyDecided.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        const age = now - curve.created_slot;
        if (age > p.maxAgeSlots) {
          alreadyDecided.add(mint);
          continue;
        }
        if (age < p.minAgeSlots) continue;
        if (curve.trades < p.minTrades) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const base = firstSeenPrice.get(mint);
        if (price === null || base === undefined || base <= 0) continue;
        const rise = price / base;
        if (rise < p.minRise || rise > p.maxRise) continue;
        const flow = measureFlow(mint, now);
        if (flow.netSol < p.minFlowSol) continue;
        if (flow.buyerCount < p.minRecentBuyers) continue;
        if (flow.largestBuyerShare > p.maxBuyerShare) continue;
        const reserveCap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.round(p.stakeSol * LAMPORTS_PER_SOL));
        const amount = reserveCap < stake ? reserveCap : stake;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS_PER_SOL))) continue;
        if (freeCash < amount + txFee) continue;
        alreadyDecided.add(mint);
        positions.set(mint, {
          entryPrice: price,
          openedAtSlot: now,
          peakPrice: price,
          exitSent: false,
        });
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlipBps,
        });
        freeCash -= amount + txFee;
        freeSlots -= 1;
      }
      return orders;
    },
  };
}
