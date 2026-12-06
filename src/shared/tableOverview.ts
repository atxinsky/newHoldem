import type { ClientTableView, StreetPhase } from './types';

export const PHASE_STAGE_LABELS: Record<StreetPhase, string> = {
  waiting: '等待开局',
  preflop: '翻牌前',
  flop: '翻牌后',
  turn: '转牌',
  river: '河牌',
  showdown: '摊牌结算',
};

export interface HandOverviewStats {
  pot: number;
  previousStreetPot: number;
  currentStreetBets: number;
  currentBet: number;
  remainingPlayers: number;
  totalPlayers: number;
  phaseLabel: string;
  isActiveHand: boolean;
}

/**
 * Computes pure overview telemetry for the top translucent "本局概览" panel,
 * separating previously collected street pots from live current-street wagers.
 */
export function getHandOverviewStats(
  table: Pick<ClientTableView, 'phase' | 'pot' | 'players'>
): HandOverviewStats {
  const totalPlayers = table.players.length;
  const isActiveHand =
    table.phase === 'preflop' ||
    table.phase === 'flop' ||
    table.phase === 'turn' ||
    table.phase === 'river';

  const remainingPlayers =
    table.phase === 'waiting'
      ? totalPlayers
      : table.players.filter((p) => p.inHand && !p.folded).length;

  const totalPot = Math.max(0, table.pot);
  const currentStreetBets = isActiveHand
    ? table.players.reduce((sum, p) => sum + Math.max(0, p.currentBet || 0), 0)
    : 0;
  const currentBet = isActiveHand
    ? table.players.reduce((max, p) => Math.max(max, Math.max(0, p.currentBet || 0)), 0)
    : 0;
  const previousStreetPot = isActiveHand
    ? Math.max(0, totalPot - currentStreetBets)
    : totalPot;

  return {
    pot: totalPot,
    previousStreetPot,
    currentStreetBets,
    currentBet,
    remainingPlayers,
    totalPlayers,
    phaseLabel: PHASE_STAGE_LABELS[table.phase],
    isActiveHand,
  };
}

/**
 * Resolves standard Texas Hold'em seat position labels (BTN, SB, BB, UTG, UTG+1, MP, LJ, HJ, CO)
 * for every active participant on the table or in a completed hand snapshot.
 */
export function resolveSeatPositions(params: {
  players: ReadonlyArray<{ id: string; seatIndex: number; inHand?: boolean }>;
  dealerSeatIndex?: number | null;
  smallBlindSeatIndex?: number | null;
  bigBlindSeatIndex?: number | null;
}): Map<string, string> {
  const map = new Map<string, string>();
  const { players, dealerSeatIndex, smallBlindSeatIndex, bigBlindSeatIndex } = params;
  if (players.length === 0) return map;

  const participating = players.filter((p) => p.inHand !== false);
  const roster = participating.length >= 2 ? participating : players;
  const sorted = [...roster].sort((a, b) => a.seatIndex - b.seatIndex);

  const hasBb = typeof bigBlindSeatIndex === 'number' && bigBlindSeatIndex >= 0;
  const hasSb = typeof smallBlindSeatIndex === 'number' && smallBlindSeatIndex >= 0;
  const hasDealer = typeof dealerSeatIndex === 'number' && dealerSeatIndex >= 0;

  // Heads-up special rule: Dealer IS Small Blind (BTN/SB) vs Big Blind (BB)
  if (sorted.length === 2) {
    for (const p of sorted) {
      if (hasBb && p.seatIndex === bigBlindSeatIndex) {
        map.set(p.id, 'BB');
      } else if ((hasSb && p.seatIndex === smallBlindSeatIndex) || (hasDealer && p.seatIndex === dealerSeatIndex)) {
        map.set(p.id, 'BTN/SB');
      }
    }
    if (map.size < 2) {
      for (const p of sorted) {
        if (!map.has(p.id)) {
          map.set(p.id, map.size === 0 ? 'BTN/SB' : 'BB');
        }
      }
    }
    return map;
  }

  // Assign BB, SB, BTN first when anchors exist
  const assigned = new Set<string>();
  for (const p of sorted) {
    if (hasBb && p.seatIndex === bigBlindSeatIndex) {
      map.set(p.id, 'BB');
      assigned.add(p.id);
    } else if (hasSb && p.seatIndex === smallBlindSeatIndex) {
      map.set(p.id, 'SB');
      assigned.add(p.id);
    } else if (hasDealer && p.seatIndex === dealerSeatIndex) {
      map.set(p.id, 'BTN');
      assigned.add(p.id);
    }
  }

  // Order remaining non-blind, non-BTN seats clockwise starting right after BB (UTG -> ... -> CO)
  const remaining = sorted.filter((p) => !assigned.has(p.id));
  if (remaining.length === 0) return map;

  const anchorSeat = hasBb
    ? bigBlindSeatIndex!
    : hasSb
      ? smallBlindSeatIndex!
      : hasDealer
        ? dealerSeatIndex!
        : sorted[0].seatIndex;

  const clockwise = [
    ...remaining.filter((p) => p.seatIndex > anchorSeat),
    ...remaining.filter((p) => p.seatIndex <= anchorSeat),
  ];

  // If dealer wasn't explicitly set, the last clockwise seat is BTN
  const needBtn = !Array.from(map.values()).includes('BTN');
  const nonBtnCount = needBtn ? Math.max(0, clockwise.length - 1) : clockwise.length;

  const labelsForNonBtnCount = (count: number): string[] => {
    if (count <= 0) return [];
    if (count === 1) return ['UTG'];
    if (count === 2) return ['UTG', 'CO'];
    if (count === 3) return ['UTG', 'HJ', 'CO'];
    if (count === 4) return ['UTG', 'LJ', 'HJ', 'CO'];
    if (count === 5) return ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO'];
    if (count === 6) return ['UTG', 'UTG+1', 'MP', 'LJ', 'HJ', 'CO'];
    const labels: string[] = ['UTG', 'UTG+1'];
    const middleCount = count - 5; // between UTG+1 and LJ/HJ/CO
    for (let i = 0; i < middleCount; i += 1) {
      labels.push(i === 0 ? 'UTG+2' : `MP+${i}`);
    }
    labels.push('LJ', 'HJ', 'CO');
    return labels;
  };

  const seatLabels = labelsForNonBtnCount(nonBtnCount);
  for (let i = 0; i < clockwise.length; i += 1) {
    const p = clockwise[i];
    if (needBtn && i === clockwise.length - 1) {
      map.set(p.id, 'BTN');
    } else {
      map.set(p.id, seatLabels[i] ?? 'MP');
    }
  }

  return map;
}
