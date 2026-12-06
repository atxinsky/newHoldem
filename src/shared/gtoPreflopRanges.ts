/**
 * Shared 6-Max 100BB / Heads-Up / Short-Stack Nash 169-Hand Preflop GTO Range Blueprints.
 *
 * Used identically by:
 * - Server Bot AI (server/botAi.ts via server/gtoRanges.ts)
 * - Post-Hand Street Review (server/handReview.ts)
 * - 13x13 GTO Strategy Matrix Workbench (src/shared/gtoWorkbench.ts & server/gtoSolver.ts)
 *
 * Keeping a single source of truth guarantees 100% consistency between in-game AI,
 * preflop street evidence, and the interactive 13x13 GTO matrix.
 */

import type { Card } from './types';

export type GtoPosition = 'UTG' | 'HJ' | 'CO' | 'BTN' | 'SB' | 'BB';

export interface PreflopActionMix {
  raise: number; // open-raise / 3-bet / 4-bet / shove frequency [0..1]
  call: number; // call / defend / complete frequency [0..1]
  fold: number; // fold frequency [0..1]
}

const RANK_CHARS: Record<number, string> = {
  14: 'A',
  13: 'K',
  12: 'Q',
  11: 'J',
  10: 'T',
  9: '9',
  8: '8',
  7: '7',
  6: '6',
  5: '5',
  4: '4',
  3: '3',
  2: '2',
};

/**
 * Maps any full table position label (e.g., UTG+1, MP, LJ, BTN/SB, 庄位) into the
 * closest canonical 6-Max GTO position bucket.
 */
export function normalizeToGtoPosition(rawPos: string): GtoPosition {
  const upper = rawPos.trim().toUpperCase();
  if (upper === 'BTN/SB') return 'SB';
  if (upper === 'UTG' || upper === 'HJ' || upper === 'CO' || upper === 'BTN' || upper === 'SB' || upper === 'BB') {
    return upper;
  }
  if (upper === 'LJ' || upper === 'MP' || upper === 'MP+1') return 'HJ';
  if (upper.startsWith('UTG')) return 'UTG';
  if (upper.includes('BTN') || upper.includes('庄')) return 'BTN';
  if (upper.includes('SB') || upper.includes('小盲')) return 'SB';
  if (upper.includes('BB') || upper.includes('大盲')) return 'BB';
  if (upper.includes('CO') || upper.includes('关煞')) return 'CO';
  if (upper.includes('HJ') || upper.includes('劫位')) return 'HJ';
  return 'UTG';
}

/**
 * Converts 2 hole cards into canonical 169-hand notation: 'AA', 'AKs', 'QJo', etc.
 */
export function toCanonicalHandKey(holeCards: Card[]): string {
  if (holeCards.length < 2) return '72o';
  const r1 = Number(holeCards[0].rank);
  const r2 = Number(holeCards[1].rank);
  const high = Math.max(r1, r2);
  const low = Math.min(r1, r2);
  const cHigh = RANK_CHARS[high] ?? '7';
  const cLow = RANK_CHARS[low] ?? '2';
  if (high === low) return `${cHigh}${cLow}`;
  const suited = holeCards[0].suit === holeCards[1].suit;
  return `${cHigh}${cLow}${suited ? 's' : 'o'}`;
}

/**
 * Parses a compact range string (e.g. "AA-66,AKs-A2s:0.8,KQs-K9s,QJs-QTs,JTs,T9s,AKo-AJo,KQo")
 * into a Map<handKey, frequency>.
 */
export function parseRangeSpec(spec: string): Map<string, number> {
  const rankOrder = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'];
  const idxOf = (ch: string) => rankOrder.indexOf(ch);
  const map = new Map<string, number>();

  const setFreq = (key: string, freq: number) => {
    const clamped = Math.max(0, Math.min(1, freq));
    const prev = map.get(key) ?? 0;
    if (clamped > prev) map.set(key, clamped);
  };

  for (const rawToken of spec.split(',')) {
    const token = rawToken.trim();
    if (!token) continue;
    const [expr, freqStr] = token.split(':');
    const freq = freqStr !== undefined ? Number(freqStr) : 1.0;

    if (expr.includes('-')) {
      const [start, end] = expr.split('-');
      if (start.length === 2 && end.length === 2 && start[0] === start[1] && end[0] === end[1]) {
        const iStart = idxOf(start[0]);
        const iEnd = idxOf(end[0]);
        const lo = Math.min(iStart, iEnd);
        const hi = Math.max(iStart, iEnd);
        for (let i = lo; i <= hi; i++) {
          setFreq(`${rankOrder[i]}${rankOrder[i]}`, freq);
        }
      } else if (start.length === 3 && end.length === 3 && start[2] === end[2]) {
        const suffix = start[2];
        if (start[0] === end[0]) {
          const highCh = start[0];
          const iStart = idxOf(start[1]);
          const iEnd = idxOf(end[1]);
          const lo = Math.min(iStart, iEnd);
          const hi = Math.max(iStart, iEnd);
          for (let i = lo; i <= hi; i++) {
            if (rankOrder[i] !== highCh) {
              setFreq(`${highCh}${rankOrder[i]}${suffix}`, freq);
            }
          }
        } else {
          const gap = idxOf(start[1]) - idxOf(start[0]);
          const iStart = idxOf(start[0]);
          const iEnd = idxOf(end[0]);
          const lo = Math.min(iStart, iEnd);
          const hi = Math.max(iStart, iEnd);
          for (let i = lo; i <= hi; i++) {
            const j = i + gap;
            if (j >= 0 && j < rankOrder.length && j !== i) {
              setFreq(`${rankOrder[i]}${rankOrder[j]}${suffix}`, freq);
            }
          }
        }
      }
    } else if (expr.endsWith('+')) {
      const base = expr.slice(0, -1);
      if (base.length === 2 && base[0] === base[1]) {
        const iBase = idxOf(base[0]);
        for (let i = 0; i <= iBase; i++) {
          setFreq(`${rankOrder[i]}${rankOrder[i]}`, freq);
        }
      } else if (base.length === 3) {
        const highIdx = idxOf(base[0]);
        const lowIdx = idxOf(base[1]);
        const suffix = base[2];
        for (let i = highIdx + 1; i <= lowIdx; i++) {
          setFreq(`${base[0]}${rankOrder[i]}${suffix}`, freq);
        }
      }
    } else {
      setFreq(expr, freq);
    }
  }
  return map;
}

// --- 6-Max 100BB GTO RFI (Raise First In) Charts ---
const RFI_RANGES: Record<GtoPosition, Map<string, number>> = {
  // ~17% UTG opening range
  UTG: parseRangeSpec(
    'AA-66,55:0.55,AKs-A9s,A8s:0.45,A5s-A4s:0.85,A3s:0.45,KQs-KTs,K9s:0.5,QJs-QTs,JTs,J9s:0.45,T9s,98s:0.8,87s:0.55,76s:0.45,AKo-AJo,ATo:0.55,KQo,KJo:0.4'
  ),
  // ~22% HJ opening range
  HJ: parseRangeSpec(
    'AA-55,44:0.5,AKs-A2s,KQs-K9s,K8s:0.45,QJs-Q9s,JTs-J9s,T9s,T8s:0.45,98s,87s,76s,65s:0.65,54s:0.45,AKo-ATo,KQo-KJo,QJo:0.6'
  ),
  // ~29% CO opening range
  CO: parseRangeSpec(
    'AA-22,AKs-A2s,KQs-K6s,K5s:0.65,QJs-Q8s,JTs-J8s,T9s-T8s,98s-97s,87s-86s,76s-75s,65s,54s,AKo-A9o,A8o:0.45,KQo-KTo,QJo-QTo,JTo'
  ),
  // ~45% BTN opening range
  BTN: parseRangeSpec(
    'AA-22,AKs-A2s,KQs-K2s,QJs-Q4s,Q3s:0.5,JTs-J6s,T9s-T6s,98s-96s,87s-85s,76s-75s,65s-64s,54s-53s,43s:0.65,AKo-A5o,A4o-A2o:0.6,KQo-K8o,K7o:0.4,QJo-Q9o,JTo-J9o,T9o,98o:0.55'
  ),
  // ~42% SB open / steal range
  SB: parseRangeSpec(
    'AA-22,AKs-A2s,KQs-K2s,QJs-Q5s,JTs-J7s,T9s-T7s,98s-96s,87s-86s,76s-75s,65s,54s,AKo-A7o,A6o-A2o:0.45,KQo-K9o,QJo-Q9o,JTo-J9o,T9o'
  ),
  // BB facing limp (iso-raise range)
  BB: parseRangeSpec(
    'AA-77,AKs-A8s,A5s-A4s,KQs-KTs,QJs-QTs,JTs,T9s,98s:0.6,AKo-ATo,KQo-KJo,QJo:0.6'
  ),
};

// Heads-up BTN/SB ~78% GTO open range
const HU_BTN_RFI = parseRangeSpec(
  'AA-22,AKs-A2s,KQs-K2s,QJs-Q2s,JTs-J3s,T9s-T4s,98s-95s,87s-85s,76s-74s,65s-64s,54s-53s,43s,AKo-A2o,KQo-K5o,QJo-Q7o,JTo-J7o,T9o-T7o,98o-97o,87o,76o,65o:0.6'
);

// --- vs RFI (Facing 1 Open Raise): 3-Bet & Call ranges ---
const VS_RFI_3BET_IP = parseRangeSpec(
  'AA-JJ,TT:0.55,AKs-AJs,ATs:0.45,A5s-A4s:0.75,KQs,KJs:0.55,KTs:0.35,QJs:0.5,JTs:0.4,T9s:0.3,76s:0.35,65s:0.35,AKo-AQo,AJo:0.35,KQo:0.45'
);
const VS_RFI_CALL_IP = parseRangeSpec(
  'JJ:0.2,TT-44,33-22:0.55,AQs:0.25,AJs-A8s,A7s-A2s:0.45,KQs:0.35,KJs-K9s,QJs-Q9s,JTs-J9s,T9s-T8s,98s,87s,76s,65s,54s:0.6,AQo:0.4,AJo-ATo,KQo:0.55,KJo:0.65,QJo:0.5'
);

// BB Defense vs Open Raise (wide call + polarized 3-bet because BB closes action with pot odds)
const BB_VS_RFI_3BET = parseRangeSpec(
  'AA-TT,99:0.4,AKs-AJs,ATs:0.45,A5s-A2s:0.55,KQs-KJs,K9s:0.35,K5s-K4s:0.3,QJs:0.55,Q9s:0.3,JTs:0.45,T8s:0.3,76s:0.4,65s:0.45,54s:0.45,AKo-AQo,AJo:0.4,KQo:0.55'
);
const BB_VS_RFI_CALL = parseRangeSpec(
  'TT:0.25,99-22,AJs:0.25,ATs-A2s,KQs:0.25,KJs-K2s,QJs-Q4s,JTs-J6s,T9s-T6s,98s-96s,87s-85s,76s-75s,65s-64s,54s-53s,43s,AQo:0.3,AJo-A7o,A6o-A2o:0.5,KQo-K9o,K8o:0.45,QJo-Q9o,JTo-J9o,T9o,98o:0.6'
);

// SB vs Open Raise (3-bet or fold heavy, tight cold-call to avoid squeeze)
const SB_VS_RFI_3BET = parseRangeSpec(
  'AA-99,88:0.45,AKs-ATs,A5s-A4s:0.7,KQs-KTs,QJs-QTs,JTs,T9s:0.55,98s:0.45,76s:0.35,AKo-AJo,KQo:0.75'
);
const SB_VS_RFI_CALL = parseRangeSpec(
  '88-55:0.5,AJs:0.2,ATs:0.3,KJs:0.3,QJs:0.3,JTs:0.3,T9s:0.3,98s:0.3,AQo:0.25,KQo:0.2'
);

// --- vs 3-Bet (Facing 2 Raises): 4-Bet & Call ranges ---
const VS_3BET_4BET = parseRangeSpec(
  'AA-QQ,JJ:0.35,AKs,AQs:0.35,A5s:0.65,A4s:0.5,KQs:0.3,AKo:0.75,AQo:0.25'
);
const VS_3BET_CALL = parseRangeSpec(
  'QQ:0.25,JJ-77,66:0.55,55:0.35,AKs:0.2,AQs-ATs,A5s:0.25,KQs-KJs,KTs:0.55,QJs-QTs,JTs,T9s,98s:0.65,87s:0.5,76s:0.45,AKo:0.25,AQo:0.55,KQo:0.4'
);

// --- vs 4-Bet+ / All-in Jam ---
const VS_4BET_JAM = parseRangeSpec('AA-KK,QQ:0.85,JJ:0.35,AKs:0.9,AKo:0.55');
const VS_4BET_CALL = parseRangeSpec('QQ:0.15,JJ:0.55,TT:0.55,99:0.25,AKs:0.1,AQs:0.55,AKo:0.35,KQs:0.25');

// --- Short-Stack Nash Push Tiers ---
const NASH_PUSH_15BB = parseRangeSpec(
  'AA-22,AKs-A2s,KQs-K5s,QJs-Q8s,JTs-J8s,T9s-T8s,98s,87s,76s,65s,AKo-A5o,KQo-K9o,QJo-QTo,JTo'
);
const NASH_PUSH_9BB = parseRangeSpec(
  'AA-22,AKs-A2s,KQs-K2s,QJs-Q4s,JTs-J6s,T9s-T7s,98s-97s,87s,76s,65s,54s,AKo-A2o,KQo-K7o,QJo-Q9o,JTo-J9o,T9o'
);
const NASH_CALL_SHOVE_12BB = parseRangeSpec(
  'AA-55,44:0.5,AKs-A7s,A5s:0.6,KQs-KTs,QJs,AKo-A9o,KQo-KJo'
);

/**
 * Looks up GTO preflop mixed-strategy frequencies (raise / call / fold) for any canonical
 * 169-hand key ('AA', 'AKs', '72o', etc.).
 */
export function getGtoPreflopMixForKey(params: {
  handKey: string;
  position: GtoPosition;
  facingRaises: number; // 0 = unopened (RFI), 1 = facing open, 2 = facing 3-bet, 3+ = facing 4-bet/jam
  facingBetBB: number;
  effectiveStackBB: number;
  isHeadsUp: boolean;
  canCheck: boolean;
}): PreflopActionMix {
  const { handKey: key, position, facingRaises, facingBetBB, effectiveStackBB, isHeadsUp, canCheck } = params;

  // 1. Short-stack Nash push/fold regime (effective stack <= 15 BB)
  if (effectiveStackBB <= 15) {
    if (facingRaises === 0) {
      const shoveRange = effectiveStackBB <= 9 ? NASH_PUSH_9BB : NASH_PUSH_15BB;
      const baseShove = shoveRange.get(key) ?? 0;
      const posScale =
        position === 'BTN' || position === 'SB' || isHeadsUp
          ? 1.15
          : position === 'CO'
            ? 0.95
            : position === 'HJ'
              ? 0.72
              : 0.55;
      const raise = Math.min(1, baseShove * posScale);
      const call = canCheck ? 1 - raise : 0;
      return { raise, call, fold: Math.max(0, 1 - raise - call) };
    }
    if (facingBetBB >= effectiveStackBB * 0.55) {
      const callFreq = NASH_CALL_SHOVE_12BB.get(key) ?? 0;
      const loosenForTinyStack = effectiveStackBB <= 6 ? 0.18 : 0;
      const call = Math.min(1, callFreq > 0 ? callFreq + loosenForTinyStack : loosenForTinyStack * 0.4);
      return { raise: 0, call, fold: Math.max(0, 1 - call) };
    }
  }

  // 2. Unopened pot (RFI)
  if (facingRaises === 0) {
    const rfiMap = isHeadsUp && position === 'SB' ? HU_BTN_RFI : RFI_RANGES[position];
    const raise = rfiMap.get(key) ?? 0;
    if (canCheck) {
      return { raise, call: Math.max(0, 1 - raise), fold: 0 };
    }
    const limpFreq =
      (position === 'SB' || isHeadsUp) && raise === 0 && (key.endsWith('s') || key.startsWith('A'))
        ? 0.25
        : 0;
    const fold = Math.max(0, 1 - raise - limpFreq);
    return { raise, call: limpFreq, fold };
  }

  // 3. Facing Open Raise (1 raise)
  if (facingRaises === 1) {
    if (facingBetBB >= 14) {
      const jam = VS_4BET_JAM.get(key) ?? 0;
      const call = Math.min(1 - jam, VS_4BET_CALL.get(key) ?? 0);
      return { raise: jam, call, fold: Math.max(0, 1 - jam - call) };
    }

    const sizeTighten = facingBetBB > 4.5 ? Math.max(0.55, 1 - (facingBetBB - 4.5) * 0.05) : 1.0;
    const isBB = position === 'BB';
    const isSB = position === 'SB';

    const threeBetMap = isBB ? BB_VS_RFI_3BET : isSB ? SB_VS_RFI_3BET : VS_RFI_3BET_IP;
    const callMap = isBB ? BB_VS_RFI_CALL : isSB ? SB_VS_RFI_CALL : VS_RFI_CALL_IP;

    const posTighten = position === 'UTG' || position === 'HJ' ? 0.78 : position === 'CO' ? 0.9 : 1.0;
    const rawRaise = (threeBetMap.get(key) ?? 0) * (isBB || isSB ? 1.0 : posTighten);
    const rawCall = (callMap.get(key) ?? 0) * sizeTighten * (isBB ? 1.0 : posTighten);

    const raise = Math.min(1, rawRaise);
    const call = Math.min(1 - raise, rawCall);
    return { raise, call, fold: Math.max(0, 1 - raise - call) };
  }

  // 4. Facing 3-Bet (2 raises)
  if (facingRaises === 2) {
    if (facingBetBB >= 30) {
      const jam = VS_4BET_JAM.get(key) ?? 0;
      const call = Math.min(1 - jam, VS_4BET_CALL.get(key) ?? 0);
      return { raise: jam, call, fold: Math.max(0, 1 - jam - call) };
    }
    const raise = VS_3BET_4BET.get(key) ?? 0;
    const ipBonus = position === 'BTN' || position === 'CO' ? 1.08 : 0.92;
    const call = Math.min(1 - raise, (VS_3BET_CALL.get(key) ?? 0) * ipBonus);
    return { raise, call, fold: Math.max(0, 1 - raise - call) };
  }

  // 5. Facing 4-Bet+ or Preflop All-In Jam
  const raise = VS_4BET_JAM.get(key) ?? 0;
  const call = Math.min(1 - raise, VS_4BET_CALL.get(key) ?? 0);
  return { raise, call, fold: Math.max(0, 1 - raise - call) };
}

/**
 * Looks up GTO preflop mixed-strategy frequencies directly from 2 hole cards.
 */
export function getGtoPreflopMix(params: {
  holeCards: Card[];
  position: GtoPosition;
  facingRaises: number;
  facingBetBB: number;
  effectiveStackBB: number;
  isHeadsUp: boolean;
  canCheck: boolean;
}): PreflopActionMix {
  return getGtoPreflopMixForKey({
    handKey: toCanonicalHandKey(params.holeCards),
    position: params.position,
    facingRaises: params.facingRaises,
    facingBetBB: params.facingBetBB,
    effectiveStackBB: params.effectiveStackBB,
    isHeadsUp: params.isHeadsUp,
    canCheck: params.canCheck,
  });
}

/**
 * Estimates the realistic preflop reach probability (0..100%) that a canonical hand
 * arrived at the flop for the given position (combining RFI and defend ranges).
 */
export function getPostflopReachPctForKey(handKey: string, rawPosition: string): number {
  const pos = normalizeToGtoPosition(rawPosition);
  if (pos === 'BB') {
    const def = (BB_VS_RFI_3BET.get(handKey) ?? 0) + (BB_VS_RFI_CALL.get(handKey) ?? 0);
    const iso = RFI_RANGES.BB.get(handKey) ?? 0;
    return Math.round(Math.max(0, Math.min(1, Math.max(def, iso))) * 100);
  }
  const rfi = RFI_RANGES[pos].get(handKey) ?? 0;
  const def =
    pos === 'SB'
      ? (SB_VS_RFI_3BET.get(handKey) ?? 0) + (SB_VS_RFI_CALL.get(handKey) ?? 0)
      : (VS_RFI_3BET_IP.get(handKey) ?? 0) + (VS_RFI_CALL_IP.get(handKey) ?? 0);
  return Math.round(Math.max(0, Math.min(1, Math.max(rfi, def))) * 100);
}
