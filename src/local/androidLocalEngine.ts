import { chooseBotAction } from '../../server/botAi';
import {
  buildBotChatMessages,
  DEEPSEEK_CHAT_ENDPOINT,
  DEFAULT_DEEPSEEK_MODEL,
  sanitizeBotReply,
  selectRespondingBot,
  type BotChatTrigger,
} from '../../server/botChat';
import { generateHandReview } from '../../server/handReview';
import { SessionOpponentProfiler } from '../../server/opponentProfiler';
import {
  applyHandToAchievementStats,
  createEmptyAchievementStats,
  mergeAchievementDates,
  sanitizeAchievementDates,
  sanitizeAchievementIds,
  sanitizeEquippedAchievement,
  type AchievementDatesMap,
  type AchievementId,
  type PlayerAchievementStats,
} from '../shared/achievements';
import { sanitizeAvatar } from '../shared/avatarUtils';
import {
  appendChatHistory,
  MAX_CHAT_HISTORY,
  NUDGE_PHRASES,
  sanitizeChatText,
} from '../shared/chatUtils';
import { evaluateBestHand } from '../shared/handEvaluator';
import {
  buildBotInitialStats,
  computePlayerLevel,
  getBotClubPreset,
} from '../shared/playerProfile';
import {
  addPlayerToTable,
  advanceAllInRunoutStep,
  applyPlayerAction,
  AUTO_NEXT_HAND_DELAY_MS,
  canStartHand,
  createTableState,
  DEFAULT_BIG_BLIND,
  DEFAULT_SMALL_BLIND,
  rebuyPlayerChips,
  removePlayerFromTable,
  resolveNextHandSeats,
  resolveNextHandStarter,
  revealPlayerCards,
  sanitizeTableForPlayer,
  setTablePaused,
  STARTING_CHIPS,
  startNewHand,
  updateTableBlindSettings,
} from '../shared/pokerEngine';
import { buildSessionReviewSummary } from '../shared/sessionReview';
import { updateTableSquidConfig } from '../shared/squidGame';
import type {
  BotChatStatus,
  ChatMessage,
  ClientWsMessage,
  LeaderboardEntry,
  RoomSummary,
  ServerWsMessage,
  SquidGameConfig,
  SquidSettlementRecord,
  TableState,
} from '../shared/types';

const STORAGE_KEY = 'velvet_local_android_state_v1';
const BOT_NAMES = ['陈默', '林澈', '周屿', '苏砚', '陆沉', '沈舟', '顾言', '许嘉'];
// Mirrors server.ts: auto-fold/check on turnDeadline expiry, auto-remove after strikes.
const AFK_MAX_CONSECUTIVE_TIMEOUTS = 3;

interface PersistedCustomRoomConfig {
  tableName: string;
  smallBlind: number;
  bigBlind: number;
  startingChips: number;
  turnTimeoutSec: number;
  allowRebuy: boolean;
  squidConfig: SquidGameConfig;
}

interface PersistedLocalStore {
  leaderboard: LeaderboardEntry[];
  squidHistoryByRoom: Record<string, SquidSettlementRecord[]>;
  savedHumanChipsByRoom?: Record<string, Record<string, number>>;
  savedCustomRooms?: Record<string, PersistedCustomRoomConfig>;
  savedRevealBotsByRoom?: Record<string, boolean>;
}

interface LocalRoomContext {
  tableName: string;
  createdAt: number;
  isDefault: boolean;
  state: TableState;
  chatHistory: ChatMessage[];
  opponentProfiler: SessionOpponentProfiler;
  botStats: Map<
    string,
    {
      stats: PlayerAchievementStats;
      achievements: AchievementId[];
      achievementDates: AchievementDatesMap;
    }
  >;
  botTimer: ReturnType<typeof setTimeout> | null;
  allInTimer: ReturnType<typeof setTimeout> | null;
  autoNextTimer: ReturnType<typeof setTimeout> | null;
  turnTimer: ReturnType<typeof setTimeout> | null;
  consecutiveTimeouts: Map<string, number>;
  botChatEnabled: boolean;
  deepseekApiKey: string | null;
  lastBotChatAt: number;
  lastBotChatSpeakerId: string | null;
  handRecordedForHandNumber: number;
}

export interface LocalClientConnection {
  sendToServer: (msg: ClientWsMessage) => void;
  close: () => void;
}

function safeReadStore(): PersistedLocalStore {
  try {
    if (typeof localStorage === 'undefined') {
      return {
        leaderboard: [],
        squidHistoryByRoom: {},
        savedHumanChipsByRoom: {},
        savedCustomRooms: {},
        savedRevealBotsByRoom: {},
      };
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        leaderboard: [],
        squidHistoryByRoom: {},
        savedHumanChipsByRoom: {},
        savedCustomRooms: {},
        savedRevealBotsByRoom: {},
      };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedLocalStore>;
    return {
      leaderboard: Array.isArray(parsed.leaderboard) ? parsed.leaderboard : [],
      squidHistoryByRoom:
        parsed.squidHistoryByRoom && typeof parsed.squidHistoryByRoom === 'object'
          ? parsed.squidHistoryByRoom
          : {},
      savedHumanChipsByRoom:
        parsed.savedHumanChipsByRoom && typeof parsed.savedHumanChipsByRoom === 'object'
          ? parsed.savedHumanChipsByRoom
          : {},
      savedCustomRooms:
        parsed.savedCustomRooms && typeof parsed.savedCustomRooms === 'object'
          ? parsed.savedCustomRooms
          : {},
      savedRevealBotsByRoom:
        parsed.savedRevealBotsByRoom && typeof parsed.savedRevealBotsByRoom === 'object'
          ? parsed.savedRevealBotsByRoom
          : {},
    };
  } catch {
    return {
      leaderboard: [],
      squidHistoryByRoom: {},
      savedHumanChipsByRoom: {},
      savedCustomRooms: {},
      savedRevealBotsByRoom: {},
    };
  }
}

function computeLocalNormalizedPointsDelta(params: {
  netChips: number;
  bigBlind: number;
  won: boolean;
  isPracticeWithBots: boolean;
}): number {
  const bb = Math.max(1, params.bigBlind);
  const netBB = params.netChips / bb;
  const clampedBB = Math.max(-100, Math.min(100, netBB));
  const modeWeight = params.isPracticeWithBots ? 0.35 : 1.0;
  const winBonus = params.won ? (params.isPracticeWithBots ? 8 : 20) : 0;
  return Math.round(clampedBB * 10 * modeWeight + winBonus);
}

function safeWriteStore(store: PersistedLocalStore): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors
  }
}

function normalizeRoomId(raw?: string): string {
  const cleaned = (raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 12);
  return cleaned;
}

function generateRoomId(existing: Map<string, LocalRoomContext>): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return existing.has(code) ? generateRoomId(existing) : code;
}

/**
 * 100% offline in-process Velvet Hold'em club host for Android / Samsung Galaxy Z Fold8 APK.
 * Reuses the exact pokerEngine, Squid Game engine, GTO/RNR Bot AI, and Hand Review modules.
 */
export class LocalClubHost {
  private readonly rooms = new Map<string, LocalRoomContext>();
  private readonly connections = new Map<
    string,
    {
      roomId: string | null;
      playerId: string | null;
      emit: (msg: ServerWsMessage) => void;
    }
  >();
  private store: PersistedLocalStore;
  private connSeq = 0;
  private readonly botThinkMsOverride?: number;

  constructor(options: { seedDefaultBots?: boolean; botThinkMs?: number } = {}) {
    this.botThinkMsOverride = options.botThinkMs;
    this.store = safeReadStore();
    this.ensureDefaultRooms(options.seedDefaultBots !== false);
    this.restoreSavedCustomRooms();
  }

  private restoreSavedCustomRooms(): void {
    const savedRooms = this.store.savedCustomRooms;
    if (!savedRooms || typeof savedRooms !== 'object') return;
    for (const [roomId, cfg] of Object.entries(savedRooms)) {
      const cleanId = normalizeRoomId(roomId);
      if (!cleanId || cleanId === 'CLUB01' || cleanId === 'SQUID8' || this.rooms.has(cleanId)) {
        continue;
      }
      if (!cfg || typeof cfg !== 'object') continue;
      this.createRoom({
        roomId: cleanId,
        tableName: cfg.tableName,
        smallBlind: cfg.smallBlind,
        bigBlind: cfg.bigBlind,
        startingChips: cfg.startingChips,
        turnTimeoutSec: cfg.turnTimeoutSec,
        allowRebuy: cfg.allowRebuy,
        squidConfig: cfg.squidConfig,
      });
    }
  }

  private syncRoomSnapshotToStore(ctx: LocalRoomContext): void {
    if (!this.store.savedHumanChipsByRoom) {
      this.store.savedHumanChipsByRoom = {};
    }
    const roomId = ctx.state.roomId;
    const roomChips = { ...(this.store.savedHumanChipsByRoom[roomId] ?? {}) };
    for (const p of ctx.state.players) {
      if (p.isBot) continue;
      if (Number.isFinite(p.chips) && (p.chips > 0 || !ctx.state.allowRebuy)) {
        roomChips[p.id] = Math.max(0, Math.floor(p.chips));
      } else {
        delete roomChips[p.id];
      }
    }
    if (Object.keys(roomChips).length > 0) {
      this.store.savedHumanChipsByRoom[roomId] = roomChips;
    } else {
      delete this.store.savedHumanChipsByRoom[roomId];
    }

    if (!ctx.isDefault) {
      if (!this.store.savedCustomRooms) {
        this.store.savedCustomRooms = {};
      }
      this.store.savedCustomRooms[roomId] = {
        tableName: ctx.tableName,
        smallBlind: ctx.state.smallBlind,
        bigBlind: ctx.state.bigBlind,
        startingChips: ctx.state.startingChips,
        turnTimeoutSec: ctx.state.turnTimeoutSec,
        allowRebuy: ctx.state.allowRebuy,
        squidConfig: ctx.state.squidGame.config,
      };
    }
    if (!this.store.savedRevealBotsByRoom) {
      this.store.savedRevealBotsByRoom = {};
    }
    this.store.savedRevealBotsByRoom[roomId] = ctx.state.revealBotsOnShowdown !== false;
  }

  private leaveSeat(ctx: LocalRoomContext, playerId: string): void {
    const { state } = ctx;
    const chips = removePlayerFromTable(state, playerId);
    ctx.consecutiveTimeouts.delete(playerId);
    this.syncRoomSnapshotToStore(ctx);
    const stacks = this.store.savedHumanChipsByRoom ??= {};
    if (!state.allowRebuy && chips !== undefined) {
      stacks[state.roomId] = { ...stacks[state.roomId], [playerId]: chips };
    } else if (stacks[state.roomId]) {
      delete stacks[state.roomId][playerId];
      if (Object.keys(stacks[state.roomId]).length === 0) delete stacks[state.roomId];
    }
    this.store.squidHistoryByRoom[state.roomId] = state.squidGame.settlementHistory.slice(0, 20);
    safeWriteStore(this.store);
    this.broadcastRoomState(ctx);
  }

  private ensureDefaultRooms(seedBots: boolean): void {
    if (!this.rooms.has('CLUB01')) {
      const created = this.createRoom({
        roomId: 'CLUB01',
        tableName: '俱乐部大厅桌',
        smallBlind: DEFAULT_SMALL_BLIND,
        bigBlind: DEFAULT_BIG_BLIND,
        startingChips: STARTING_CHIPS,
        turnTimeoutSec: 30,
        allowRebuy: true,
        isDefault: true,
      });
      if (created.ok && seedBots) {
        for (let i = 0; i < 3; i++) {
          this.addSingleBot(created.ctx);
        }
      }
    }

    if (!this.rooms.has('SQUID8')) {
      const created = this.createRoom({
        roomId: 'SQUID8',
        tableName: '🦑 折叠大屏 · 多鱿鱼累进桌',
        smallBlind: 25,
        bigBlind: 50,
        startingChips: 5000,
        turnTimeoutSec: 30,
        allowRebuy: true,
        isDefault: true,
        squidConfig: {
          enabled: true,
          mode: 'progressive',
          bountyPerSquid: 100,
          squidCountPreset: 'n_plus_3',
          multiplierRule: 'double',
          maxMultiplier: 8,
          endOnSingleZero: true,
          autoRestartRound: true,
        },
      });
      if (created.ok && seedBots) {
        for (let i = 0; i < 5; i++) {
          this.addSingleBot(created.ctx);
        }
      }
    }
  }

  public createRoom(params: {
    roomId?: string;
    tableName?: string;
    smallBlind?: number;
    bigBlind?: number;
    startingChips?: number;
    turnTimeoutSec?: number;
    allowRebuy?: boolean;
    squidConfig?: Partial<SquidGameConfig>;
    isDefault?: boolean;
  }): { ok: true; ctx: LocalRoomContext } | { ok: false; error: string } {
    const id = normalizeRoomId(params.roomId) || generateRoomId(this.rooms);
    const existing = this.rooms.get(id);
    if (existing) {
      return { ok: true, ctx: existing };
    }

    const sb = Math.max(1, Math.min(5000, Math.floor(Number(params.smallBlind) || 10)));
    const rawBb = Math.floor(Number(params.bigBlind) || sb * 2);
    const bb = Math.max(sb + 1, Math.min(10000, rawBb));
    const startingChips = Math.max(
      bb * 10,
      Math.min(200_000, Math.floor(Number(params.startingChips) || STARTING_CHIPS))
    );
    const cleanName = (params.tableName ?? '').trim().slice(0, 24) || `牌桌 ${id}`;

    const state = createTableState(
      id,
      sb,
      bb,
      startingChips,
      typeof params.turnTimeoutSec === 'number' ? params.turnTimeoutSec : 30,
      params.allowRebuy !== false,
      params.squidConfig
    );

    const savedSquid = this.store.squidHistoryByRoom[id];
    if (Array.isArray(savedSquid) && savedSquid.length > 0) {
      state.squidGame.settlementHistory = savedSquid.slice(0, 20);
      state.squidGame.lastSettlement = savedSquid[0];
    }
    const savedRevealBots = this.store.savedRevealBotsByRoom?.[id];
    if (typeof savedRevealBots === 'boolean') {
      state.revealBotsOnShowdown = savedRevealBots;
    }

    const ctx: LocalRoomContext = {
      tableName: cleanName,
      createdAt: Date.now(),
      isDefault: Boolean(params.isDefault || id === 'CLUB01' || id === 'SQUID8'),
      state,
      chatHistory: [],
      opponentProfiler: new SessionOpponentProfiler(),
      botStats: new Map(),
      botTimer: null,
      allInTimer: null,
      autoNextTimer: null,
      turnTimer: null,
      consecutiveTimeouts: new Map(),
      botChatEnabled: false,
      deepseekApiKey: null,
      lastBotChatAt: 0,
      lastBotChatSpeakerId: null,
      handRecordedForHandNumber: 0,
    };
    this.rooms.set(id, ctx);
    return { ok: true, ctx };
  }

  public getRoomSummaries(): RoomSummary[] {
    const list: RoomSummary[] = [];
    for (const ctx of this.rooms.values()) {
      const sq = ctx.state.squidGame.config;
      list.push({
        roomId: ctx.state.roomId,
        tableName: ctx.tableName,
        playerCount: ctx.state.players.length,
        phase: ctx.state.phase,
        smallBlind: ctx.state.smallBlind,
        bigBlind: ctx.state.bigBlind,
        startingChips: ctx.state.startingChips,
        turnTimeoutSec: ctx.state.turnTimeoutSec,
        allowRebuy: ctx.state.allowRebuy,
        createdAt: ctx.createdAt,
        squidEnabled: sq.enabled,
        squidMode: sq.mode,
        squidBounty: sq.bountyPerSquid,
        squidMultiplierRule: sq.multiplierRule,
      });
    }
    return list.sort((a, b) => {
      if (a.roomId === 'SQUID8') return -1;
      if (b.roomId === 'SQUID8') return 1;
      if (a.roomId === 'CLUB01') return -1;
      if (b.roomId === 'CLUB01') return 1;
      return b.createdAt - a.createdAt;
    });
  }

  public getLeaderboard(): LeaderboardEntry[] {
    return [...this.store.leaderboard]
      .sort((a, b) => b.points - a.points || b.handsWon - a.handsWon)
      .slice(0, 30);
  }

  private addSingleBot(ctx: LocalRoomContext): { ok: boolean; error?: string } {
    const usedNames = new Set(ctx.state.players.map((p) => p.name));
    const nextName =
      BOT_NAMES.find((n) => !usedNames.has(n)) ?? `陪练 Bot ${ctx.state.players.length + 1}`;
    const botId = `bot_${Date.now()}_${Math.floor(Math.random() * 900 + 100)}`;
    const pool = ['spade', 'owl', 'fox', 'lion', 'crown', 'phoenix'];
    const fallbackAvatar = pool[ctx.state.players.length % pool.length];
    const preset = getBotClubPreset(nextName);
    const botInit = preset ? buildBotInitialStats(preset) : null;
    const ach = sanitizeAchievementIds(botInit?.achievements ?? []);
    const dates = botInit?.achievementDates ?? {};
    const avatar = preset?.avatar ?? fallbackAvatar;
    const level = computePlayerLevel({
      achievements: ach,
      handsPlayed: preset?.handsPlayed ?? 0,
      handsWon: preset?.handsWon ?? 0,
      points: preset?.points ?? 1000,
      explicitLevel: botInit?.level ?? 1,
    }).level;

    if (botInit) {
      ctx.botStats.set(botId, { stats: botInit.stats, achievements: ach, achievementDates: dates });
    }
    return addPlayerToTable(ctx.state, {
      id: botId,
      name: nextName,
      avatar,
      achievements: ach,
      achievementDates: dates,
      winStreak: preset?.currentWinStreak ?? 0,
      level,
      isBot: true,
    });
  }

  private autoRebuyBustedBots(state: TableState): void {
    for (const p of state.players) {
      if (p.isBot && p.chips < state.bigBlind) {
        rebuyPlayerChips(state, p.id);
      }
    }
  }

  private clearRoomTimers(ctx: LocalRoomContext): void {
    if (ctx.botTimer) {
      clearTimeout(ctx.botTimer);
      ctx.botTimer = null;
    }
    if (ctx.allInTimer) {
      clearTimeout(ctx.allInTimer);
      ctx.allInTimer = null;
    }
    if (ctx.autoNextTimer) {
      clearTimeout(ctx.autoNextTimer);
      ctx.autoNextTimer = null;
    }
    if (ctx.turnTimer) {
      clearTimeout(ctx.turnTimer);
      ctx.turnTimer = null;
    }
  }

  public disposeAllTimers(): void {
    for (const ctx of this.rooms.values()) {
      this.clearRoomTimers(ctx);
    }
  }

  private recordShowdownIfNeeded(ctx: LocalRoomContext): void {
    const { state } = ctx;
    if (state.phase !== 'showdown' || state.handNumber <= ctx.handRecordedForHandNumber) {
      return;
    }
    ctx.handRecordedForHandNumber = state.handNumber;
    ctx.opponentProfiler.observeHandEnd(state);

    // Persist Squid settlements to localStorage
    if (state.squidGame.settlementHistory.length > 0) {
      this.store.squidHistoryByRoom[state.roomId] = state.squidGame.settlementHistory.slice(0, 20);
    }

    const winnerMap = new Map(state.winners.map((w) => [w.playerId, w]));
    const nonFoldedCount = state.players.filter((p) => p.inHand && !p.folded).length;
    const wonByFoldOnly = nonFoldedCount <= 1;
    const isPracticeWithBots = state.players.some((p) => p.isBot && p.inHand);

    for (const p of state.players) {
      if (!p.inHand || p.isBot) continue;
      const winInfo = winnerMap.get(p.id);
      const won = Boolean(winInfo);
      const potWon = winInfo?.amount ?? 0;
      const netChips = winInfo ? winInfo.netChange : -p.totalContributed;
      let handName: string | undefined;
      let handScore: number | undefined;
      let handCategory: number | undefined;
      if (!p.folded && p.holeCards.length === 2 && state.communityCards.length === 5) {
        const ev = evaluateBestHand([...p.holeCards, ...state.communityCards]);
        handName = ev.categoryName;
        handScore = ev.score;
        handCategory = ev.category;
      }

      // Field parity with the online server (server.ts showdown recording): these
      // inputs gate shortStackWins / splitPots / bigBlindWins / preflopFoldWins,
      // without them those achievements can never unlock in the offline build.
      const reachedShowdown =
        !p.folded && !wonByFoldOnly && state.communityCards.length === 5;
      const wasSplitPot = state.winners.length > 1;
      const isBigBlind = p.seatIndex === state.bigBlindSeatIndex;
      const startingHandChips = Math.max(0, p.chips + p.totalContributed - potWon);

      const existingIdx = this.store.leaderboard.findIndex((e) => e.playerName === p.name);
      const prev =
        existingIdx >= 0
          ? this.store.leaderboard[existingIdx]
          : {
              playerName: p.name,
              avatar: p.avatar ?? 'default',
              level: 1,
              points: 1000,
              netChips: 0,
              handsPlayed: 0,
              handsWon: 0,
              bestHandName: '高牌',
              bestHandScore: 0,
              updatedAt: Date.now(),
              achievements: [] as AchievementId[],
              achievementDates: {} as AchievementDatesMap,
              currentWinStreak: 0,
              maxWinStreak: 0,
              stats: createEmptyAchievementStats(),
            };

      const achRes = applyHandToAchievementStats(
        prev.stats ?? createEmptyAchievementStats(),
        sanitizeAchievementIds(prev.achievements ?? []),
        {
          won,
          netChips,
          potWon,
          wasAllIn: p.allIn,
          wonByFold: won && wonByFoldOnly,
          handCategory: handCategory as never,
          holeCards: p.holeCards,
          bigBlind: state.bigBlind,
          currentChips: p.chips,
          startingChips: state.startingChips,
          communityCardsCount: state.communityCards.length,
          wasSplitPot,
          isBigBlind,
          startingHandChips,
          reachedShowdown,
        }
      );

      const mergedAch = sanitizeAchievementIds([
        ...(p.achievements ?? []),
        ...achRes.unlocked,
      ]);
      const mergedDates = mergeAchievementDates(
        prev.achievementDates ?? {},
        mergedAch,
        achRes.newlyUnlocked
      );

      const pointsDelta = computeLocalNormalizedPointsDelta({
        netChips,
        bigBlind: state.bigBlind,
        won,
        isPracticeWithBots,
      });
      const nextPoints = Math.max(0, prev.points + pointsDelta);
      const nextEntry: LeaderboardEntry = {
        ...prev,
        avatar: p.avatar ?? prev.avatar,
        points: nextPoints,
        netChips: prev.netChips + netChips,
        handsPlayed: prev.handsPlayed + 1,
        handsWon: prev.handsWon + (won ? 1 : 0),
        bestHandName:
          handScore && handScore > prev.bestHandScore
            ? (handName ?? prev.bestHandName)
            : prev.bestHandName,
        bestHandScore:
          handScore && handScore > prev.bestHandScore ? handScore : prev.bestHandScore,
        achievements: mergedAch,
        achievementDates: mergedDates,
        currentWinStreak: achRes.nextStats.currentWinStreak,
        maxWinStreak: achRes.nextStats.maxWinStreak,
        stats: achRes.nextStats,
        updatedAt: Date.now(),
      };
      nextEntry.level = computePlayerLevel({
        achievements: mergedAch,
        handsPlayed: nextEntry.handsPlayed,
        handsWon: nextEntry.handsWon,
        points: nextEntry.points,
      }).level;

      if (existingIdx >= 0) {
        this.store.leaderboard[existingIdx] = nextEntry;
      } else {
        this.store.leaderboard.push(nextEntry);
      }
      p.achievements = mergedAch;
      p.achievementDates = mergedDates;
      p.level = nextEntry.level;
      p.winStreak = nextEntry.currentWinStreak;

      if (achRes.newlyUnlocked.length > 0) {
        for (const conn of this.connections.values()) {
          if (conn.roomId === state.roomId && conn.playerId === p.id) {
            conn.emit({
              type: 'achievement_unlocked',
              achievementIds: achRes.newlyUnlocked,
            });
          }
        }
      }
    }

    this.syncRoomSnapshotToStore(ctx);
    safeWriteStore(this.store);
    this.broadcastLeaderboard();

    if (ctx.botChatEnabled && ctx.deepseekApiKey && state.players.some((p) => p.isBot)) {
      if (Math.random() < 0.45) {
        this.triggerLocalBotChat(ctx, {
          kind: 'showdown',
          winnerNames: state.winners.map((w) => w.playerName),
          pot: state.pot,
        });
      }
    }
  }

  private triggerLocalBotChat(ctx: LocalRoomContext, trigger: BotChatTrigger): void {
    const key = ctx.deepseekApiKey;
    if (!ctx.botChatEnabled || !key) return;
    const now = Date.now();
    if (now - ctx.lastBotChatAt < 4000) return;

    const bot = selectRespondingBot(ctx.state.players, trigger, ctx.lastBotChatSpeakerId);
    if (!bot) return;

    const messages = buildBotChatMessages({
      bot,
      table: ctx.state,
      recentChat: ctx.chatHistory,
      trigger,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    fetch(DEEPSEEK_CHAT_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: DEFAULT_DEEPSEEK_MODEL,
        messages,
        max_tokens: 48,
        temperature: 0.85,
      }),
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { choices?: Array<{ message?: { content?: string } }> } | null) => {
        const raw = data?.choices?.[0]?.message?.content ?? '';
        const reply = sanitizeBotReply(raw, bot.name);
        if (!reply || !this.rooms.has(ctx.state.roomId)) return;
        const sentAt = Date.now();
        ctx.lastBotChatAt = sentAt;
        ctx.lastBotChatSpeakerId = bot.id;
        const msg: ChatMessage = {
          id: `chat_${sentAt.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          roomId: ctx.state.roomId,
          playerId: bot.id,
          playerName: bot.name,
          text: reply,
          createdAt: sentAt,
          isBot: true,
        };
        ctx.chatHistory = appendChatHistory(ctx.chatHistory, msg, MAX_CHAT_HISTORY);
        for (const conn of this.connections.values()) {
          if (conn.roomId === ctx.state.roomId) {
            conn.emit({ type: 'chat_message', message: msg });
          }
        }
      })
      .catch(() => {
        // Ignore network/abort errors in offline mode
      })
      .finally(() => clearTimeout(timer));
  }

  private broadcastRoomState(ctx: LocalRoomContext): void {
    this.recordShowdownIfNeeded(ctx);
    const { state } = ctx;
    if (!state.allowRebuy && state.phase !== 'waiting' && state.phase !== 'showdown') {
      // Persist mid-hand only when a human player's remaining stack actually changed
      // (blinds, bet, call, raise, all-in) instead of serializing the entire store on every bot turn.
      const savedMap = this.store.savedHumanChipsByRoom?.[state.roomId];
      const humanStackChanged = state.players.some(
        (p) =>
          !p.isBot &&
          Number.isFinite(p.chips) &&
          savedMap?.[p.id] !== Math.max(0, Math.floor(p.chips))
      );
      if (humanStackChanged) {
        this.syncRoomSnapshotToStore(ctx);
        safeWriteStore(this.store);
      }
    }
    if (
      !state.isPaused &&
      state.phase === 'showdown' &&
      state.autoNextHandEnabled &&
      !state.nextHandAt &&
      state.players.some((p) => !p.isBot && p.connected && p.chips > 0) &&
      state.players.filter((p) => p.chips > 0 || p.isBot).length >= 2
    ) {
      state.nextHandAt = Date.now() + AUTO_NEXT_HAND_DELAY_MS;
    }

    for (const conn of this.connections.values()) {
      if (conn.roomId === state.roomId && conn.playerId) {
        conn.emit({
          type: 'table_state',
          state: sanitizeTableForPlayer(state, conn.playerId),
        });
      }
    }

    this.scheduleAllInStepIfNeeded(ctx);
    this.scheduleAutoNextIfNeeded(ctx);
    this.scheduleBotTurnIfNeeded(ctx);
    this.scheduleTurnTimeoutIfNeeded(ctx);
  }

  private broadcastRoomsList(): void {
    const rooms = this.getRoomSummaries();
    for (const conn of this.connections.values()) {
      conn.emit({ type: 'rooms_update', rooms });
    }
  }

  private broadcastLeaderboard(): void {
    const entries = this.getLeaderboard();
    for (const conn of this.connections.values()) {
      conn.emit({ type: 'leaderboard_update', entries });
    }
  }

  private scheduleAllInStepIfNeeded(ctx: LocalRoomContext): void {
    if (ctx.allInTimer) {
      clearTimeout(ctx.allInTimer);
      ctx.allInTimer = null;
    }
    if (
      ctx.state.isPaused ||
      !ctx.state.allInRunout ||
      ctx.state.phase === 'waiting' ||
      ctx.state.phase === 'showdown'
    ) {
      return;
    }
    ctx.allInTimer = setTimeout(() => {
      ctx.allInTimer = null;
      if (ctx.state.isPaused || !ctx.state.allInRunout) return;
      if (advanceAllInRunoutStep(ctx.state, Date.now()).ok) {
        this.broadcastRoomState(ctx);
      }
    }, 1250);
  }

  private scheduleAutoNextIfNeeded(ctx: LocalRoomContext): void {
    if (ctx.autoNextTimer) {
      clearTimeout(ctx.autoNextTimer);
      ctx.autoNextTimer = null;
    }
    const { state } = ctx;
    if (
      state.isPaused ||
      state.phase !== 'showdown' ||
      !state.autoNextHandEnabled ||
      !state.nextHandAt
    ) {
      return;
    }
    if (!state.players.some((p) => !p.isBot && p.connected && p.chips > 0)) return;

    const delay = Math.max(300, state.nextHandAt - Date.now());
    ctx.autoNextTimer = setTimeout(() => {
      ctx.autoNextTimer = null;
      if (state.isPaused || state.phase !== 'showdown' || !state.autoNextHandEnabled) return;
      this.autoRebuyBustedBots(state);
      if (!canStartHand(state)) return;
      const started = startNewHand(state, Math.random, Date.now(), { stepAllIn: true });
      if (started.ok) {
        this.broadcastRoomState(ctx);
        this.broadcastRoomsList();
      }
    }, delay);
  }

  private scheduleBotTurnIfNeeded(ctx: LocalRoomContext): void {
    if (ctx.botTimer) {
      clearTimeout(ctx.botTimer);
      ctx.botTimer = null;
    }
    const { state } = ctx;
    if (
      state.isPaused ||
      state.phase === 'waiting' ||
      state.phase === 'showdown' ||
      !state.currentTurnPlayerId
    ) {
      return;
    }
    const active = state.players.find((p) => p.id === state.currentTurnPlayerId);
    if (!active || !active.isBot) return;

    const thinkMs =
      this.botThinkMsOverride !== undefined
        ? this.botThinkMsOverride
        : 480 + Math.floor(Math.random() * 360);
    ctx.botTimer = setTimeout(() => {
      ctx.botTimer = null;
      if (state.isPaused || state.currentTurnPlayerId !== active.id) return;
      const action = chooseBotAction(state, active.id, Math.random, ctx.opponentProfiler);
      ctx.opponentProfiler.observeAction(state, active.id, action);
      const res = applyPlayerAction(state, active.id, action, Date.now(), { stepAllIn: true });
      if (res.ok) {
        this.broadcastRoomState(ctx);
      }
    }, thinkMs);
  }

  /**
   * Turn-deadline watchdog (parity with server.ts turnWatchdogInterval): when a
   * player's countdown expires, auto-check if free, otherwise fold; after
   * AFK_MAX_CONSECUTIVE_TIMEOUTS strikes a human is removed from the table so a
   * backgrounded/AFK player can never hang the hand forever.
   */
  private scheduleTurnTimeoutIfNeeded(ctx: LocalRoomContext): void {
    if (ctx.turnTimer) {
      clearTimeout(ctx.turnTimer);
      ctx.turnTimer = null;
    }
    const { state } = ctx;
    if (
      state.isPaused ||
      state.phase === 'waiting' ||
      state.phase === 'showdown' ||
      !state.currentTurnPlayerId ||
      !state.turnDeadline
    ) {
      return;
    }
    const turnPlayerId = state.currentTurnPlayerId;
    const delay = Math.max(200, state.turnDeadline - Date.now());
    ctx.turnTimer = setTimeout(() => {
      ctx.turnTimer = null;
      if (state.isPaused || state.phase === 'waiting' || state.phase === 'showdown') return;
      if (
        state.currentTurnPlayerId !== turnPlayerId ||
        !state.turnDeadline ||
        Date.now() < state.turnDeadline
      ) {
        // Turn advanced or deadline moved since scheduling; re-arm for the live turn.
        this.scheduleTurnTimeoutIfNeeded(ctx);
        return;
      }
      const turnPlayer = state.players.find((p) => p.id === turnPlayerId);
      if (!turnPlayer) return;
      const canCheck = state.currentBet <= turnPlayer.currentBet;
      const timeoutAction = { type: canCheck ? ('check' as const) : ('fold' as const) };
      ctx.opponentProfiler.observeAction(state, turnPlayer.id, timeoutAction);
      const res = applyPlayerAction(state, turnPlayer.id, timeoutAction, Date.now(), {
        stepAllIn: true,
      });
      if (!res.ok) {
        this.scheduleTurnTimeoutIfNeeded(ctx);
        return;
      }
      if (!turnPlayer.isBot) {
        const strikes = (ctx.consecutiveTimeouts.get(turnPlayer.id) ?? 0) + 1;
        ctx.consecutiveTimeouts.set(turnPlayer.id, strikes);
        if (strikes >= AFK_MAX_CONSECUTIVE_TIMEOUTS) {
          // Offline single-player APK: pause auto-next instead of kicking the solo
          // human out of their seat / deleting their 50,000 chips or freezing the UI.
          ctx.consecutiveTimeouts.set(turnPlayer.id, 0);
          state.autoNextHandEnabled = false;
          state.nextHandAt = null;
          for (const conn of this.connections.values()) {
            if (conn.roomId === state.roomId && conn.playerId === turnPlayer.id) {
              conn.emit({
                type: 'error',
                message: `连续 ${AFK_MAX_CONSECUTIVE_TIMEOUTS} 次操作超时，已暂停自动开局并保留你的筹码与座位`,
              });
            }
          }
        }
      }
      this.broadcastRoomState(ctx);
    }, delay);
  }

  public connect(emit: (msg: ServerWsMessage) => void): LocalClientConnection {
    const connId = `local_conn_${++this.connSeq}`;
    this.connections.set(connId, { roomId: null, playerId: null, emit });

    queueMicrotask(() => {
      if (!this.connections.has(connId)) return;
      emit({ type: 'rooms_update', rooms: this.getRoomSummaries() });
      emit({ type: 'leaderboard_update', entries: this.getLeaderboard() });
    });

    return {
      sendToServer: (msg: ClientWsMessage) => this.handleWsMessage(connId, msg),
      close: () => {
        const cur = this.connections.get(connId);
        if (cur?.roomId && cur.playerId) {
          const ctx = this.rooms.get(cur.roomId);
          if (ctx) {
            const player = ctx.state.players.find(
              (p) => p.id === cur.playerId && !p.isBot
            );
            if (player) {
              player.connected = false;
              this.syncRoomSnapshotToStore(ctx);
              safeWriteStore(this.store);
              this.broadcastRoomState(ctx);
            }
          }
        }
        this.connections.delete(connId);
      },
    };
  }

  private handleWsMessage(connId: string, msg: ClientWsMessage): void {
    const conn = this.connections.get(connId);
    if (!conn) return;

    if (msg.type === 'ping') {
      conn.emit({ type: 'pong' });
      return;
    }

    if (msg.type === 'create_room') {
      const created = this.createRoom({
        tableName: msg.tableName,
        roomId: msg.roomId,
        smallBlind: msg.smallBlind,
        bigBlind: msg.bigBlind,
        startingChips: msg.startingChips,
        turnTimeoutSec: msg.turnTimeoutSec,
        allowRebuy: msg.allowRebuy,
        squidConfig: msg.squidConfig,
      });
      if (!created.ok) {
        conn.emit({ type: 'error', message: created.error });
        return;
      }
      this.syncRoomSnapshotToStore(created.ctx);
      safeWriteStore(this.store);
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'delete_room') {
      const targetId = normalizeRoomId(msg.roomId);
      const ctx = this.rooms.get(targetId);
      if (!ctx || ctx.isDefault) {
        conn.emit({ type: 'error', message: ctx?.isDefault ? '默认房间不可删除' : '牌桌不存在' });
        return;
      }
      this.clearRoomTimers(ctx);
      this.rooms.delete(targetId);
      if (this.store.savedCustomRooms) {
        delete this.store.savedCustomRooms[targetId];
      }
      if (this.store.savedHumanChipsByRoom) {
        delete this.store.savedHumanChipsByRoom[targetId];
      }
      safeWriteStore(this.store);
      for (const other of this.connections.values()) {
        if (other.roomId === targetId) {
          other.roomId = null;
          other.playerId = null;
          other.emit({ type: 'room_deleted', roomId: targetId, reason: '牌桌已被删除' });
        }
      }
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'join_room') {
      const targetRoomId = normalizeRoomId(msg.roomId) || 'SQUID8';
      const created = this.createRoom({ roomId: targetRoomId });
      if (!created.ok) {
        conn.emit({ type: 'error', message: created.error });
        return;
      }
      const ctx = created.ctx;
      const cleanId = msg.playerId.trim().slice(0, 48);
      const cleanName = msg.playerName.trim().slice(0, 18) || '玩家';

      if (conn.roomId && conn.roomId !== targetRoomId && conn.playerId) {
        const prev = this.rooms.get(conn.roomId);
        if (prev) {
          this.leaveSeat(prev, conn.playerId);
        }
      }

      const alreadySeated = ctx.state.players.some((p) => p.id === cleanId);
      const rawSavedChips = !alreadySeated
        ? this.store.savedHumanChipsByRoom?.[targetRoomId]?.[cleanId]
        : undefined;
      // Freezeout stacks include zero, which represents an eliminated seat.
      const restoredChips =
        typeof rawSavedChips === 'number' &&
        Number.isFinite(rawSavedChips) &&
        rawSavedChips >= 0
          ? Math.floor(rawSavedChips)
          : undefined;

      const added = addPlayerToTable(ctx.state, {
        id: cleanId,
        name: cleanName,
        chips: restoredChips,
        avatar: sanitizeAvatar(msg.avatar),
        achievements: sanitizeAchievementIds(msg.achievements ?? []),
        achievementDates: sanitizeAchievementDates(msg.achievementDates ?? {}),
        equippedAchievement: sanitizeEquippedAchievement(msg.equippedAchievement),
        isBot: false,
      });
      if (!added.ok) {
        conn.emit({ type: 'error', message: added.error ?? '无法加入牌桌' });
        return;
      }

      conn.roomId = targetRoomId;
      conn.playerId = cleanId;
      ctx.consecutiveTimeouts.set(cleanId, 0);
      this.syncRoomSnapshotToStore(ctx);
      safeWriteStore(this.store);
      this.broadcastRoomState(ctx);
      conn.emit({ type: 'chat_history', roomId: targetRoomId, messages: ctx.chatHistory });
      conn.emit({
        type: 'bot_chat_status',
        roomId: targetRoomId,
        status: {
          enabled: ctx.botChatEnabled,
          configured: Boolean(ctx.deepseekApiKey),
          source: ctx.deepseekApiKey ? 'room' : 'none',
        },
      });
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'leave_room') {
      if (conn.roomId && conn.playerId) {
        const ctx = this.rooms.get(conn.roomId);
        const pid = conn.playerId;
        conn.roomId = null;
        conn.playerId = null;
        if (ctx) {
          this.leaveSeat(ctx, pid);
          this.broadcastRoomsList();
        }
      }
      return;
    }

    if (!conn.roomId || !conn.playerId) return;
    const ctx = this.rooms.get(conn.roomId);
    if (!ctx) return;

    if (msg.type === 'update_profile') {
      const p = ctx.state.players.find((pl) => pl.id === conn.playerId);
      if (!p) return;
      if (typeof msg.playerName === 'string' && msg.playerName.trim()) {
        p.name = msg.playerName.trim().slice(0, 18);
      }
      if (typeof msg.avatar === 'string') {
        p.avatar = sanitizeAvatar(msg.avatar);
      }
      if (msg.equippedAchievement !== undefined) {
        p.equippedAchievement = sanitizeEquippedAchievement(msg.equippedAchievement);
      }
      this.broadcastRoomState(ctx);
      return;
    }

    if (msg.type === 'start_hand') {
      const previewDealer = resolveNextHandSeats(ctx.state).dealerSeatIndex;
      const starter = resolveNextHandStarter(ctx.state, previewDealer);
      if (starter.starterPlayerId && starter.starterPlayerId !== conn.playerId) {
        conn.emit({ type: 'error', message: '当前由庄位决定是否提前开启下一局' });
        return;
      }
      this.autoRebuyBustedBots(ctx.state);
      if (!canStartHand(ctx.state)) {
        conn.emit({ type: 'error', message: '至少需要 2 名有筹码的玩家才能开始' });
        return;
      }
      const started = startNewHand(ctx.state, Math.random, Date.now(), { stepAllIn: true });
      if (!started.ok) {
        conn.emit({ type: 'error', message: started.error ?? '无法开始牌局' });
        return;
      }
      this.broadcastRoomState(ctx);
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'player_action') {
      ctx.opponentProfiler.observeAction(ctx.state, conn.playerId, msg.action);
      const res = applyPlayerAction(ctx.state, conn.playerId, msg.action, Date.now(), {
        stepAllIn: true,
      });
      if (!res.ok) {
        conn.emit({ type: 'error', message: res.error ?? '操作无效' });
        return;
      }
      ctx.consecutiveTimeouts.set(conn.playerId, 0);
      this.broadcastRoomState(ctx);
      return;
    }

    if (msg.type === 'reveal_cards') {
      if (revealPlayerCards(ctx.state, conn.playerId).ok) {
        this.broadcastRoomState(ctx);
      }
      return;
    }

    if (msg.type === 'nudge_player') {
      const sender = ctx.state.players.find((p) => p.id === conn.playerId);
      const target = ctx.state.players.find((p) => p.id === msg.targetPlayerId);
      if (!sender || !target) return;
      const phrase = NUDGE_PHRASES[Math.floor(Math.random() * NUDGE_PHRASES.length)];
      const nudge = {
        fromPlayerId: sender.id,
        fromPlayerName: sender.name,
        targetPlayerId: target.id,
        targetPlayerName: target.name,
        message: `${sender.name}：${phrase}`,
        createdAt: Date.now(),
      };
      for (const other of this.connections.values()) {
        if (other.roomId === ctx.state.roomId) {
          other.emit({ type: 'player_nudged', nudge });
        }
      }
      return;
    }

    if (msg.type === 'toggle_auto_next') {
      ctx.state.autoNextHandEnabled = Boolean(msg.enabled);
      if (ctx.state.phase === 'showdown') {
        const hasFundedHuman = ctx.state.players.some(
          (p) => !p.isBot && p.connected && p.chips > 0
        );
        const potentialCount = ctx.state.players.filter((p) => p.chips > 0 || p.isBot).length;
        ctx.state.nextHandAt =
          !ctx.state.isPaused &&
          ctx.state.autoNextHandEnabled &&
          hasFundedHuman &&
          potentialCount >= 2
            ? Date.now() + AUTO_NEXT_HAND_DELAY_MS
            : null;
      }
      this.broadcastRoomState(ctx);
      return;
    }

    if (msg.type === 'toggle_pause') {
      if (setTablePaused(ctx.state, Boolean(msg.paused), Date.now())) {
        if (
          !ctx.state.isPaused &&
          ctx.state.phase === 'showdown' &&
          !ctx.state.players.some((p) => !p.isBot && p.connected && p.chips > 0)
        ) {
          ctx.state.nextHandAt = null;
        }
        this.broadcastRoomState(ctx);
      }
      return;
    }

    if (msg.type === 'toggle_reveal_bots') {
      ctx.state.revealBotsOnShowdown = Boolean(msg.enabled);
      this.syncRoomSnapshotToStore(ctx);
      safeWriteStore(this.store);
      this.broadcastRoomState(ctx);
      return;
    }

    if (msg.type === 'add_bot') {
      const res = this.addSingleBot(ctx);
      if (!res.ok) {
        conn.emit({ type: 'error', message: res.error ?? '无法添加陪练' });
        return;
      }
      this.broadcastRoomState(ctx);
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'fill_bots') {
      if (ctx.state.phase !== 'waiting' && ctx.state.phase !== 'showdown') {
        conn.emit({ type: 'error', message: '请在本局结束后再一键补满陪练' });
        return;
      }
      const targetCount = Math.max(2, Math.min(9, Math.floor(Number(msg.targetCount) || 6)));
      let addedAny = false;
      while (ctx.state.players.length < targetCount) {
        const added = this.addSingleBot(ctx);
        if (!added.ok) break;
        addedAny = true;
      }
      if (addedAny) {
        this.broadcastRoomState(ctx);
        this.broadcastRoomsList();
      }
      return;
    }

    if (msg.type === 'remove_bot') {
      removePlayerFromTable(ctx.state, msg.botId);
      ctx.opponentProfiler.resetPlayer(msg.botId);
      this.broadcastRoomState(ctx);
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'rebuy') {
      if (!rebuyPlayerChips(ctx.state, conn.playerId)) {
        conn.emit({ type: 'error', message: '当前筹码已满或本局进行中，暂不可补充' });
        return;
      }
      this.syncRoomSnapshotToStore(ctx);
      safeWriteStore(this.store);
      this.broadcastRoomState(ctx);
      return;
    }

    if (msg.type === 'update_blind_settings') {
      const res = updateTableBlindSettings(ctx.state, {
        smallBlind: msg.smallBlind,
        bigBlind: msg.bigBlind,
        manualBlindTarget: msg.manualBlindTarget,
      });
      if (!res.ok) {
        conn.emit({ type: 'error', message: res.error ?? '盲注设置无效' });
        return;
      }
      this.syncRoomSnapshotToStore(ctx);
      safeWriteStore(this.store);
      this.broadcastRoomState(ctx);
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'update_squid_settings') {
      const res = updateTableSquidConfig(ctx.state, msg.config ?? {}, {
        resetCurrentRound: Boolean(msg.resetCurrentRound),
      });
      if (!res.ok) {
        conn.emit({ type: 'error', message: res.error ?? '鱿鱼设置无效' });
        return;
      }
      this.syncRoomSnapshotToStore(ctx);
      safeWriteStore(this.store);
      this.broadcastRoomState(ctx);
      this.broadcastRoomsList();
      return;
    }

    if (msg.type === 'send_chat') {
      const sender = ctx.state.players.find((p) => p.id === conn.playerId);
      const clean = sanitizeChatText(msg.text);
      if (!sender || !clean) return;
      const chatMsg: ChatMessage = {
        id: `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        roomId: ctx.state.roomId,
        playerId: sender.id,
        playerName: sender.name,
        text: clean,
        createdAt: Date.now(),
      };
      ctx.chatHistory = appendChatHistory(ctx.chatHistory, chatMsg, MAX_CHAT_HISTORY);
      for (const other of this.connections.values()) {
        if (other.roomId === ctx.state.roomId) {
          other.emit({ type: 'chat_message', message: chatMsg });
        }
      }
      this.triggerLocalBotChat(ctx, {
        kind: 'player_chat',
        senderName: sender.name,
        text: clean,
      });
    }
  }

  public async handleHttpRequest(
    pathname: string,
    method: string,
    body?: Record<string, unknown>
  ): Promise<{ status: number; json: unknown }> {
    const m = method.toUpperCase();

    if (pathname === '/api/health') {
      return { status: 200, json: { ok: true, mode: 'android-offline' } };
    }

    if (pathname === '/api/rooms' && m === 'GET') {
      return { status: 200, json: { rooms: this.getRoomSummaries() } };
    }

    if (pathname === '/api/rooms' && m === 'POST') {
      const created = this.createRoom({
        tableName: typeof body?.tableName === 'string' ? body.tableName : undefined,
        roomId: typeof body?.roomId === 'string' ? body.roomId : undefined,
        smallBlind: typeof body?.smallBlind === 'number' ? body.smallBlind : undefined,
        bigBlind: typeof body?.bigBlind === 'number' ? body.bigBlind : undefined,
        startingChips: typeof body?.startingChips === 'number' ? body.startingChips : undefined,
        turnTimeoutSec: typeof body?.turnTimeoutSec === 'number' ? body.turnTimeoutSec : undefined,
        allowRebuy: typeof body?.allowRebuy === 'boolean' ? body.allowRebuy : undefined,
        squidConfig:
          body?.squidConfig && typeof body.squidConfig === 'object'
            ? (body.squidConfig as Partial<SquidGameConfig>)
            : undefined,
      });
      if (!created.ok) {
        return { status: 400, json: { error: created.error } };
      }
      this.syncRoomSnapshotToStore(created.ctx);
      safeWriteStore(this.store);
      this.broadcastRoomsList();
      const summary = this.getRoomSummaries().find((r) => r.roomId === created.ctx.state.roomId);
      return { status: 201, json: { room: summary } };
    }

    const deleteMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (deleteMatch && m === 'DELETE') {
      const id = normalizeRoomId(decodeURIComponent(deleteMatch[1]));
      const ctx = this.rooms.get(id);
      if (!ctx || ctx.isDefault) {
        return {
          status: ctx?.isDefault ? 403 : 404,
          json: { error: ctx?.isDefault ? '默认房间不可删除' : '牌桌不存在' },
        };
      }
      this.clearRoomTimers(ctx);
      this.rooms.delete(id);
      if (this.store.savedCustomRooms) {
        delete this.store.savedCustomRooms[id];
      }
      if (this.store.savedHumanChipsByRoom) {
        delete this.store.savedHumanChipsByRoom[id];
      }
      safeWriteStore(this.store);
      this.broadcastRoomsList();
      return { status: 200, json: { ok: true } };
    }

    const sessionReviewMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/session-review$/);
    if (sessionReviewMatch && m === 'POST') {
      const id = normalizeRoomId(decodeURIComponent(sessionReviewMatch[1]));
      const ctx = this.rooms.get(id);
      if (!ctx) {
        return { status: 404, json: { ok: false, error: '牌桌不存在或已关闭' } };
      }
      const playerId = typeof body?.playerId === 'string' ? body.playerId.trim() : '';
      const heroHands = ctx.state.handHistory.filter((h) =>
        h.players.some((pl) => pl.id === playerId)
      );
      if (heroHands.length === 0) {
        return { status: 404, json: { ok: false, error: '当前房间暂无你参与的已结束牌局记录' } };
      }
      const bookmarked = Array.isArray(body?.bookmarkedHandNumbers)
        ? body.bookmarkedHandNumbers
            .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
            .map((n) => Math.floor(n))
        : [];
      const reports: Array<NonNullable<ReturnType<typeof generateHandReview>>> = [];
      const reportsByHand: Record<number, NonNullable<ReturnType<typeof generateHandReview>>> = {};
      const showBots = ctx.state.revealBotsOnShowdown !== false;
      for (const rec of heroHands) {
        const safeRec = {
          ...rec,
          players: rec.players.map((pl) => ({
            ...pl,
            holeCards:
              pl.id === playerId || pl.revealed || (showBots && Boolean(pl.isBot))
                ? pl.holeCards
                : null,
          })),
        };
        const rep = generateHandReview({
          record: safeRec,
          heroId: playerId,
          startingChips: ctx.state.startingChips,
          profiler: ctx.opponentProfiler,
        });
        if (rep) {
          reports.push(rep);
          reportsByHand[rep.handNumber] = rep;
        }
      }
      if (reports.length === 0) {
        return { status: 400, json: { ok: false, error: '本场记录缺少有效数据，暂无法复盘' } };
      }
      const read = ctx.opponentProfiler.getOpponentRead(playerId);
      const stat = ctx.state.playerStats[playerId];
      const vpipPct =
        read.handsObserved > 0
          ? Math.round(read.vpipRate * 100)
          : stat && stat.handsPlayed > 0
            ? Math.round((stat.vpipHands / stat.handsPlayed) * 100)
            : null;
      const pfrPct = read.handsObserved > 0 ? Math.round(read.pfrRate * 100) : null;
      const summary = buildSessionReviewSummary({
        reports,
        bookmarkedHandNumbers: bookmarked,
        vpipPct,
        pfrPct,
      });
      return { status: 200, json: { ok: true, summary, reportsByHand } };
    }

    const handReviewMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/hand-review$/);
    if (handReviewMatch && m === 'POST') {
      const id = normalizeRoomId(decodeURIComponent(handReviewMatch[1]));
      const ctx = this.rooms.get(id);
      if (!ctx) return { status: 404, json: { ok: false, error: '牌桌不存在' } };
      const playerId = typeof body?.playerId === 'string' ? body.playerId.trim() : '';
      const heroHands = ctx.state.handHistory.filter((h) =>
        h.players.some((pl) => pl.id === playerId)
      );
      const reqHand =
        typeof body?.handNumber === 'number' ? Math.floor(body.handNumber) : null;
      const target =
        reqHand !== null
          ? (heroHands.find((h) => h.handNumber === reqHand) ?? null)
          : heroHands[heroHands.length - 1];
      if (!target) return { status: 404, json: { ok: false, error: '未找到牌局记录' } };
      const showBots = ctx.state.revealBotsOnShowdown !== false;
      const safeTarget = {
        ...target,
        players: target.players.map((pl) => ({
          ...pl,
          holeCards:
            pl.id === playerId || pl.revealed || (showBots && Boolean(pl.isBot))
              ? pl.holeCards
              : null,
        })),
      };
      const report = generateHandReview({
        record: safeTarget,
        heroId: playerId,
        startingChips: ctx.state.startingChips,
        profiler: ctx.opponentProfiler,
      });
      if (!report) return { status: 400, json: { ok: false, error: '无法生成复盘' } };
      return {
        status: 200,
        json: {
          ok: true,
          report,
          availableHandNumbers: heroHands.map((h) => h.handNumber).reverse(),
        },
      };
    }

    const botChatMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/bot-chat\/(status|config)$/);
    if (botChatMatch) {
      const id = normalizeRoomId(decodeURIComponent(botChatMatch[1]));
      const ctx = this.rooms.get(id);
      if (!ctx) return { status: 404, json: { ok: false, error: '牌桌不存在' } };
      if (botChatMatch[2] === 'config' && m === 'POST') {
        if (body?.clearKey) {
          ctx.deepseekApiKey = null;
          ctx.botChatEnabled = false;
        } else {
          if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
            ctx.deepseekApiKey = body.apiKey.trim();
          }
          if (typeof body?.enabled === 'boolean') {
            ctx.botChatEnabled = body.enabled;
          }
        }
      }
      const status: BotChatStatus = {
        enabled: ctx.botChatEnabled,
        configured: Boolean(ctx.deepseekApiKey),
        source: ctx.deepseekApiKey ? 'room' : 'none',
      };
      for (const conn of this.connections.values()) {
        if (conn.roomId === ctx.state.roomId) {
          conn.emit({ type: 'bot_chat_status', roomId: ctx.state.roomId, status });
        }
      }
      return { status: 200, json: { ok: true, status } };
    }

    if (pathname === '/api/leaderboard') {
      return { status: 200, json: { entries: this.getLeaderboard() } };
    }

    if (pathname === '/api/auth/session') {
      return { status: 200, json: { authenticated: false, profile: null } };
    }
    if (pathname === '/api/auth/logout') {
      return { status: 200, json: { ok: true } };
    }

    if (pathname.startsWith('/api/gto/')) {
      return { status: 404, json: { ok: false, fallback: true } };
    }

    return { status: 404, json: { ok: false, error: 'Local endpoint not found' } };
  }
}

let installed = false;

/**
 * Hooks `window.WebSocket` (same-origin `/ws`) and `window.fetch` (same-origin `/api/*`)
 * to the offline LocalClubHost when running inside the standalone Android Fold8 APK.
 */
export function installLocalAndroidEngine(): LocalClubHost {
  const host = new LocalClubHost({ seedDefaultBots: true });
  if (installed || typeof window === 'undefined') {
    return host;
  }
  installed = true;

  const OriginalWebSocket = window.WebSocket;
  const OriginalFetch = window.fetch.bind(window);

  class LocalWebSocketImpl {
    public static readonly CONNECTING = 0;
    public static readonly OPEN = 1;
    public static readonly CLOSING = 2;
    public static readonly CLOSED = 3;
    public readonly CONNECTING = 0;
    public readonly OPEN = 1;
    public readonly CLOSING = 2;
    public readonly CLOSED = 3;

    public readyState = 0;
    public url = '';
    public onopen: ((ev: Event) => void) | null = null;
    public onmessage: ((ev: MessageEvent) => void) | null = null;
    public onclose: ((ev: CloseEvent) => void) | null = null;
    public onerror: ((ev: Event) => void) | null = null;
    private listeners = new Map<string, Set<EventListener>>();
    private conn: LocalClientConnection | null = null;

    constructor(url: string | URL, protocols?: string | string[]) {
      const urlStr = String(url);
      let parsed: URL | null = null;
      try {
        parsed = new URL(urlStr, window.location.href);
      } catch {
        parsed = null;
      }

      const isLocalWs =
        Boolean(parsed) &&
        parsed!.pathname === '/ws' &&
        (parsed!.host === window.location.host || parsed!.hostname === 'appassets.androidplatform.net');

      if (!isLocalWs) {
        return new OriginalWebSocket(url, protocols) as unknown as LocalWebSocketImpl;
      }

      this.url = urlStr;
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.conn = host.connect((payload) => {
          queueMicrotask(() => {
            if (this.readyState !== 1) return;
            const ev = new MessageEvent('message', { data: JSON.stringify(payload) });
            this.onmessage?.(ev);
            this.dispatch('message', ev);
          });
        });
        const openEv = new Event('open');
        this.onopen?.(openEv);
        this.dispatch('open', openEv);
      });
    }

    public send(data: string): void {
      if (this.readyState !== 1 || !this.conn) return;
      try {
        const parsed = JSON.parse(data) as ClientWsMessage;
        this.conn.sendToServer(parsed);
      } catch {
        // Ignore malformed local payload
      }
    }

    public close(code = 1000, reason = ''): void {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.conn?.close();
      this.conn = null;
      const closeEv =
        typeof CloseEvent !== 'undefined'
          ? new CloseEvent('close', { code, reason, wasClean: true })
          : (new Event('close') as CloseEvent);
      this.onclose?.(closeEv);
      this.dispatch('close', closeEv);
    }

    public addEventListener(type: string, listener: EventListener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }

    public removeEventListener(type: string, listener: EventListener): void {
      this.listeners.get(type)?.delete(listener);
    }

    private dispatch(type: string, ev: Event): void {
      const set = this.listeners.get(type);
      if (!set) return;
      for (const fn of set) {
        fn(ev);
      }
    }
  }

  window.WebSocket = LocalWebSocketImpl as unknown as typeof WebSocket;

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return OriginalFetch(input, init);
    }

    const isSameOriginApi =
      parsed.pathname.startsWith('/api/') &&
      (parsed.origin === window.location.origin || parsed.hostname === 'appassets.androidplatform.net');

    if (!isSameOriginApi) {
      return OriginalFetch(input, init);
    }

    let bodyObj: Record<string, unknown> | undefined;
    if (typeof init?.body === 'string') {
      try {
        bodyObj = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        bodyObj = undefined;
      }
    }
    const res = await host.handleHttpRequest(parsed.pathname, init?.method ?? 'GET', bodyObj);
    return new Response(JSON.stringify(res.json), {
      status: res.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  return host;
}
