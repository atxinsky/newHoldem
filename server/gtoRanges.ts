/**
 * GTO Texas Hold'em Strategy Tables, Board Texture Analyzer, Blocker Evaluator,
 * and Zero-Allocation 7-Card Monte Carlo Equity Simulator.
 *
 * Inspired by high-star open-source GTO frameworks on GitHub:
 * - bupticybee/TexasSolver & b-inary/desktop-postflop (MDF, polarized/range c-betting, blockers, geometric sizing)
 * - Tyloo/poker-range-analyzer & sol5000/gto (6-max 100BB 169-hand preflop RFI / 3-bet / 4-bet matrices)
 * - noambrown/poker_solver & Pluribus-style mixed-strategy sampling + fast rollouts
 */

import type { Card, Suit } from '../src/shared/types';
import {
  getGtoPreflopMix,
  getGtoPreflopMixForKey,
  getPostflopReachPctForKey,
  normalizeToGtoPosition,
  toCanonicalHandKey,
  type GtoPosition,
  type PreflopActionMix,
} from '../src/shared/gtoPreflopRanges';

export {
  getGtoPreflopMix,
  getGtoPreflopMixForKey,
  getPostflopReachPctForKey,
  normalizeToGtoPosition,
  toCanonicalHandKey,
  type GtoPosition,
  type PreflopActionMix,
};

export interface BoardTexture {
  highRank: number;
  isPaired: boolean;
  isDoublePaired: boolean;
  hasBoardTrips: boolean;
  isMonotone: boolean;
  isTwoTone: boolean;
  isRainbow: boolean;
  flushSuit: Suit | null;
  maxSuitCount: number;
  connectedness: number; // 0 (dry/disconnected) .. 1 (very connected/wet)
  wetness: number;       // 0 (dry) .. 1 (ultra wet)
  isDryHighBoard: boolean;
}

export interface BlockerProfile {
  hasNutFlushBlocker: boolean;
  hasSecondNutFlushBlocker: boolean;
  hasStraightBlocker: boolean;
  hasTopCardBlocker: boolean;
  bluffScore: number; // [0..1] how suitable this hand is as a GTO bluff candidate
}

const SUIT_INDEX: Record<Suit, number> = {
  spades: 0,
  hearts: 1,
  diamonds: 2,
  clubs: 3,
};

// ============================================================================
// GTO Mathematical Helpers: MDF, Optimal Bluff Ratio, Geometric Bet Sizing
// ============================================================================

/**
 * Minimum Defense Frequency (MDF) = Pot / (Pot + BetToCall).
 * Defending below MDF makes opponent's pure bluffs automatically +EV.
 */
export function computeMdf(potBeforeBet: number, betAmount: number): number {
  if (betAmount <= 0) return 1;
  const safePot = Math.max(1, potBeforeBet);
  return safePot / (safePot + betAmount);
}

/**
 * GTO River Polarized Bluff-to-Total-Betting Ratio: alpha = Bet / (Pot + 2 * Bet).
 * Ensures villain's bluff-catchers are indifferent between calling and folding.
 */
export function computeOptimalBluffRatio(betAmount: number, potBeforeBet: number): number {
  if (betAmount <= 0) return 0;
  const safePot = Math.max(1, potBeforeBet);
  return betAmount / (safePot + 2 * betAmount);
}

/**
 * GTO Geometric Bet Sizing fraction across remaining streets so effective stack
 * goes in evenly by the river: ((Pot + 2*Stack)/Pot)^(1/streets) - 1) / 2.
 */
export function computeGeometricBetFraction(
  pot: number,
  effectiveStack: number,
  streetsRemaining: number
): number {
  const safePot = Math.max(1, pot);
  const safeStack = Math.max(0, effectiveStack);
  const streets = Math.max(1, Math.min(3, Math.floor(streetsRemaining)));
  if (safeStack <= 0) return 0;
  const growth = Math.pow((safePot + 2 * safeStack) / safePot, 1 / streets);
  const fraction = (growth - 1) / 2;
  return Math.max(0.25, Math.min(2.0, fraction));
}

// ============================================================================
// Board Texture & Blocker Analyzer
// ============================================================================

export function analyzeBoardTexture(board: Card[]): BoardTexture {
  if (board.length === 0) {
    return {
      highRank: 2,
      isPaired: false,
      isDoublePaired: false,
      hasBoardTrips: false,
      isMonotone: false,
      isTwoTone: false,
      isRainbow: true,
      flushSuit: null,
      maxSuitCount: 0,
      connectedness: 0,
      wetness: 0,
      isDryHighBoard: false,
    };
  }

  const ranks = board.map((c) => Number(c.rank));
  const highRank = Math.max(...ranks);

  const rankCounts = new Map<number, number>();
  const suitCounts = new Map<Suit, number>();
  for (const c of board) {
    const r = Number(c.rank);
    rankCounts.set(r, (rankCounts.get(r) ?? 0) + 1);
    suitCounts.set(c.suit, (suitCounts.get(c.suit) ?? 0) + 1);
  }

  let pairCount = 0;
  let hasBoardTrips = false;
  for (const cnt of rankCounts.values()) {
    if (cnt >= 3) hasBoardTrips = true;
    if (cnt >= 2) pairCount++;
  }
  const isPaired = pairCount >= 1;
  const isDoublePaired = pairCount >= 2;

  let maxSuitCount = 0;
  let flushSuit: Suit | null = null;
  for (const [suit, cnt] of suitCounts.entries()) {
    if (cnt > maxSuitCount) {
      maxSuitCount = cnt;
      flushSuit = suit;
    }
  }
  const isMonotone = maxSuitCount >= 3;
  const isTwoTone = maxSuitCount === 2;
  const isRainbow = maxSuitCount <= 1;

  // Connectedness: count pairs of distinct board ranks within distance <= 3
  const uniqRanks = Array.from(new Set(ranks)).sort((a, b) => a - b);
  let closePairs = 0;
  let totalPairs = 0;
  for (let i = 0; i < uniqRanks.length; i++) {
    for (let j = i + 1; j < uniqRanks.length; j++) {
      totalPairs++;
      const diff = uniqRanks[j] - uniqRanks[i];
      if (diff <= 2) closePairs += 1;
      else if (diff === 3) closePairs += 0.5;
    }
  }
  // Account for A-low wheel connectivity
  if (uniqRanks.includes(14) && uniqRanks.some((r) => r <= 5)) {
    closePairs += 0.6;
  }
  const connectedness = totalPairs > 0 ? Math.min(1, closePairs / Math.max(2, totalPairs)) : 0;

  const flushWetness = maxSuitCount >= 4 ? 0.55 : isMonotone ? 0.42 : isTwoTone ? 0.2 : 0;
  const straightWetness = connectedness * 0.48;
  const pairDryness = isPaired ? -0.14 : 0;
  const wetness = Math.max(0, Math.min(1, flushWetness + straightWetness + pairDryness));
  const isDryHighBoard = highRank >= 13 && wetness <= 0.32 && !isMonotone;

  return {
    highRank,
    isPaired,
    isDoublePaired,
    hasBoardTrips,
    isMonotone,
    isTwoTone,
    isRainbow,
    flushSuit: maxSuitCount >= 3 ? flushSuit : null,
    maxSuitCount,
    connectedness,
    wetness,
    isDryHighBoard,
  };
}

/**
 * Evaluates GTO blocker relevance for bluffing / hero-calling spots.
 */
export function evaluateBlockers(
  holeCards: Card[],
  board: Card[],
  texture: BoardTexture
): BlockerProfile {
  let hasNutFlushBlocker = false;
  let hasSecondNutFlushBlocker = false;
  let hasTopCardBlocker = false;
  let hasStraightBlocker = false;

  if (texture.flushSuit) {
    const boardHasAceOfSuit = board.some(
      (c) => c.suit === texture.flushSuit && Number(c.rank) === 14
    );
    const boardHasKingOfSuit = board.some(
      (c) => c.suit === texture.flushSuit && Number(c.rank) === 13
    );
    for (const h of holeCards) {
      if (h.suit === texture.flushSuit) {
        const r = Number(h.rank);
        if (r === 14 || (boardHasAceOfSuit && r === 13)) {
          hasNutFlushBlocker = true;
        } else if (r === 13 || (boardHasAceOfSuit && boardHasKingOfSuit && r === 12)) {
          hasSecondNutFlushBlocker = true;
        }
      }
    }
  }

  for (const h of holeCards) {
    const r = Number(h.rank);
    if (r === texture.highRank || r === 14) {
      hasTopCardBlocker = true;
    }
    // Check if hole card sits in the middle of a connected board cluster
    const neighbors = board.filter((b) => {
      const diff = Math.abs(Number(b.rank) - r);
      return diff >= 1 && diff <= 2;
    }).length;
    if (neighbors >= 2 && texture.connectedness >= 0.4) {
      hasStraightBlocker = true;
    }
  }

  let bluffScore = 0.1;
  if (hasNutFlushBlocker) bluffScore += 0.55;
  else if (hasSecondNutFlushBlocker) bluffScore += 0.25;
  if (hasStraightBlocker) bluffScore += 0.22;
  if (hasTopCardBlocker) bluffScore += 0.15;

  return {
    hasNutFlushBlocker,
    hasSecondNutFlushBlocker,
    hasStraightBlocker,
    hasTopCardBlocker,
    bluffScore: Math.min(1, bluffScore),
  };
}

// ============================================================================
// Ultra-Fast Zero-Allocation 7-Card Integer Evaluator + Monte Carlo Equity
// ============================================================================

const WHEEL_MASK = (1 << 12) | (1 << 3) | (1 << 2) | (1 << 1) | 1; // A-5-4-3-2

function highestStraightBit(mask: number): number {
  // Returns high rank index 4..12 (representing 6..A) or 3 (representing 5-high wheel), or -1
  for (let top = 12; top >= 4; top--) {
    const pattern = 0x1f << (top - 4);
    if ((mask & pattern) === pattern) {
      return top;
    }
  }
  if ((mask & WHEEL_MASK) === WHEEL_MASK) {
    return 3; // 5-high wheel (rank 5 -> index 3)
  }
  return -1;
}

function topKFromMask(mask: number, k: number): number {
  let packed = 0;
  let picked = 0;
  for (let r = 12; r >= 0 && picked < k; r--) {
    if (mask & (1 << r)) {
      packed = (packed << 4) | (r + 2);
      picked++;
    }
  }
  while (picked < k) {
    packed = packed << 4;
    picked++;
  }
  return packed;
}

/**
 * Encodes a Card into integer 0..51: suit * 13 + (rank - 2).
 */
export function encodeCardInt(card: Card): number {
  return SUIT_INDEX[card.suit] * 13 + (Number(card.rank) - 2);
}

// Reusable scratch buffers for zero-GC Monte Carlo simulation
const SCRATCH_RANK_COUNTS = new Int32Array(13);
const SCRATCH_SUIT_MASKS = new Int32Array(4);
const SCRATCH_SUIT_COUNTS = new Int32Array(4);

/**
 * Evaluates exact 5-to-7-card Texas Hold'em hand rank in O(1) without enumerating 21 combinations.
 * Strictly order-preserving with official Texas Hold'em rules (including A-2-3-4-5 wheel).
 */
export function evaluateCardsFast(cardInts: Int32Array | number[], count: number): number {
  SCRATCH_RANK_COUNTS.fill(0);
  SCRATCH_SUIT_MASKS.fill(0);
  SCRATCH_SUIT_COUNTS.fill(0);

  let allRankMask = 0;
  for (let i = 0; i < count; i++) {
    const id = cardInts[i];
    const suit = (id / 13) | 0;
    const r = id - suit * 13; // 0..12 (2..A)
    const bit = 1 << r;
    SCRATCH_RANK_COUNTS[r]++;
    SCRATCH_SUIT_MASKS[suit] |= bit;
    SCRATCH_SUIT_COUNTS[suit]++;
    allRankMask |= bit;
  }

  // 1. Check Flush & Straight Flush
  let flushSuit = -1;
  for (let s = 0; s < 4; s++) {
    if (SCRATCH_SUIT_COUNTS[s] >= 5) {
      flushSuit = s;
      break;
    }
  }
  if (flushSuit !== -1) {
    const sfHigh = highestStraightBit(SCRATCH_SUIT_MASKS[flushSuit]);
    if (sfHigh !== -1) {
      const cat = sfHigh === 12 ? 9 : 8;
      return (cat << 20) | ((sfHigh + 2) << 16);
    }
  }

  // 2. Scan rank multiplicities from Ace (12) down to Deuce (0)
  let quad = -1;
  let trip1 = -1;
  let trip2 = -1;
  let pair1 = -1;
  let pair2 = -1;

  for (let r = 12; r >= 0; r--) {
    const c = SCRATCH_RANK_COUNTS[r];
    if (c === 4) {
      quad = r;
    } else if (c === 3) {
      if (trip1 === -1) trip1 = r;
      else if (trip2 === -1) trip2 = r;
    } else if (c === 2) {
      if (pair1 === -1) pair1 = r;
      else if (pair2 === -1) pair2 = r;
    }
  }

  // 3. Four of a Kind
  if (quad !== -1) {
    const kickerMask = allRankMask & ~(1 << quad);
    const kicker = topKFromMask(kickerMask, 1);
    return (7 << 20) | ((quad + 2) << 16) | (kicker << 12);
  }

  // 4. Full House
  if (trip1 !== -1 && (trip2 !== -1 || pair1 !== -1)) {
    const fhPair = trip2 !== -1 ? Math.max(trip2, pair1) : pair1;
    return (6 << 20) | ((trip1 + 2) << 16) | ((fhPair + 2) << 12);
  }

  // 5. Flush
  if (flushSuit !== -1) {
    return (5 << 20) | topKFromMask(SCRATCH_SUIT_MASKS[flushSuit], 5);
  }

  // 6. Straight
  const stHigh = highestStraightBit(allRankMask);
  if (stHigh !== -1) {
    return (4 << 20) | ((stHigh + 2) << 16);
  }

  // 7. Three of a Kind
  if (trip1 !== -1) {
    const kickers = topKFromMask(allRankMask & ~(1 << trip1), 2);
    return (3 << 20) | ((trip1 + 2) << 16) | (kickers << 8);
  }

  // 8. Two Pair
  if (pair1 !== -1 && pair2 !== -1) {
    const kicker = topKFromMask(allRankMask & ~((1 << pair1) | (1 << pair2)), 1);
    return (2 << 20) | ((pair1 + 2) << 16) | ((pair2 + 2) << 12) | (kicker << 8);
  }

  // 9. One Pair
  if (pair1 !== -1) {
    const kickers = topKFromMask(allRankMask & ~(1 << pair1), 3);
    return (1 << 20) | ((pair1 + 2) << 16) | (kickers << 4);
  }

  // 10. High Card
  return topKFromMask(allRankMask, 5);
}

/**
 * Fast Monte Carlo postflop equity simulator against N opponents.
 * Runs 160 rollouts in < 2ms using zero-allocation integer evaluation.
 * Supports optional range bias (stronger villain range when facing aggressive bets).
 */
export function estimatePostflopEquity(params: {
  holeCards: Card[];
  board: Card[];
  opponentCount: number;
  villainTightness?: number; // 0 = random hand, 0.35 = reasonable defending range, 0.65 = strong value/betting range
  iterations?: number;
  rng?: () => number;
}): number {
  const { holeCards, board } = params;
  if (holeCards.length < 2 || board.length < 3) return 0.5;

  const opponents = Math.max(1, Math.min(5, params.opponentCount));
  const iterations = Math.max(40, Math.min(400, params.iterations ?? 160));
  const villainTightness = Math.max(0, Math.min(0.85, params.villainTightness ?? 0.25));
  const rng = params.rng ?? Math.random;

  const dead = new Uint8Array(52);
  const heroHand = new Int32Array(7);
  const oppHand = new Int32Array(7);

  heroHand[0] = encodeCardInt(holeCards[0]);
  heroHand[1] = encodeCardInt(holeCards[1]);
  dead[heroHand[0]] = 1;
  dead[heroHand[1]] = 1;

  for (let i = 0; i < board.length; i++) {
    const cInt = encodeCardInt(board[i]);
    heroHand[2 + i] = cInt;
    dead[cInt] = 1;
  }

  const remainingDeck = new Int32Array(52 - 2 - board.length);
  let remLen = 0;
  for (let id = 0; id < 52; id++) {
    if (!dead[id]) {
      remainingDeck[remLen++] = id;
    }
  }

  const runoutNeeded = 5 - board.length;
  const neededCards = runoutNeeded + opponents * 2;
  if (remLen < neededCards) return 0.5;

  let equitySum = 0;
  let totalWeight = 0;

  for (let iter = 0; iter < iterations; iter++) {
    // Partial Fisher-Yates shuffle for only the cards needed in this rollout
    for (let k = 0; k < neededCards; k++) {
      const j = k + Math.floor(rng() * (remLen - k));
      const tmp = remainingDeck[k];
      remainingDeck[k] = remainingDeck[j];
      remainingDeck[j] = tmp;
    }

    for (let r = 0; r < runoutNeeded; r++) {
      heroHand[2 + board.length + r] = remainingDeck[r];
    }
    const heroScore = evaluateCardsFast(heroHand, 7);

    // Copy board into oppHand[2..6]
    for (let b = 0; b < 5; b++) {
      oppHand[2 + b] = heroHand[2 + b];
    }

    let bestOppScore = -1;
    let oppQualityWeight = 1;

    for (let o = 0; o < opponents; o++) {
      const c1 = remainingDeck[runoutNeeded + o * 2];
      const c2 = remainingDeck[runoutNeeded + o * 2 + 1];
      oppHand[0] = c1;
      oppHand[1] = c2;
      const oScore = evaluateCardsFast(oppHand, 7);
      if (oScore > bestOppScore) {
        bestOppScore = oScore;
      }

      // Range weighting: when villain has shown aggression, down-weight total air combos
      if (villainTightness > 0) {
        const oCat = oScore >> 20;
        const r1 = c1 % 13;
        const r2 = c2 % 13;
        const highCards = (r1 >= 9 ? 1 : 0) + (r2 >= 9 ? 1 : 0);
        const isPairOrSuited = r1 === r2 || ((c1 / 13) | 0) === ((c2 / 13) | 0);
        if (oCat === 0 && highCards === 0 && !isPairOrSuited) {
          oppQualityWeight *= 1 - villainTightness * 0.72;
        } else if (oCat >= 2) {
          oppQualityWeight *= 1 + villainTightness * 0.55;
        }
      }
    }

    totalWeight += oppQualityWeight;
    if (heroScore > bestOppScore) {
      equitySum += oppQualityWeight;
    } else if (heroScore === bestOppScore) {
      equitySum += oppQualityWeight * 0.5;
    }
  }

  return totalWeight > 0 ? equitySum / totalWeight : 0.5;
}
