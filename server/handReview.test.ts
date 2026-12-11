import test from 'node:test';
import assert from 'node:assert/strict';
import { generateHandReview } from './handReview';
import { SessionOpponentProfiler } from './opponentProfiler';
import {
  addPlayerToTable,
  applyPlayerAction,
  createTableState,
  startNewHand,
} from '../src/shared/pokerEngine';

test('generateHandReview produces objective street evidence, verdicts, lessons, teaching, and profiler linkage', () => {
  const profiler = new SessionOpponentProfiler();
  const table = createTableState('REV_TEST', 10, 20, 2000);
  addPlayerToTable(table, { id: 'hero', name: '林深', chips: 2000 });
  addPlayerToTable(table, { id: 'bot1', name: '陈默', chips: 2000, isBot: true });

  const act = (actorId: string, action: { type: 'fold' | 'check' | 'call' | 'raise'; amount?: number }) => {
    profiler.observeAction(table, actorId, action);
    const res = applyPlayerAction(table, actorId, action, Date.now());
    assert.equal(res.ok, true, `Action failed: ${res.error}`);
  };

  // Play 3 hands so profiler builds live session reads on both Hero and Bot
  for (let h = 0; h < 3; h++) {
    startNewHand(table, () => 0.4 + h * 0.05, 1000 + h * 200);
    const hero = table.players.find((p) => p.id === 'hero')!;
    const bot = table.players.find((p) => p.id === 'bot1')!;

    if (h < 2) {
      // Establish a calling-station read on hero in this session
      const firstId = table.currentTurnPlayerId!;
      const secondId = firstId === 'hero' ? 'bot1' : 'hero';
      if (firstId === 'hero') {
        act('hero', { type: 'call' });
        act('bot1', { type: 'raise', amount: 60 });
        act('hero', { type: 'call' });
      } else {
        act('bot1', { type: 'raise', amount: 60 });
        act('hero', { type: 'call' });
      }
      // Flop bet + call
      const flopFirst = table.currentTurnPlayerId!;
      const flopSecond = flopFirst === 'hero' ? 'bot1' : 'hero';
      if (flopFirst === 'bot1') {
        act('bot1', { type: 'raise', amount: 60 });
        act('hero', { type: 'call' });
      } else {
        act('hero', { type: 'check' });
        act('bot1', { type: 'raise', amount: 60 });
        act('hero', { type: 'call' });
      }
      // Turn & river check down
      for (let st = 0; st < 2; st++) {
        if (table.phase === 'showdown') break;
        const a = table.currentTurnPlayerId!;
        const b = a === 'hero' ? 'bot1' : 'hero';
        act(a, { type: 'check' });
        act(b, { type: 'check' });
      }
      profiler.observeHandEnd(table);
    } else {
      // Hand 3: Hero holds AA, raises preflop, bets top set on flop, wins showdown
      hero.holeCards = [
        { suit: 'spades', rank: 14 },
        { suit: 'hearts', rank: 14 },
      ];
      bot.holeCards = [
        { suit: 'clubs', rank: 13 },
        { suit: 'diamonds', rank: 12 },
      ];
      const first = table.currentTurnPlayerId!;
      if (first === 'hero') {
        act('hero', { type: 'raise', amount: 60 });
        act('bot1', { type: 'call' });
      } else {
        act('bot1', { type: 'call' });
        act('hero', { type: 'raise', amount: 60 });
        act('bot1', { type: 'call' });
      }
      table.communityCards = [
        { suit: 'diamonds', rank: 14 },
        { suit: 'clubs', rank: 8 },
        { suit: 'hearts', rank: 3 },
      ];
      const flopActor = table.currentTurnPlayerId!;
      if (flopActor === 'hero') {
        act('hero', { type: 'raise', amount: 80 });
        act('bot1', { type: 'call' });
      } else {
        act('bot1', { type: 'check' });
        act('hero', { type: 'raise', amount: 80 });
        act('bot1', { type: 'call' });
      }
      // Turn & river check/bet to showdown
      const turnActor = table.currentTurnPlayerId!;
      if (turnActor === 'bot1') {
        act('bot1', { type: 'check' });
        act('hero', { type: 'raise', amount: 140 });
        act('bot1', { type: 'call' });
      } else {
        act('hero', { type: 'raise', amount: 140 });
        act('bot1', { type: 'call' });
      }
      if (table.phase === 'river') {
        const r1 = table.currentTurnPlayerId!;
        const r2 = r1 === 'hero' ? 'bot1' : 'hero';
        act(r1, { type: 'check' });
        act(r2, { type: 'check' });
      }
      profiler.observeHandEnd(table);
    }
  }

  assert.equal(table.phase, 'showdown');
  const latestRecord = table.handHistory[table.handHistory.length - 1];
  assert.ok(latestRecord);

  const report = generateHandReview({
    record: latestRecord,
    heroId: 'hero',
    startingChips: table.startingChips,
    profiler,
  });

  assert.ok(report);
  assert.equal(report.outcome, 'win');
  assert.equal(report.canonicalHand, 'AA');
  assert.ok(report.streets.length >= 2);
  assert.ok(report.streets[0].heroDecisions.length >= 1);
  assert.ok(report.streets[0].heroDecisions[0].evidence.preflopMix !== null);
  assert.ok(report.strengthsFound.length >= 1);
  assert.ok(report.lessonsLearned.length >= 1);
  assert.ok(report.teaching.topic.length > 0 && report.teaching.formulaOrRule.length > 0);
  assert.ok(report.sessionProfileContext);
  assert.ok(report.sessionProfileContext.heroTableImage !== null);
  assert.ok(report.sessionProfileContext.opponentReads.length >= 1);
});

test('generateHandReview flags poor preflop call with 72o facing large raise as mistake or inaccuracy', () => {
  const table = createTableState('REV_MISTAKE', 10, 20, 2000);
  addPlayerToTable(table, { id: 'hero', name: 'Hero', chips: 2000 });
  addPlayerToTable(table, { id: 'bot1', name: '陈默', chips: 2000, isBot: true });
  startNewHand(table, () => 0.4, 1000);

  const hero = table.players.find((p) => p.id === 'hero')!;
  const bot = table.players.find((p) => p.id === 'bot1')!;
  hero.holeCards = [
    { suit: 'clubs', rank: 7 },
    { suit: 'diamonds', rank: 2 },
  ];
  bot.holeCards = [
    { suit: 'spades', rank: 14 },
    { suit: 'hearts', rank: 13 },
  ];

  // Hero limps 72o, bot raises big to 140, hero calls, then folds on flop
  applyPlayerAction(table, 'hero', { type: 'call' }, 1050);
  applyPlayerAction(table, 'bot1', { type: 'raise', amount: 140 }, 1100);
  applyPlayerAction(table, 'hero', { type: 'call' }, 1150);
  applyPlayerAction(table, 'bot1', { type: 'raise', amount: 200 }, 1200);
  applyPlayerAction(table, 'hero', { type: 'fold' }, 1250);

  const latestRecord = table.handHistory[table.handHistory.length - 1];
  const report = generateHandReview({
    record: latestRecord,
    heroId: 'hero',
    startingChips: 2000,
  });

  assert.ok(report);
  assert.equal(report.outcome, 'loss');
  assert.equal(report.canonicalHand, '72o');
  const preflopDecisions = report.streets[0].heroDecisions;
  assert.ok(
    preflopDecisions.some((d) => d.verdict === 'mistake' || d.verdict === 'inaccuracy'),
    `Expected mistake/inaccuracy for calling large raise with 72o, got ${preflopDecisions.map((d) => d.verdict).join(',')}`
  );
  assert.ok(report.lessonsLearned.length >= 1);
  assert.ok(report.teaching.topic.length > 0);
});

test('generateHandReview preserves check-through streets, fold decisions, and player positions (Issue #11)', () => {
  const table = createTableState('REV_CHECK_FOLD', 10, 20, 2000);
  addPlayerToTable(table, { id: 'hero', name: 'Hero', chips: 2000 });
  addPlayerToTable(table, { id: 'bot1', name: '陈默', chips: 2000, isBot: true });
  addPlayerToTable(table, { id: 'bot2', name: '林澈', chips: 2000, isBot: true });
  startNewHand(table, () => 0.35, 1000);

  // Everyone checks/calls preflop to reach flop, then checks flop and turn, hero folds river
  const actAll = (fn: (id: string) => { type: 'fold' | 'check' | 'call' | 'raise'; amount?: number }) => {
    let guard = 0;
    while (table.currentTurnPlayerId && guard++ < 40) {
      const id = table.currentTurnPlayerId;
      const res = applyPlayerAction(table, id, fn(id), 1000 + guard * 50);
      assert.equal(res.ok, true, `Action failed for ${id}: ${res.error}`);
    }
  };

  actAll((id) => {
    if (table.phase === 'preflop') {
      const p = table.players.find((x) => x.id === id)!;
      return p.currentBet < table.currentBet ? { type: 'call' } : { type: 'check' };
    }
    if (table.phase === 'flop' || table.phase === 'turn') {
      return { type: 'check' };
    }
    // River: first non-hero bets 40, hero folds, other calls or folds
    if (id === 'hero') {
      return table.currentBet > 0 ? { type: 'fold' } : { type: 'check' };
    }
    if (table.currentBet === 0) {
      return { type: 'raise', amount: 40 };
    }
    return { type: 'fold' };
  });

  assert.equal(table.phase, 'showdown');
  const record = table.handHistory[table.handHistory.length - 1];
  const report = generateHandReview({ record, heroId: 'hero', startingChips: 2000 });
  assert.ok(report);

  // All 4 streets including check-only flop & turn and hero-fold river MUST be present!
  assert.deepEqual(
    report.streets.map((s) => s.street),
    ['preflop', 'flop', 'turn', 'river']
  );
  const flopStreet = report.streets.find((s) => s.street === 'flop')!;
  const turnStreet = report.streets.find((s) => s.street === 'turn')!;
  const riverStreet = report.streets.find((s) => s.street === 'river')!;
  assert.ok(flopStreet.heroDecisions.some((d) => d.actualActionType === 'check'));
  assert.ok(turnStreet.heroDecisions.some((d) => d.actualActionType === 'check'));
  assert.ok(riverStreet.heroDecisions.some((d) => d.actualActionType === 'fold'));

  // Every event & participant carries position tags
  assert.ok(report.participants && report.participants.length === 3);
  assert.ok(flopStreet.events.every((e) => typeof e.actorPosition === 'string' && e.actorPosition.length > 0));
});

test('generateHandReview recognizes postflop nut flush draw semi-bluff rather than penalizing raw equity', () => {
  const table = createTableState('REV_DRAW', 10, 20, 2000);
  addPlayerToTable(table, { id: 'hero', name: 'Hero', chips: 2000 });
  addPlayerToTable(table, { id: 'bot1', name: '陈默', chips: 2000, isBot: true });
  startNewHand(table, () => 0.4, 1000);

  const hero = table.players.find((p) => p.id === 'hero')!;
  const bot = table.players.find((p) => p.id === 'bot1')!;
  hero.holeCards = [
    { suit: 'spades', rank: 14 },
    { suit: 'spades', rank: 5 },
  ];
  bot.holeCards = [
    { suit: 'hearts', rank: 13 },
    { suit: 'diamonds', rank: 11 },
  ];

  // Hero opens preflop, bot calls
  if (table.currentTurnPlayerId === 'hero') {
    applyPlayerAction(table, 'hero', { type: 'raise', amount: 60 }, 1050);
    applyPlayerAction(table, 'bot1', { type: 'call' }, 1100);
  } else {
    applyPlayerAction(table, 'bot1', { type: 'call' }, 1050);
    applyPlayerAction(table, 'hero', { type: 'raise', amount: 60 }, 1100);
    applyPlayerAction(table, 'bot1', { type: 'call' }, 1150);
  }

  // Force two-spade K-8-2 flop -> Hero holds Nut Flush Draw (As5s)
  table.communityCards = [
    { suit: 'spades', rank: 13 },
    { suit: 'spades', rank: 8 },
    { suit: 'diamonds', rank: 2 },
  ];
  if (table.currentTurnPlayerId === 'bot1') {
    applyPlayerAction(table, 'bot1', { type: 'check' }, 1200);
  }
  applyPlayerAction(table, 'hero', { type: 'raise', amount: 80 }, 1250);
  applyPlayerAction(table, 'bot1', { type: 'fold' }, 1300);

  const record = table.handHistory[table.handHistory.length - 1];
  const report = generateHandReview({ record, heroId: 'hero', startingChips: 2000 });
  assert.ok(report);
  const flopDec = report.streets.find((s) => s.street === 'flop')?.heroDecisions[0];
  assert.ok(flopDec);
  assert.match(flopDec.evidence.drawLabel ?? '', /坚果同花听牌/);
  assert.equal(flopDec.verdict, 'optimal');
  assert.match(flopDec.analysis, /半诈唬/);
});

test('generateHandReview shows folded AI bot hole cards in showdownOpponents while keeping unrevealed humans hidden', () => {
  const table = createTableState('REV_BOT_REVEAL', 10, 20, 2000);
  addPlayerToTable(table, { id: 'hero', name: 'Hero', chips: 2000, isBot: false });
  addPlayerToTable(table, { id: 'other_human', name: 'OtherHuman', chips: 2000, isBot: false });
  addPlayerToTable(table, { id: 'bot1', name: '陈默', chips: 2000, isBot: true });
  startNewHand(table, () => 0.4, 1_000);

  // Set deterministic cards and fold both other_human & bot1 so Hero wins preflop
  table.players.find((p) => p.id === 'bot1')!.holeCards = [
    { suit: 'hearts', rank: 13 },
    { suit: 'clubs', rank: 12 },
  ];
  table.players.find((p) => p.id === 'other_human')!.holeCards = [
    { suit: 'spades', rank: 7 },
    { suit: 'diamonds', rank: 2 },
  ];

  while (table.phase !== 'showdown' && table.currentTurnPlayerId) {
    const actor = table.currentTurnPlayerId;
    if (actor === 'hero') {
      applyPlayerAction(table, actor, { type: 'raise', amount: 60 }, 1100);
    } else {
      applyPlayerAction(table, actor, { type: 'fold' }, 1150);
    }
  }
  assert.equal(table.phase, 'showdown');

  const rawRecord = table.handHistory[table.handHistory.length - 1];
  const report = generateHandReview({ record: rawRecord, heroId: 'hero', startingChips: 2000 });
  assert.ok(report);
  const botOpp = report.showdownOpponents.find((o) => o.id === 'bot1');
  assert.ok(botOpp, 'Folded AI bot cards must be visible in HandReview showdownOpponents');
  assert.match(botOpp!.handName, /弃牌底牌/);
  assert.equal(
    report.showdownOpponents.some((o) => o.id === 'other_human'),
    false,
    'Unrevealed human opponent cards must never leak in HandReview'
  );
});
