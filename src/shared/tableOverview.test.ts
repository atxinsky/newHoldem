import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getHandOverviewStats,
  PHASE_STAGE_LABELS,
  resolveSeatPositions,
} from './tableOverview';
import type { ClientPlayerView } from './types';

function makePlayer(
  id: string,
  overrides: Partial<ClientPlayerView> = {}
): ClientPlayerView {
  return {
    id,
    name: id,
    avatar: 'default',
    seatIndex: 0,
    chips: 1000,
    currentBet: 0,
    totalContributed: 0,
    folded: false,
    allIn: false,
    inHand: true,
    isBot: false,
    connected: true,
    cardCount: 2,
    holeCards: null,
    ...overrides,
  };
}

test('getHandOverviewStats reports seated count in waiting phase', () => {
  const stats = getHandOverviewStats({
    phase: 'waiting',
    pot: 0,
    players: [makePlayer('a', { inHand: false }), makePlayer('b', { inHand: false })],
  });
  assert.equal(stats.pot, 0);
  assert.equal(stats.remainingPlayers, 2);
  assert.equal(stats.totalPlayers, 2);
  assert.equal(stats.phaseLabel, '等待开局');
  assert.equal(stats.isActiveHand, false);
});

test('getHandOverviewStats excludes folded and sitting-out players during active streets', () => {
  const stats = getHandOverviewStats({
    phase: 'flop',
    pot: 240,
    players: [
      makePlayer('a', { inHand: true, folded: false }),
      makePlayer('b', { inHand: true, folded: true }),
      makePlayer('c', { inHand: true, folded: false }),
      makePlayer('d', { inHand: false, folded: false }),
    ],
  });
  assert.equal(stats.pot, 240);
  assert.equal(stats.remainingPlayers, 2);
  assert.equal(stats.totalPlayers, 4);
  assert.equal(stats.phaseLabel, '翻牌后');
  assert.equal(stats.isActiveHand, true);
});

test('PHASE_STAGE_LABELS maps preflop, flop, turn, river cleanly', () => {
  assert.equal(PHASE_STAGE_LABELS.preflop, '翻牌前');
  assert.equal(PHASE_STAGE_LABELS.flop, '翻牌后');
  assert.equal(PHASE_STAGE_LABELS.turn, '转牌');
  assert.equal(PHASE_STAGE_LABELS.river, '河牌');
  assert.equal(PHASE_STAGE_LABELS.showdown, '摊牌结算');
});

test('getHandOverviewStats separates previous street pot from current street bets during active play', () => {
  const stats = getHandOverviewStats({
    phase: 'turn',
    pot: 340,
    players: [
      makePlayer('a', { seatIndex: 0, inHand: true, currentBet: 100 }),
      makePlayer('b', { seatIndex: 1, inHand: true, currentBet: 100 }),
      makePlayer('c', { seatIndex: 2, inHand: true, folded: true, currentBet: 0 }),
    ],
  });
  assert.equal(stats.pot, 340);
  assert.equal(stats.currentStreetBets, 200);
  assert.equal(stats.previousStreetPot, 140);
  assert.equal(stats.currentBet, 100);

  const showdownStats = getHandOverviewStats({
    phase: 'showdown',
    pot: 340,
    players: [
      makePlayer('a', { seatIndex: 0, inHand: true, currentBet: 100 }),
      makePlayer('b', { seatIndex: 1, inHand: true, currentBet: 100 }),
    ],
  });
  assert.equal(showdownStats.currentStreetBets, 0);
  assert.equal(showdownStats.previousStreetPot, 340);
});

test('resolveSeatPositions labels heads-up, 6-max, and 9-max seats accurately', () => {
  const hu = resolveSeatPositions({
    players: [
      { id: 'p0', seatIndex: 0 },
      { id: 'p1', seatIndex: 1 },
    ],
    dealerSeatIndex: 0,
    smallBlindSeatIndex: 0,
    bigBlindSeatIndex: 1,
  });
  assert.equal(hu.get('p0'), 'BTN/SB');
  assert.equal(hu.get('p1'), 'BB');

  const sixMax = resolveSeatPositions({
    players: [0, 1, 2, 3, 4, 5].map((i) => ({ id: `p${i}`, seatIndex: i })),
    dealerSeatIndex: 0,
    smallBlindSeatIndex: 1,
    bigBlindSeatIndex: 2,
  });
  assert.equal(sixMax.get('p0'), 'BTN');
  assert.equal(sixMax.get('p1'), 'SB');
  assert.equal(sixMax.get('p2'), 'BB');
  assert.equal(sixMax.get('p3'), 'UTG');
  assert.equal(sixMax.get('p4'), 'HJ');
  assert.equal(sixMax.get('p5'), 'CO');
});
