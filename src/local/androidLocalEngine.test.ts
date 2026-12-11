import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClientTableView, ServerWsMessage, TableState } from '../shared/types';
import { applyPlayerAction, removePlayerFromTable, startNewHand } from '../shared/pokerEngine';
import { LocalClubHost } from './androidLocalEngine';

type HostInternals = {
  rooms: Map<string, { state: TableState }>;
  store: { leaderboard: import('../shared/types').LeaderboardEntry[] };
  broadcastRoomState: (ctx: unknown) => void;
  addSingleBot: (ctx: unknown) => { ok: boolean };
};

test('LocalClubHost pre-seeds SQUID8 & CLUB01 and plays full offline Squid Game hands with bots', async () => {
  const host = new LocalClubHost({ seedDefaultBots: true, botThinkMs: 10 });
  try {
    const summaries = host.getRoomSummaries();
    assert.ok(summaries.some((r) => r.roomId === 'SQUID8' && r.squidEnabled));
    assert.ok(summaries.some((r) => r.roomId === 'CLUB01'));

    const received: ServerWsMessage[] = [];
    let latestTable: ClientTableView | null = null;
    const conn = host.connect((msg) => {
      received.push(msg);
      if (msg.type === 'table_state') {
        latestTable = msg.state;
      }
    });

    await new Promise((r) => setTimeout(r, 20));
    conn.sendToServer({
      type: 'join_room',
      roomId: 'SQUID8',
      playerId: 'fold8_hero',
      playerName: 'Fold8玩家',
      avatar: 'spade',
    });

    assert.ok(latestTable !== null);
    const joinedTable = latestTable as ClientTableView;
    assert.equal(joinedTable.roomId, 'SQUID8');
    assert.equal(joinedTable.players.length, 6);
    assert.equal(joinedTable.squidGame.config.enabled, true);

    // Fill to 8 players for Fold8 unfolded table test
    conn.sendToServer({ type: 'fill_bots', targetCount: 8 });
    assert.equal((latestTable as ClientTableView).players.length, 8);

    // Start hand #1 and fold immediately so bots play out & award a squid
    conn.sendToServer({ type: 'start_hand' });
    assert.equal((latestTable as ClientTableView).handNumber, 1);

    // Wait briefly until either hero turn or showdown
    for (let i = 0; i < 80; i++) {
      const t = latestTable as ClientTableView;
      if (t.phase === 'showdown') break;
      if (t.currentTurnPlayerId === 'fold8_hero') {
        conn.sendToServer({ type: 'player_action', action: { type: 'fold' } });
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    const endTable = latestTable as ClientTableView;
    assert.equal(endTable.phase, 'showdown');
    assert.equal(endTable.squidGame.roundNumber, 1);
    assert.equal(
      endTable.squidGame.remainingSquids,
      endTable.squidGame.totalSquidsInRound - 1
    );

    // Verify local HTTP session-review works offline
    const revRes = await host.handleHttpRequest('/api/rooms/SQUID8/session-review', 'POST', {
      playerId: 'fold8_hero',
      bookmarkedHandNumbers: [],
    });
    assert.equal(revRes.status, 200);
    assert.equal((revRes.json as { ok: boolean }).ok, true);

    conn.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost preserves 50k stack and Squid participation across transient close(), while explicit leave_room exits cleanly', async () => {
  const host = new LocalClubHost({ seedDefaultBots: true, botThinkMs: 10 });
  try {
    let latestTable: ClientTableView | null = null;
    const conn1 = host.connect((msg) => {
      if (msg.type === 'table_state') latestTable = msg.state;
    });
    await new Promise((r) => setTimeout(r, 20));

    conn1.sendToServer({
      type: 'join_room',
      roomId: 'SQUID8',
      playerId: 'hero_50k',
      playerName: '大筹码玩家',
      avatar: 'crown',
    });

    // Simulate player having won up to 50,000 chips in the room
    const ctx = (host as unknown as HostInternals).rooms.get('SQUID8')!;
    const heroSeat = ctx.state.players.find((p) => p.id === 'hero_50k')!;
    heroSeat.chips = 50_000;

    conn1.sendToServer({ type: 'start_hand' });
    assert.equal(ctx.state.squidGame.activeParticipantIds.includes('hero_50k'), true);

    // Transient socket teardown (e.g. WebView backgrounding / visibility ping): must NOT kick player or wipe 50,000 chips
    conn1.close();
    const afterDisconnect = ctx.state.players.find((p) => p.id === 'hero_50k');
    assert.ok(afterDisconnect, 'Transient close must preserve seated player');
    assert.equal(afterDisconnect!.connected, false);
    assert.equal(afterDisconnect!.chips, 50_000);
    assert.equal(ctx.state.squidGame.activeParticipantIds.includes('hero_50k'), true);

    // Reconnect and finish the hand with hero winning
    const conn2 = host.connect((msg) => {
      if (msg.type === 'table_state') latestTable = msg.state;
    });
    await new Promise((r) => setTimeout(r, 20));
    conn2.sendToServer({
      type: 'join_room',
      roomId: 'SQUID8',
      playerId: 'hero_50k',
      playerName: '大筹码玩家',
      avatar: 'crown',
    });
    const reconnectedHero = ctx.state.players.find((p) => p.id === 'hero_50k')!;
    assert.equal(reconnectedHero.connected, true);
    assert.ok(reconnectedHero.chips >= 49_950);

    // Fold bots down or force hero to win hand 1 -> verify hero receives squid
    for (let i = 0; i < 80; i++) {
      if (ctx.state.phase === 'showdown') break;
      const turnId = ctx.state.currentTurnPlayerId;
      if (turnId === 'hero_50k') {
        conn2.sendToServer({
          type: 'player_action',
          action: { type: 'raise', amount: heroSeat.chips + heroSeat.currentBet },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    if (ctx.state.phase === 'showdown' && ctx.state.winners.some((w) => w.playerId === 'hero_50k')) {
      assert.equal(
        ctx.state.squidGame.playerSquids['hero_50k'],
        1,
        'Winning hero after reconnect must still earn their squid'
      );
    }

    // Explicit leave_room MUST remove the player cleanly
    conn2.sendToServer({ type: 'leave_room' });
    assert.equal(ctx.state.players.some((p) => p.id === 'hero_50k'), false);
    assert.ok(latestTable !== null);
    conn2.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost pauses autoNextHand when solo human has 0 chips and clamps deep-stack points loss', async () => {
  const host = new LocalClubHost({ seedDefaultBots: true, botThinkMs: 10 });
  try {
    let latestLeaderboard: import('../shared/types').LeaderboardEntry[] = [];
    const conn = host.connect((msg) => {
      if (msg.type === 'leaderboard_update') latestLeaderboard = msg.entries;
    });
    await new Promise((r) => setTimeout(r, 20));

    conn.sendToServer({
      type: 'join_room',
      roomId: 'CLUB01',
      playerId: 'busted_hero',
      playerName: '破产测试玩家',
      avatar: 'spade',
    });

    const internals = host as unknown as HostInternals;
    const ctx = internals.rooms.get('CLUB01')!;
    const hero = ctx.state.players.find((p) => p.id === 'busted_hero')!;
    const bot = ctx.state.players.find((p) => p.isBot)!;
    hero.chips = 0;
    hero.inHand = true;
    hero.totalContributed = 50_000;
    bot.inHand = true;
    ctx.state.phase = 'showdown';
    ctx.state.handNumber = 1;
    ctx.state.autoNextHandEnabled = true;
    ctx.state.nextHandAt = null;
    ctx.state.winners = [
      {
        playerId: bot.id,
        playerName: 'Bot',
        amount: 50_000,
        handName: '皇家同花顺',
        bestCards: [],
        netChange: 40_000,
      },
    ];

    internals.broadcastRoomState(ctx);
    assert.equal(
      ctx.state.nextHandAt,
      null,
      'Solo busted human must pause autoNextHand until rebuy so bots do not start Squid rounds without human'
    );

    await new Promise((r) => setTimeout(r, 20));
    const entry = latestLeaderboard.find((e) => e.playerName === '破产测试玩家');
    assert.ok(entry);
    assert.ok(
      entry!.points > 0,
      `Deep-stack cooler in bot practice must be clamped instead of zeroing points (got ${entry!.points})`
    );

    conn.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost restores saved short stacks below one big blind on rejoin', async () => {
  const host = new LocalClubHost({ seedDefaultBots: true, botThinkMs: 10 });
  try {
    const conn1 = host.connect(() => {});
    await new Promise((r) => setTimeout(r, 20));
    conn1.sendToServer({
      type: 'join_room',
      roomId: 'CLUB01',
      playerId: 'shorty',
      playerName: '短筹码玩家',
      avatar: 'spade',
    });
    const internals = host as unknown as HostInternals;
    const ctx = internals.rooms.get('CLUB01')!;
    const hero = ctx.state.players.find((p) => p.id === 'shorty')!;
    // 5 chips at a 10/20 table: save gate keeps it (>0), the old restore gate
    // (>= bigBlind) silently discarded it.
    hero.chips = 5;

    // Transient close persists the 5-chip stack; then the seat is lost (app restart
    // rebuilds rooms from config without players) while the saved stack survives.
    conn1.close();
    removePlayerFromTable(ctx.state, 'shorty');

    const conn2 = host.connect(() => {});
    await new Promise((r) => setTimeout(r, 20));
    conn2.sendToServer({
      type: 'join_room',
      roomId: 'CLUB01',
      playerId: 'shorty',
      playerName: '短筹码玩家',
      avatar: 'spade',
    });
    const reseated = ctx.state.players.find((p) => p.id === 'shorty');
    assert.ok(reseated, 'player must be re-seated');
    assert.equal(reseated!.chips, 5, 'saved short stack must be restored, not replaced by starting chips');
    conn2.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost turn watchdog auto check/folds an expired human turn and records AFK strikes', async () => {
  const host = new LocalClubHost({ seedDefaultBots: false, botThinkMs: 10 });
  try {
    const created = host.createRoom({
      roomId: 'WATCH1',
      tableName: '看门狗测试桌',
      smallBlind: 10,
      bigBlind: 20,
      startingChips: 2000,
      turnTimeoutSec: 30,
    });
    assert.equal(created.ok, true);
    const ctx = created.ctx;

    const conn = host.connect(() => {});
    await new Promise((r) => setTimeout(r, 20));
    conn.sendToServer({
      type: 'join_room',
      roomId: 'WATCH1',
      playerId: 'afk_hero',
      playerName: '挂机玩家',
      avatar: 'spade',
    });
    const internals = host as unknown as HostInternals;
    internals.addSingleBot(ctx);

    // Heads-up vs one bot; retry across hands until the human is on turn
    // (a bot folding its small blind can end a hand before the human acts).
    let heroOnTurn = false;
    for (let attempt = 0; attempt < 8 && !heroOnTurn; attempt++) {
      if (ctx.state.phase === 'waiting' || ctx.state.phase === 'showdown') {
        const started = startNewHand(ctx.state, Math.random, Date.now(), { stepAllIn: true });
        assert.equal(started.ok, true);
        internals.broadcastRoomState(ctx);
      }
      for (let i = 0; i < 150; i++) {
        if (ctx.state.currentTurnPlayerId === 'afk_hero') {
          heroOnTurn = true;
          break;
        }
        if (ctx.state.phase === 'showdown') break;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    assert.ok(heroOnTurn, 'hero must get a turn within a few heads-up hands');

    // Pull the deadline into the immediate past-ish future and re-arm the watchdog.
    ctx.state.turnDeadline = Date.now() + 50;
    internals.broadcastRoomState(ctx);

    let autoActed = false;
    for (let i = 0; i < 150; i++) {
      const hero = ctx.state.players.find((p) => p.id === 'afk_hero')!;
      if (
        hero.folded ||
        ctx.state.phase === 'showdown' ||
        ctx.state.currentTurnPlayerId !== 'afk_hero'
      ) {
        autoActed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(autoActed, 'watchdog must auto check/fold once turnDeadline expires');

    const strikes = (ctx as unknown as { consecutiveTimeouts: Map<string, number> })
      .consecutiveTimeouts.get('afk_hero');
    assert.equal(strikes, 1, 'expired human turn must record one AFK strike');
    conn.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost showdown recording feeds server-parity achievement inputs (big blind / split pot / short stack)', async () => {
  const host = new LocalClubHost({ seedDefaultBots: false, botThinkMs: 10 });
  try {
    const conn = host.connect(() => {});
    await new Promise((r) => setTimeout(r, 20));
    conn.sendToServer({
      type: 'join_room',
      roomId: 'CLUB01',
      playerId: 'ach_hero',
      playerName: '成就测试玩家',
      avatar: 'crown',
    });
    const internals = host as unknown as HostInternals;
    const ctx = internals.rooms.get('CLUB01')!;
    const hero = ctx.state.players.find((p) => p.id === 'ach_hero')!;

    // Fabricate a showdown: hero wins a split pot while seated at the big blind
    // with a short starting stack (< 10 BB).
    hero.inHand = true;
    hero.folded = false;
    hero.chips = 150;
    hero.totalContributed = 50;
    ctx.state.bigBlindSeatIndex = hero.seatIndex;
    ctx.state.phase = 'showdown';
    ctx.state.handNumber = 1;
    ctx.state.communityCards = [];
    ctx.state.winners = [
      {
        playerId: 'ach_hero',
        playerName: '成就测试玩家',
        amount: 100,
        handName: '高牌',
        bestCards: [],
        netChange: 50,
      },
      {
        playerId: 'other_bot',
        playerName: '对手',
        amount: 100,
        handName: '高牌',
        bestCards: [],
        netChange: 0,
      },
    ];

    internals.broadcastRoomState(ctx);
    await new Promise((r) => setTimeout(r, 20));

    const entry = internals.store.leaderboard.find((e) => e.playerName === '成就测试玩家');
    assert.ok(entry, 'leaderboard entry must be recorded for the showdown');
    const stats = entry!.stats as unknown as {
      bigBlindWins?: number;
      splitPots?: number;
      shortStackWins?: number;
    };
    assert.equal(stats.bigBlindWins, 1, 'isBigBlind must reach applyHandToAchievementStats');
    assert.equal(stats.splitPots, 1, 'wasSplitPot must reach applyHandToAchievementStats');
    assert.equal(
      stats.shortStackWins,
      1,
      'startingHandChips (150 + 50 - 100 = 100 < 10BB) must reach applyHandToAchievementStats'
    );
    conn.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost resets consecutiveTimeouts on normal action and pauses autoNext without kicking on 3 strikes', async () => {
  const host = new LocalClubHost({ seedDefaultBots: false, botThinkMs: 10 });
  try {
    const created = host.createRoom({
      roomId: 'WATCH2',
      tableName: '连续超时保底桌',
      smallBlind: 10,
      bigBlind: 20,
      startingChips: 2000,
      turnTimeoutSec: 30,
    });
    assert.equal(created.ok, true);
    const ctx = created.ctx;

    const errors: string[] = [];
    const conn = host.connect((msg) => {
      if (msg.type === 'error') errors.push(msg.message);
    });
    await new Promise((r) => setTimeout(r, 20));
    conn.sendToServer({
      type: 'join_room',
      roomId: 'WATCH2',
      playerId: 'hero_afk',
      playerName: '休眠玩家',
      avatar: 'crown',
    });
    const internals = host as unknown as HostInternals;
    internals.addSingleBot(ctx);
    const hero = ctx.state.players.find((p) => p.id === 'hero_afk')!;
    hero.chips = 50_000;

    const strikesMap = (ctx as unknown as { consecutiveTimeouts: Map<string, number> })
      .consecutiveTimeouts;

    // 1. Simulate 2 prior timeouts, then a normal player_action -> strikes MUST reset to 0
    strikesMap.set('hero_afk', 2);
    let heroOnTurn = false;
    for (let attempt = 0; attempt < 8 && !heroOnTurn; attempt++) {
      if (ctx.state.phase === 'waiting' || ctx.state.phase === 'showdown') {
        startNewHand(ctx.state, Math.random, Date.now(), { stepAllIn: true });
        internals.broadcastRoomState(ctx);
      }
      for (let i = 0; i < 150; i++) {
        if (ctx.state.currentTurnPlayerId === 'hero_afk') {
          heroOnTurn = true;
          break;
        }
        if (ctx.state.phase === 'showdown') break;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    assert.ok(heroOnTurn, 'hero must reach a decision turn');
    conn.sendToServer({ type: 'player_action', action: { type: 'fold' } });
    assert.equal(strikesMap.get('hero_afk'), 0, 'normal player_action must reset consecutiveTimeouts');

    // 2. Simulate 3rd consecutive timeout -> pauses autoNextHand while preserving 50k chips & seat
    strikesMap.set('hero_afk', 2);
    ctx.state.autoNextHandEnabled = true;
    heroOnTurn = false;
    for (let attempt = 0; attempt < 8 && !heroOnTurn; attempt++) {
      if (ctx.state.phase === 'waiting' || ctx.state.phase === 'showdown') {
        startNewHand(ctx.state, Math.random, Date.now(), { stepAllIn: true });
        internals.broadcastRoomState(ctx);
      }
      for (let i = 0; i < 150; i++) {
        if (ctx.state.currentTurnPlayerId === 'hero_afk') {
          heroOnTurn = true;
          break;
        }
        if (ctx.state.phase === 'showdown') break;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    assert.ok(heroOnTurn, 'hero must reach a second decision turn');
    const chipsBeforeTimeout = hero.chips;
    ctx.state.turnDeadline = Date.now() + 40;
    internals.broadcastRoomState(ctx);

    for (let i = 0; i < 150; i++) {
      if (!ctx.state.autoNextHandEnabled) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(Boolean(ctx.state.autoNextHandEnabled), false, '3rd strike must pause autoNextHand');
    assert.equal(ctx.state.nextHandAt, null);
    assert.ok(
      ctx.state.players.some((p) => p.id === 'hero_afk'),
      'offline hero must remain seated with chips intact'
    );
    assert.ok(hero.chips >= chipsBeforeTimeout - 20 && hero.chips > 49_000);
    assert.ok(errors.some((e) => e.includes('暂停自动开局')));
    conn.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('LocalClubHost supports toggle_pause & toggle_reveal_bots across live play and showdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new LocalClubHost({ seedDefaultBots: true, botThinkMs: 15 });
  try {
    let latestTable: ClientTableView | null = null;
    const conn = host.connect((msg) => {
      if (msg.type === 'table_state') latestTable = msg.state;
    });
    t.mock.timers.tick(20);

    conn.sendToServer({
      type: 'join_room',
      roomId: 'CLUB01',
      playerId: 'pause_hero',
      playerName: '暂停测试者',
      avatar: 'spade',
    });

    const internals = host as unknown as HostInternals;
    const ctx = internals.rooms.get('CLUB01')!;
    conn.sendToServer({ type: 'start_hand' });
    assert.equal(ctx.state.isPaused, false);

    // Pause right away mid-hand -> bot actions and turnDeadline must freeze
    conn.sendToServer({ type: 'toggle_pause', paused: true });
    assert.ok(latestTable!.isPaused === true);
    assert.equal(latestTable!.turnDeadline, null);
    const snapshotTurn = ctx.state.currentTurnPlayerId;
    const snapshotActions = ctx.state.currentHandActions.length;

    t.mock.timers.tick(80);
    assert.equal(ctx.state.currentTurnPlayerId, snapshotTurn, 'Bot must not act while paused');
    assert.equal(ctx.state.currentHandActions.length, snapshotActions);
    assert.ok((latestTable!.analytics.currentHandActions?.length ?? 0) >= 2);

    // Resume and fold to showdown -> verify bot cards reveal after hand end and can be toggled off
    conn.sendToServer({ type: 'toggle_pause', paused: false });
    assert.equal(latestTable!.isPaused, false);

    for (let i = 0; i < 80; i++) {
      if (ctx.state.phase === 'showdown') break;
      if (ctx.state.currentTurnPlayerId === 'pause_hero') {
        conn.sendToServer({ type: 'player_action', action: { type: 'fold' } });
      }
      t.mock.timers.tick(ctx.state.allInRunout ? 1250 : 15);
    }
    assert.equal(ctx.state.phase, 'showdown');
    const botsAtEnd = latestTable!.players.filter((p) => p.isBot && p.inHand);
    assert.ok(botsAtEnd.length >= 1);
    assert.ok(
      botsAtEnd.every((b) => b.holeCards && b.holeCards.length === 2),
      'Default revealBotsOnShowdown=true must expose all AI bots hole cards after hand end'
    );

    // Check /hand-review shows folded/unrevealed bot cards when revealBotsOnShowdown=true
    const revOn = await host.handleHttpRequest('/api/rooms/CLUB01/hand-review', 'POST', {
      playerId: 'pause_hero',
    });
    assert.equal(revOn.status, 200);
    const reportOn = (revOn.json as { report: { showdownOpponents: Array<{ id: string }> } }).report;
    assert.ok(reportOn.showdownOpponents.length >= 1);

    // Toggle reveal off -> non-showdown/folded bot cards hide cleanly in table & /hand-review
    conn.sendToServer({ type: 'toggle_reveal_bots', enabled: false });
    assert.equal(latestTable!.revealBotsOnShowdown, false);
    const botsAfterOff = latestTable!.players.filter((p) => p.isBot && p.folded);
    for (const fb of botsAfterOff) {
      assert.equal(fb.holeCards, null);
    }
    const revOff = await host.handleHttpRequest('/api/rooms/CLUB01/hand-review', 'POST', {
      playerId: 'pause_hero',
    });
    assert.equal(revOff.status, 200);
    const reportOff = (revOff.json as { report: { showdownOpponents: Array<{ id: string }> } }).report;
    for (const fb of botsAfterOff) {
      assert.equal(
        reportOff.showdownOpponents.some((o) => o.id === fb.id),
        false
      );
    }

    conn.close();
  } finally {
    host.disposeAllTimers();
  }
});

test('freezeout preserves stacks after leaving, switching rooms, and restarting at zero', () => {
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
  });
  let host = new LocalClubHost({ seedDefaultBots: false });
  const join = (client: ReturnType<LocalClubHost['connect']>, id: string, roomId = 'NO_REBUY') =>
    client.sendToServer({ type: 'join_room', roomId, playerId: id, playerName: id });

  try {
    const room = host.createRoom({
      roomId: 'NO_REBUY', allowRebuy: false, smallBlind: 10, bigBlind: 20, startingChips: 2000,
    });
    assert.ok(room.ok);
    const a = host.connect(() => {});
    const b = host.connect(() => {});
    join(a, 'a');
    join(b, 'b');
    a.sendToServer({ type: 'toggle_auto_next', enabled: false });
    a.sendToServer({ type: 'start_hand' });
    const { state } = room.ctx;
    const currentId = state.currentTurnPlayerId!;
    const actor = currentId === 'a' ? a : b;
    const stack = () => state.players.find((p) => p.id === currentId)!.chips;
    actor.sendToServer({ type: 'player_action', action: { type: 'fold' } });
    assert.equal(stack(), 1990);
    actor.sendToServer({ type: 'leave_room' });
    join(actor, currentId);
    assert.equal(stack(), 1990);
    join(actor, currentId, 'CLUB01');
    join(actor, currentId);
    assert.equal(stack(), 1990);

    state.players.find((p) => p.id === currentId)!.chips = 0;
    actor.sendToServer({ type: 'leave_room' });
    host.disposeAllTimers();
    host = new LocalClubHost({ seedDefaultBots: false });
    let restored: ClientTableView | undefined;
    const afterRestart = host.connect((msg) => {
      if (msg.type === 'table_state') restored = msg.state;
    });
    join(afterRestart, currentId);
    assert.equal(restored?.allowRebuy, false);
    assert.equal(restored?.players.find((p) => p.id === currentId)?.chips, 0);
  } finally {
    host.disposeAllTimers();
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('freezeout persists mid-hand human stack changes immediately without rewriting unchanged bot turns', () => {
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string, string>();
  let writeCount = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writeCount += 1;
        data.set(key, value);
      },
    },
  });
  let host = new LocalClubHost({ seedDefaultBots: false });
  try {
    const room = host.createRoom({
      roomId: 'FRZ_MID',
      allowRebuy: false,
      smallBlind: 10,
      bigBlind: 20,
      startingChips: 2000,
    });
    if (!room.ok) throw new Error('Expected room creation to succeed');
    const roomCtx = room.ctx;
    const conn = host.connect(() => {});
    conn.sendToServer({ type: 'join_room', roomId: 'FRZ_MID', playerId: 'hero', playerName: 'Hero' });
    conn.sendToServer({ type: 'add_bot' });
    conn.sendToServer({ type: 'start_hand' });

    const { state } = roomCtx;
    const heroSeat = state.players.find((p) => p.id === 'hero')!;
    const botSeat = state.players.find((p) => p.isBot)!;
    const savedBefore = JSON.parse(data.get('velvet_local_android_state_v1')!).savedHumanChipsByRoom.FRZ_MID.hero;
    assert.equal(savedBefore, heroSeat.chips);

    // If bot acts first, check or call so we deterministically verify an unchanged bot turn
    // does not rewrite storage, and then verify hero's raise immediately persists the lower stack.
    if (state.currentTurnPlayerId === botSeat.id) {
      const writesBeforeBot = writeCount;
      applyPlayerAction(state, botSeat.id, { type: 'call' });
      (host as unknown as HostInternals).broadcastRoomState(roomCtx);
      const phaseAfterBot: string = state.phase;
      if (phaseAfterBot !== 'waiting' && phaseAfterBot !== 'showdown') {
        assert.equal(writeCount, writesBeforeBot);
      }
    }

    if (state.currentTurnPlayerId === 'hero') {
      conn.sendToServer({ type: 'player_action', action: { type: 'raise', amount: 100 } });
      const savedAfterBet = JSON.parse(data.get('velvet_local_android_state_v1')!).savedHumanChipsByRoom.FRZ_MID.hero;
      assert.equal(savedAfterBet, heroSeat.chips);
    }

    if (state.phase !== 'waiting' && state.phase !== 'showdown' && state.currentTurnPlayerId === botSeat.id) {
      const writesBeforeBot = writeCount;
      applyPlayerAction(state, botSeat.id, { type: 'call' });
      (host as unknown as HostInternals).broadcastRoomState(roomCtx);
      const phaseAfterBot: string = state.phase;
      if (phaseAfterBot !== 'waiting' && phaseAfterBot !== 'showdown') {
        assert.equal(writeCount, writesBeforeBot);
      }
      const savedStill = JSON.parse(data.get('velvet_local_android_state_v1')!).savedHumanChipsByRoom.FRZ_MID.hero;
      assert.equal(savedStill, heroSeat.chips);
    }
  } finally {
    host.disposeAllTimers();
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
