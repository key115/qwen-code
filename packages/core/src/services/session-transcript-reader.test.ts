/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// session-transcript-reader.ts の SessionTranscriptReader（セッション履歴 JSONL の読み取り器）の単体テスト。
// 会話履歴ファイル（~/.qwen/.../chats/<sessionId>.jsonl）を「ページ単位」「ターン単位」で読み出す処理、
// 署名付きカーソル（cursor）によるページング、インデックスキャッシュ（LRU + バイト予算）、
// セッション復元用プロジェクション（readRestoreProjection）、最終ユーザー発話時刻（getLastUserPromptAt）と
// その永続サイドカー（.prompt-time.json）、Managed セッション（ジャーナル形式）対応などを網羅的に検証する。
// 本番では packages/cli/src/serve/routes/session.ts（デーモンの HTTP ルート）や
// packages/core/src/services/sessionService.ts から呼ばれ、Web UI 等の履歴表示・セッション再開に影響する。
// テストは一時ディレクトリに実際の JSONL ファイルを書き、本物のファイル I/O で読み取る（一部の fs 関数のみモック）。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import {
  appendPermissionContext,
  getPermissionContextSnapshot,
} from '../core/permission-context.js';

// 【補足】vi.hoisted() はモック定義（vi.mock のファクトリー）より先に評価される変数を作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const をファクトリー内で参照できない。
// - mockDebugLogger: デバッグログ出力を捕捉し、「スキップ理由」ログの検証（expectSkipLogged）に使う。
// - mockAddDaemonRequestAttribute: デーモンのトレース属性（telemetry）の記録を検証するためのスパイ。
// - statFault: fs.stat に故障を注入するための設定（inode を 0 にする / 次回だけ失敗 / 一時停止 /
//   特定パスの N 回目で失敗 / N 回目の直前に任意処理を割り込ませる）。競合状態の再現に使う。
// - projectionReads: Managed セッションのメッセージ投影読み取り回数・一時停止・タイトル差し替え・
//   maxBodyBytes（本文読み取り上限）の受け渡しを観測するための状態。
const {
  mockDebugLogger,
  mockAddDaemonRequestAttribute,
  statFault,
  projectionReads,
} = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  mockAddDaemonRequestAttribute: vi.fn(),
  statFault: {
    zeroInode: false,
    failNextWith: null as null | string,
    pauseNext: null as null | Promise<void>,
    pathCalls: new Map<string, number>(),
    failOnCall: null as null | { path: string; call: number; code: string },
    beforeCall: null as null | {
      path: string;
      call: number;
      action: () => Promise<void>;
    },
  },
  projectionReads: {
    count: 0,
    pause: null as null | Promise<void>,
    titleInfo: null as null | { title?: string; source?: 'auto' | 'manual' },
    lastMaxBodyBytes: undefined as number | undefined,
  },
}));

// 【補足】Managed セッションのメッセージ投影モジュールを部分モックする。
// 実装（actual）はそのまま使いつつ readManagedSessionRecordsAndTitle だけを包み、
// 呼び出し回数・maxBodyBytes の記録、任意の一時停止（並行処理の再現）、titleInfo の差し替えを可能にする。
vi.mock(
  '../managed-runtime/managed-session-message-projection.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../managed-runtime/managed-session-message-projection.js')
      >();
    return {
      ...actual,
      readManagedSessionRecordsAndTitle: async (
        options: Parameters<typeof actual.readManagedSessionRecordsAndTitle>[0],
      ) => {
        projectionReads.count++;
        projectionReads.lastMaxBodyBytes = options.maxBodyBytes;
        if (projectionReads.pause) {
          const pause = projectionReads.pause;
          projectionReads.pause = null;
          await pause;
        }
        const result = await actual.readManagedSessionRecordsAndTitle(options);
        return projectionReads.titleInfo
          ? { ...result, titleInfo: projectionReads.titleInfo }
          : result;
      },
    };
  },
);

// 【補足】デバッグロガーをモックに差し替え、出力内容をテストから参照できるようにする。
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

// 【補足】デーモンのトレース属性記録をスパイに差し替える（復元時の属性値を expectRestoreAttribute で検証）。
vi.mock('../telemetry/daemon-tracing.js', () => ({
  addDaemonRequestAttribute: mockAddDaemonRequestAttribute,
}));

// 【補足】node:fs/promises を部分モックする。open はスパイ化のみ、stat は statFault の設定に従って
// 一時停止・失敗・inode 0 化などの故障を注入する。パスごとの呼び出し回数も記録し、
// 「このパスの 3 回目の stat で失敗させる」といった精密な競合シナリオを作れるようにしている。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const target = String(args[0]);
      const calls = (statFault.pathCalls.get(target) ?? 0) + 1;
      statFault.pathCalls.set(target, calls);
      if (
        statFault.beforeCall &&
        statFault.beforeCall.path === target &&
        statFault.beforeCall.call === calls
      ) {
        const { action } = statFault.beforeCall;
        statFault.beforeCall = null;
        await action();
      }
      if (statFault.pauseNext) {
        const pause = statFault.pauseNext;
        statFault.pauseNext = null;
        await pause;
      }
      if (statFault.failNextWith) {
        const code = statFault.failNextWith;
        statFault.failNextWith = null;
        const error = new Error(
          `injected stat failure ${code}`,
        ) as NodeJS.ErrnoException;
        error.code = code;
        throw error;
      }
      if (
        statFault.failOnCall &&
        statFault.failOnCall.path === target &&
        statFault.failOnCall.call === calls
      ) {
        const code = statFault.failOnCall.code;
        statFault.failOnCall = null;
        const error = new Error(
          `injected stat failure ${code}`,
        ) as NodeJS.ErrnoException;
        error.code = code;
        throw error;
      }
      const result = await actual.stat(...args);
      if (statFault.zeroInode) {
        Object.defineProperty(result, 'ino', { value: 0 });
      }
      return result;
    },
  };
});

// 【補足】ここからの import は vi.mock の後に書かれているが、ESM の import は巻き上げられるため実行順は同じ。
// vi.mock も巻き上げられるので、これらのモジュールはモック済みの fs/promises 等を使う。
import {
  appendAutoMemorySnapshot,
  getAutoMemorySnapshot,
} from '../memory/request-context.js';
import { Storage } from '../config/storage.js';
import { localManagedSessionKey } from '../utils/sessionStorageUtils.js';
import { LocalJsonlManagedSessionJournalStore } from '../managed-runtime/local-jsonl-managed-session-journal-store.js';
import {
  LocalManagedSessionAuthority,
  readManagedSessionLog,
} from '../managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '../managed-runtime/managed-session-resources.js';
import {
  assertManagedSessionDurableRef,
  managedSessionReaderFacingBody,
} from '../managed-runtime/managed-session-records.js';
import { ManagedSessionMessageProjection } from '../managed-runtime/managed-session-message-projection.js';
import type { Config } from '../config/config.js';
import { CompressionStatus } from '../core/turn.js';
import { detectTurnInterruption } from '../core/turn-interruption.js';
import {
  isApiHistoryDirectoryContext,
  markApiHistoryDirectoryContext,
} from '../utils/api-history-metadata.js';
import {
  SessionSourceService,
  type SessionSourcesSnapshot,
} from './session-sources.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import {
  buildSessionHistoryFromConversation,
  getApiHistoryPromptId,
} from './session-api-history.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  buildApiHistoryFromConversation,
  getResumeTokenCounts,
  SessionService,
} from './sessionService.js';
import { collectSessionTurnState } from './session-turn-state.js';
import { recoverGoalFromRecords } from '../goals/goal-persistence.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from './session-artifact-persistence.js';
import {
  clearSessionTranscriptIndexCacheEntriesForTest,
  encodeSessionTranscriptCursor,
  getSessionTranscriptBuildSemaphoreStatsForTest,
  getSessionTranscriptIndexCacheStatsForTest,
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  isReplayTurnStartType,
  SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES,
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SESSION_TRANSCRIPT_MAX_INDEX_ESTIMATE_BYTES,
  SESSION_TRANSCRIPT_MAX_LINE_BYTES,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptCooperativeReadBudgetForTest,
  setSessionTranscriptExpandedPageBytesForTest,
  setSessionTranscriptMaxAllReplayBytesForTest,
  setSessionTranscriptMaxConcurrentBuildsForTest,
  setSessionTranscriptMaxIndexEstimateBytesForTest,
  setSessionTranscriptMaxLineBytesForTest,
  setSessionTranscriptMaxPromptTailRecordsForTest,
  setSessionTranscriptIndexBuildCompleteHookForTest,
  setSessionTranscriptIndexBuildModeHookForTest,
  setSessionTranscriptIndexCacheMaxBytesForTest,
  setSessionTranscriptIndexCacheOversizedMaxBytesForTest,
  setSessionTranscriptPromptTimeScanModeHookForTest,
  setSessionTranscriptReadStreamBytesHookForTest,
  setSessionTranscriptSelectedLineReadHookForTest,
  SessionTranscriptCursorCodec,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  SessionTranscriptReader,
  type PromptTimeScanModeEvent,
  type SelectiveSessionRestoreOptions,
  type SessionTranscriptCursorState,
  type SessionTranscriptReadPageOptions,
  type SessionTranscriptRecordPage,
  type TranscriptIndexBuildModeEvent,
  type TranscriptReadStreamBytesEvent,
} from './session-transcript-reader.js';
import {
  decodePromptUuidBloom,
  promptUuidBloomMayContain,
  sessionPromptTimeSidecarPath,
} from './session-prompt-time-sidecar.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】よく使うエラークラスと固定時刻の短縮名。
// BadCursor = 不正カーソル、Unavailable = スナップショット（凍結した読み取り時点のファイル状態）が利用不可。
const BadCursor = InvalidSessionTranscriptCursorError;
const Unavailable = SessionTranscriptSnapshotUnavailableError;
const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:00:01.000Z';

// 【補足】Promise が指定クラスのインスタンスで reject されることを検証するヘルパー。
// `abstract new (...args: never[]) => unknown` は「任意のコンストラクタ型（抽象クラス含む）」を表す TypeScript の型。
function rejectsWith(
  promise: Promise<unknown>,
  error: abstract new (...args: never[]) => unknown,
) {
  return expect(promise).rejects.toBeInstanceOf(error);
}

/** A v2 goal_state payload with the given objective, as the runtime journals it. （ランタイムがジャーナルに書くのと同じ形の、指定 objective を持つ v2 goal_state ペイロード） */
function goalStatePayload(
  objective: string,
  recordId: string | null = 'cursor',
  goalId = `goal-${objective.replace(/\W+/g, '-')}`,
  turnCount = 0,
): GoalStateRecordPayloadV2 {
  return {
    v: 2,
    cause: 'create',
    snapshot: {
      v: 2,
      activity: 'idle',
      goal: {
        goalId,
        revision: 1,
        objective,
        status: 'active',
        evidenceCursor: { recordId },
        turnCount,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    },
  };
}

// 【補足】レコード配列から uuid の配列を取り出す。`?.` により undefined のときは undefined を返す。
const uuids = (records?: ReadonlyArray<{ uuid: string }>) =>
  records?.map((item) => item.uuid);

/** Total JSON byte length of the given records, as the reader counts them. （指定レコード群の JSON バイト長の合計。リーダーが数えるのと同じ数え方） */
const jsonBytes = (...items: unknown[]) =>
  items.reduce<number>(
    (total, item) => total + Buffer.byteLength(JSON.stringify(item)),
    0,
  );

/** One JSONL line holding the given records glued together. （指定レコード群を連結して 1 行にした JSONL 行。複数レコードが改行なしで「くっついた」破損行の再現に使う） */
const jsonLine = (...items: unknown[]) =>
  items.map((item) => JSON.stringify(item)).join('') + '\n';

/** Rewrites a base64url JSON token's fields without re-signing it. （base64url の JSON トークンのフィールドを書き換える。再署名しないので改ざん検出テストに使う） */
const forgeToken = (
  token: string,
  patch: (decoded: Record<string, unknown>) => Record<string, unknown>,
) =>
  Buffer.from(
    JSON.stringify(
      patch(JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))),
    ),
    'utf8',
  ).toString('base64url');

// 【補足】UserPromptSubmit フックが付与する制御用コンテキストのタグで包む。
// 制御用テキストがナビゲーション表示に漏れないことの検証に使う。
const controlContext = (text: string) =>
  `<qwen:user-prompt-submit-context>\n${text}\n</qwen:user-prompt-submit-context>`;

const TWO_TURNS = [
  'first prompt',
  'first answer',
  'second prompt',
  'second answer',
];

// 【補足】メインのテストスイート。各テストは一時ディレクトリをランタイムのベースディレクトリにし、
// 実ファイルとして JSONL を書いてからリーダーで読み取る。
// NONE / all / recent は readRestoreProjection の replay オプション（復元時に UI へ再生するレコードの範囲）。
describe('SessionTranscriptReader', () => {
  let runtimeDir: string;
  let workspaceDir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const otherSessionId = '660e8400-e29b-41d4-a716-446655440000';
  const NONE = { replay: { kind: 'none' } } as const;
  const BACK = { direction: 'backward' } as const;
  const all = (hideInheritedHistory: boolean) => ({
    replay: { kind: 'all' as const, hideInheritedHistory },
  });
  const recent = (limit = 2, hideInheritedHistory = false) => ({
    replay: { kind: 'recent' as const, limit, hideInheritedHistory },
  });

  // 【補足】各テスト前: モックをクリアし、一時ディレクトリを作って Storage のベースディレクトリに設定する。
  beforeEach(async () => {
    vi.clearAllMocks();
    runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-transcript-reader-'),
    );
    workspaceDir = path.join(runtimeDir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    Storage.setRuntimeBaseDir(runtimeDir, workspaceDir);
  });

  // 【補足】各テスト後: 故障注入の状態とモジュール内のグローバルキャッシュ（インデックスキャッシュ）を
  // リセットし、一時ディレクトリを削除する。キャッシュはモジュールスコープなので戻さないとテスト間で汚染される。
  afterEach(async () => {
    statFault.zeroInode = false;
    statFault.failNextWith = null;
    statFault.pauseNext = null;
    statFault.pathCalls.clear();
    statFault.failOnCall = null;
    statFault.beforeCall = null;
    projectionReads.pause = null;
    projectionReads.titleInfo = null;
    projectionReads.lastMaxBodyBytes = undefined;
    resetSessionTranscriptIndexCacheForTest();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】生のテキストをセッションのトランスクリプトファイル（chats/<sessionId>.jsonl）として書き込み、パスを返す。
  async function writeRawTranscript(
    text: string,
    targetSessionId = sessionId,
  ): Promise<string> {
    const chatsDir = path.join(
      new Storage(workspaceDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const filePath = path.join(chatsDir, `${targetSessionId}.jsonl`);
    await fs.writeFile(filePath, text, 'utf8');
    return filePath;
  }

  const writeRecords = (records: ChatRecord[], targetSessionId = sessionId) =>
    writeRawTranscript(
      records.map((item) => jsonLine(item)).join(''),
      targetSessionId,
    );

  const appendRecords = (filePath: string, ...records: ChatRecord[]) =>
    fs.appendFile(filePath, records.map((item) => jsonLine(item)).join(''));

  // Monotonic, always-valid ISO 8601 timestamps in call order. Deriving the
  // seconds from `text.length` produced invalid values (`00:00:013`) once a
  // text reached 10+ chars; base + per-record offset stays valid at any count.
  //
  // 日本語
  // 呼び出し順に単調増加する、常に有効な ISO 8601 タイムスタンプ。以前は `text.length` から秒を
  // 作っていたため、テキストが 10 文字以上になると無効な値（`00:00:013`）になった。
  // 基準時刻 + レコードごとのオフセットなら、何件でも有効なまま。
  const RECORD_BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
  let recordSeq = 0;
  // 【補足】テスト用 ChatRecord を作る基本ヘルパー。uuid が 'a' で始まれば assistant、それ以外は user として作る。
  function record(
    uuid: string,
    parentUuid: string | null,
    text: string,
    targetSessionId = sessionId,
  ): ChatRecord {
    return {
      uuid,
      parentUuid,
      sessionId: targetSessionId,
      timestamp: new Date(RECORD_BASE_MS + recordSeq++ * 1000).toISOString(),
      type: uuid.startsWith('a') ? 'assistant' : 'user',
      provenance: uuid.startsWith('a') ? 'assistant_output' : 'real_user',
      cwd: workspaceDir,
      version: '1.0.0',
      message: {
        role: uuid.startsWith('a') ? 'model' : 'user',
        parts: [{ text }],
      },
    };
  }

  /** u1, a1, u2, a2, ... each the child of the one before, with these texts. （u1, a1, u2, a2, ... と、それぞれ直前のレコードの子として指定テキストで連鎖させる） */
  function chain(...texts: string[]): ChatRecord[] {
    const id = (i: number) => `${i % 2 ? 'a' : 'u'}${Math.floor(i / 2) + 1}`;
    return texts.map((text, i) => record(id(i), i ? id(i - 1) : null, text));
  }

  /** `${prefix}${from..to}`, each the child of the one before; the first's parent is `parentUuid`. （`${prefix}${from..to}` を直前のレコードの子として連鎖させる。先頭の親は `parentUuid`） */
  function linear(
    prefix: string,
    from: number,
    to: number,
    parentUuid: string | null,
    text: (i: number) => string,
    targetSessionId = sessionId,
  ): ChatRecord[] {
    const records: ChatRecord[] = [];
    for (let i = from; i <= to; i++) {
      const parent = i === from ? parentUuid : `${prefix}${i - 1}`;
      records.push(record(`${prefix}${i}`, parent, text(i), targetSessionId));
    }
    return records;
  }

  /** One prompt followed by a single long turn of `count` assistant records. （1 つのプロンプトの後に `count` 件の assistant レコードからなる長い 1 ターンが続く） */
  const longTurn = (count: number, text: (i: number) => string) => [
    record('u1', null, 'prompt'),
    ...linear('a', 1, count, 'u1', text),
  ];

  // 【補足】96 KiB のレコードを連鎖させ、指定バイト数以上の大きなトランスクリプトを書く（サイズ上限テスト用）。
  async function writeLargeTranscript(sizeBytes: number): Promise<{
    filePath: string;
    recordCount: number;
  }> {
    const lines: ChatRecord[] = [];
    let parent: string | null = null;
    let writtenBytes = 0;
    for (let i = 0; writtenBytes < sizeBytes; i++) {
      const uuid = `oversized-${i}`;
      const current = record(uuid, parent, 'x'.repeat(96 * 1024));
      lines.push(current);
      writtenBytes += Buffer.byteLength(JSON.stringify(current)) + 1;
      parent = uuid;
    }
    return {
      filePath: await writeRecords(lines),
      recordCount: lines.length,
    };
  }

  /** A system record: `record()` with type `system` and no message. （system レコード: type を `system` にし message を持たない `record()`） */
  function sys(
    uuid: string,
    parentUuid: string | null,
    subtype: string,
    systemPayload?: unknown,
    extra: Partial<ChatRecord> = {},
  ): ChatRecord {
    return {
      ...record(uuid, parentUuid, ''),
      type: 'system',
      subtype,
      message: undefined,
      ...extra,
      ...(systemPayload !== undefined ? { systemPayload } : {}),
    } as ChatRecord;
  }

  /** `record()` (message kept) tagged with a subtype and optional payload. （message を残した `record()` に subtype と任意のペイロードを付けたもの） */
  const sub = (
    uuid: string,
    parentUuid: string | null,
    text: string,
    subtype: string,
    systemPayload?: unknown,
  ) =>
    ({
      ...record(uuid, parentUuid, text),
      subtype,
      ...(systemPayload !== undefined ? { systemPayload } : {}),
    }) as ChatRecord;

  /** A `session_source` record that, unlike `sys()`, keeps its message. （`sys()` と違い message を保持する `session_source` レコード） */
  const sourceRecord = (
    uuid: string,
    parentUuid: string | null,
    text: string,
    systemPayload?: unknown,
  ) =>
    ({
      ...sub(uuid, parentUuid, text, 'session_source', systemPayload),
      type: 'system',
    }) as ChatRecord;

  /** Marks a record as inherited from a parent session under the same uuid. （同じ uuid のまま親セッションから継承されたレコードとして印を付ける。フォークしたセッションの再現用） */
  const inherited = (
    item: ChatRecord,
    parentSessionId = 'parent-session',
  ): ChatRecord => ({
    ...item,
    forkedFrom: { sessionId: parentSessionId, messageUuid: item.uuid },
  });

  // 【補足】ブランチポイント（巻き戻し可能地点）を示す branch_checkpoint システムレコード。
  const branchCheckpoint = (uuid: string) =>
    sys(uuid, 'a1', 'branch_checkpoint', {
      v: 1,
      startExclusiveRecordUuid: null,
      assistantRecordUuid: 'a1',
    });

  // 【補足】チャット圧縮（chat_compression）レコードの systemPayload に入れる圧縮済み履歴。
  const compressedTurn = () => ({
    compressedHistory: [
      userText('compressed prompt'),
      modelText('compressed answer'),
    ],
    info: { newTokenCount: 20, newTokenCountIsEstimated: false },
  });

  const artifactId = (url: string) =>
    stableSessionArtifactId(sessionId, `url:${url}`);

  /** A one-change `session_artifact_event` payload creating a link artifact. （リンク成果物（artifact）を 1 件作成する変更だけを持つ `session_artifact_event` ペイロード） */
  function artifactEvent(
    url: string,
    title: string,
    recordedAt = T1,
    at = recordedAt,
    sequence = 1,
  ) {
    const id = artifactId(url);
    return {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence,
      recordedAt,
      changes: [
        {
          action: 'created',
          artifactId: id,
          artifact: {
            id,
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title,
            url,
            retention: 'restorable',
            clientRetained: true,
            createdAt: at,
            updatedAt: at,
            persistedAt: at,
          },
        },
      ],
    };
  }

  // 【補足】ツール呼び出し（functionCall）を持つ assistant レコードと、その結果（functionResponse）の
  // tool_result レコードを作るヘルパー。呼び出しと結果は callId で対応付けられる。
  function toolCallRecord(
    uuid: string,
    parentUuid: string,
    callId: string,
    name = 'run_shell_command',
    args: Record<string, unknown> = {},
  ): ChatRecord {
    return {
      ...record(uuid, parentUuid, ''),
      message: {
        role: 'model',
        parts: [{ functionCall: { name, id: callId, args } }],
      },
    };
  }

  function toolResultRecord(
    uuid: string,
    parentUuid: string,
    callId: string,
    output = 'ok',
  ): ChatRecord {
    return {
      ...record(uuid, parentUuid, ''),
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'run_shell_command',
              id: callId,
              response: { output },
            },
          },
        ],
      },
      toolCallResult: { callId, status: 'success' },
    };
  }

  /** ar0..ar{count-1}: a contiguous tool_result run for call-1 under `parent`. （ar0..ar{count-1}: `parent` 配下にある call-1 の連続した tool_result の並び） */
  const resultRun = (count: number, parent: string, output?: string) =>
    Array.from({ length: count }, (_, i) =>
      toolResultRecord(`ar${i}`, i ? `ar${i - 1}` : parent, 'call-1', output),
    );

  /** A prompt and one call (ac1) owning a run of `count` results. （プロンプトと、`count` 件の結果を持つ 1 つの呼び出し（ac1）） */
  const callWithResults = (count: number) => [
    record('u1', null, 'prompt'),
    toolCallRecord('ac1', 'u1', 'call-1'),
    ...resultRun(count, 'ac1'),
  ];

  /** A prompt, a tool call (a-tool), its result (t1), and a final answer. （プロンプト、ツール呼び出し（a-tool）、その結果（t1）、最終回答） */
  const toolTurn = (prompt: string, answerUuid: string, answer: string) => [
    record('u1', null, prompt),
    record('a-tool', 'u1', 'call tool'),
    { ...record('t1', 'a-tool', 'tool result'), type: 'tool_result' as const },
    record(answerUuid, 't1', answer),
  ];

  function encodeCursor(state: SessionTranscriptCursorState): string {
    return encodeSessionTranscriptCursor(state, workspaceDir);
  }

  // 【補足】よく使う操作の短縮ヘルパー群。
  // - svc(): SessionService（リーダーを内部で使う上位サービス）を作る
  // - newReader()/readPage(): 新しいリーダーでページを読む（キャッシュはモジュール共有なので別インスタンスでも共有される）
  // - readAfter(): 指定カーソル状態から続きを読む
  // - coldProjection(): 復元用プロジェクションを読む（cold = キャッシュに頼らずファイルから組み立てる）
  // - turnIndex(): ターン一覧（ナビゲーション用インデックス）のページを読む
  // - loadAndRestore(): 従来のフルローダー（loadSession）と新しい復元プロジェクションを並べて取得し比較に使う
  const svc = () =>
    new SessionService(workspaceDir, { runtimeBaseDir: runtimeDir });
  const newReader = () => new SessionTranscriptReader(workspaceDir);
  const readPage = (options?: SessionTranscriptReadPageOptions) =>
    newReader().readPage(sessionId, options);
  const readAfter = (
    reader: SessionTranscriptReader,
    state: SessionTranscriptCursorState,
    options: SessionTranscriptReadPageOptions = {},
  ) => reader.readPage(sessionId, { ...options, cursor: encodeCursor(state) });
  const coldProjection = (options: SelectiveSessionRestoreOptions = NONE) =>
    newReader().readRestoreProjection(sessionId, options);
  const turnIndex = (options?: { limit?: number }) =>
    newReader().readTurnIndexPage(sessionId, options);
  const loadAndRestore = (service = svc()) =>
    Promise.all([
      service.loadSession(sessionId),
      service.readRestoreProjection(sessionId, NONE),
    ]);

  /** The cold runtime state and the live projection, read in that order. （cold なランタイム状態とライブのプロジェクションを、この順で読む） */
  async function restoredAndLive(service: SessionService) {
    const restored = await service.readRestoreProjection(sessionId, NONE);
    const live = await service.readLiveRestoreProjection(sessionId, NONE);
    return [restored?.runtime, live] as const;
  }

  // 【補足】ソース一覧（sourcesSnapshot）が「利用不可」と判定されていることを検証する。
  function expectSourcesUnavailable(
    ...states: Array<
      { sourcesUnavailable?: boolean; sourcesSnapshot?: unknown } | undefined
    >
  ) {
    for (const state of states) {
      expect(state?.sourcesUnavailable).toBe(true);
      expect(state?.sourcesSnapshot).toBeUndefined();
    }
  }

  // 【補足】persist コールバックでスナップショットを捕捉できる SessionSourceService を作る。
  const sourceService = (persist: (snapshot: SessionSourcesSnapshot) => void) =>
    new SessionSourceService({
      sessionId,
      workspaceCwd: () => workspaceDir,
      load: async () => ({}),
      persist: async (snapshot) => {
        persist(snapshot);
      },
    });

  // 【補足】ページのレコード uuid 列と hasMore（さらに古い/新しいページがあるか）をまとめて検証する。
  function expectPage(
    page: SessionTranscriptRecordPage,
    ids: string[],
    hasMore: boolean,
  ) {
    expect(uuids(page.records)).toEqual(ids);
    expect(page.hasMore).toBe(hasMore);
  }

  /** Writes a chain of these texts and reads its first one-record page. （指定テキストの連鎖を書き込み、1 レコードだけの最初のページを読む） */
  async function firstPage(...texts: string[]) {
    const filePath = await writeRecords(chain(...texts));
    const reader = newReader();
    const first = await reader.readPage(sessionId, { limit: 1 });
    return { filePath, reader, first, state: first.nextCursorState! };
  }

  /**
   * Follows `beforeRecordId` anchors (the client's pagination shape) from
   * `page` until no older page remains, asserting the page count stays under
   * `maxPages`. Returns every uuid seen, `page` included.
   *
   * 日本語
   * `page` から `beforeRecordId` アンカー（クライアントのページングと同じ形）をたどり、
   * それより古いページがなくなるまで読み進める。ページ数が `maxPages` 未満であることを検証し、
   * `page` を含め見たすべての uuid を返す。
   * 【補足】後方ページングが無限ループせず、全レコードを漏れなく辿れることの確認に使う。
   */
  async function chainBackward(
    reader: SessionTranscriptReader,
    page: SessionTranscriptRecordPage,
    options: SessionTranscriptReadPageOptions,
    maxPages: number,
    check?: (next: SessionTranscriptRecordPage) => void,
  ): Promise<Set<string>> {
    const seen = new Set(uuids(page.records));
    let boundary = page.records.at(0)?.uuid;
    for (let pages = 2; boundary !== undefined; pages++) {
      const next = await reader.readPage(sessionId, {
        beforeRecordId: boundary,
        ...options,
      });
      check?.(next);
      for (const item of next.records) seen.add(item.uuid);
      boundary = next.hasMore ? next.records.at(0)?.uuid : undefined;
      expect(pages).toBeLessThan(maxPages);
    }
    return seen;
  }

  // 【補足】デバッグログに「backward <step> skipped ... reason=<reason>」が出たことを検証する。
  const expectSkipLogged = (step: string, reason: string) =>
    expect(
      mockDebugLogger.debug.mock.calls.some(
        (args) =>
          String(args[0]).includes(`backward ${step} skipped`) &&
          String(args[0]).includes(`reason=${reason}`),
      ),
    ).toBe(true);

  // 【補足】インデックスキャッシュが空（エントリ 0・バイト 0）であることを検証する。
  const expectEmptyCache = () =>
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
      entries: 0,
      byteSize: 0,
    });

  // 【補足】復元時にデーモンのトレース属性 `qwen-code.daemon.session_restore.<name>` が記録されたことを検証する。
  const expectRestoreAttribute = (name: string, value: unknown) =>
    expect(mockAddDaemonRequestAttribute).toHaveBeenCalledWith(
      `qwen-code.daemon.session_restore.${name}`,
      value,
    );

  // 【補足】指定ファイルのインデックス構築完了回数を数えるフックを設定する。
  // キャッシュが効いて再構築（フルスキャン）が起きていないことの検証に多用する。
  function countBuilds(filePath: string) {
    const builds = { count: 0 };
    setSessionTranscriptIndexBuildCompleteHookForTest((builtPath) => {
      if (builtPath === filePath) builds.count++;
    });
    return builds;
  }

  // 【補足】mtime（最終更新時刻）を固定値にする。同サイズ書き換えを mtime では検出できない状況を作るため。
  const pinMtime = (filePath: string) => {
    const fixed = new Date('2026-02-02T02:02:02.000Z');
    return fs.utimes(filePath, fixed, fixed);
  };

  // 【補足】Managed セッションはジャーナル形式（イベント + コミット）で記録され、本文は別リソースに置かれる。
  // ここでは書き込みリース（writer lease）を取得 → authority を開く → 投影（projection）経由で
  // commitMessage を発行、という本番と同じ経路でフィクスチャを作る。
  /** A Managed log with these records committed; the caller closes the authority. （指定レコードをコミットした Managed ログ。authority のクローズは呼び出し側が行う） */
  async function openManagedFixture(
    texts: Array<{ uuid: string; parent: string | null; text: string }>,
  ) {
    const file = await writeRawTranscript('');
    const sessionKey = localManagedSessionKey(workspaceDir, sessionId);
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: runtimeDir,
      sessionKey,
    });
    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: runtimeDir,
      sessionId,
      transcriptPath: file,
    });
    const reference = {
      resourceId: 'test-ref',
      kind: 'test',
      schemaVersion: 1,
      byteLength: 4,
      digest: 'e'.repeat(64),
    };
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: workspaceDir,
      version: 'test',
      resources: store,
      create: {
        definitionRef: reference,
        rootSnapshotRef: reference,
        createdBy: 'daemon',
      },
    });
    const projection = new ManagedSessionMessageProjection(authority, store);
    const commit = (uuid: string, parent: string | null, text: string) =>
      projection.commit(
        {
          operation: 'commitMessage',
          commandId: uuid,
          sessionKey,
          contentDigest: 'e'.repeat(64),
        },
        { record: record(uuid, parent, text) },
        { class: 'trusted_entry' },
      );
    for (const item of texts) await commit(item.uuid, item.parent, item.text);
    return { file, authority, commit, store, sessionKey };
  }

  /** Same inode, byte length and (pinned) mtime, but u1 renamed to x1. （inode・バイト長・（固定した）mtime は同じだが、u1 を x1 にリネームしたもの） */
  async function renameU1InPlace(filePath: string, initial: string) {
    await fs.writeFile(
      filePath,
      initial.replace('"uuid":"u1"', '"uuid":"x1"'),
      'utf8',
    );
    await pinMtime(filePath);
  }

  // 【補足】カーソル署名鍵ファイルのパス。カーソルはこの鍵で HMAC 署名され、改ざん検出に使われる。
  const cursorKeyPath = () =>
    path.join(
      new Storage(workspaceDir).getProjectDir(),
      'session-transcript-cursor-key',
    );

  // 【補足】完了済みスラッシュコマンド（/docs など）の復元が、従来ローダー（loadSession）と
  // 復元プロジェクションで一致することを、直前にチャット圧縮がある場合/ない場合の両方で検証する。
  // 結果フェーズだけのコマンドはモデル履歴に入らず、invocation（sentToModel: true）があると
  // ユーザー発話が履歴に入り「中断されたプロンプト」と判定されることも確認している。
  it.each([false, true])(
    'restores completed slash commands consistently with compression=%s',
    async (compressed) => {
      const answer = record('a1', null, 'previous answer');
      const prefix: ChatRecord = compressed
        ? {
            ...answer,
            type: 'system',
            subtype: 'chat_compression',
            message: undefined,
            systemPayload: {
              info: {
                originalTokenCount: 100,
                newTokenCount: 50,
                compressionStatus: CompressionStatus.COMPRESSED,
              },
              compressedHistory: [answer.message!],
            },
          }
        : answer;
      const user = record('u1', 'a1', '/docs');
      const output = sys('output', 'u1', 'slash_command', {
        phase: 'result',
        rawCommand: '/docs',
        outputHistoryItems: [{ type: 'assistant', text: 'Documentation URL' }],
      });
      await writeRecords([prefix, user, output]);
      const service = svc();
      const loaded = await service.loadSession(sessionId);
      const history = buildApiHistoryFromConversation(loaded!.conversation);
      expect(history).toEqual([answer.message]);
      expect(detectTurnInterruption(history).kind).toBe('none');
      for (const options of [NONE, all(false)]) {
        const projection = await service.readRestoreProjection(
          sessionId,
          options,
        );
        expect(projection?.runtime.apiHistory).toEqual(history);
        if (options.replay.kind === 'all') {
          expect(projection?.replay?.records).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ uuid: 'u1', message: user.message }),
              expect.objectContaining({
                uuid: 'output',
                systemPayload: output.systemPayload,
              }),
            ]),
          );
        }
      }

      const invocation: ChatRecord = {
        ...output,
        uuid: 'invocation',
        systemPayload: {
          phase: 'invocation',
          rawCommand: '/docs',
          sentToModel: true,
        },
      };
      await writeRecords([
        prefix,
        user,
        invocation,
        { ...output, parentUuid: 'invocation' },
      ]);
      const custom = await service.readRestoreProjection(sessionId, NONE);
      expect(
        custom?.runtime.apiHistory.map(({ role, parts }) => ({ role, parts })),
      ).toEqual([answer.message, user.message]);
      expect(custom?.runtime.apiHistory.map(getApiHistoryPromptId)).toEqual([
        undefined,
        'legacy-record:u1',
      ]);
      expect(detectTurnInterruption(custom!.runtime.apiHistory).kind).toBe(
        'interrupted_prompt',
      );
    },
  );

  // 【補足】getLastUserPromptAt（セッション一覧などで表示する「最後に人間が質問した時刻」）の検証群。
  // どのレコードを「人間の質問」と見なすか、キャッシュ・サイドカーとの整合性、競合時の振る舞いを確認する。
  describe('last user prompt timestamp', () => {
    // 【補足】有効なメインブランチ上の最後のユーザー発話（u2）を返し、捨てられた枝や、
    // 後続の通知・cron・ゴールランタイム由来の user ロールレコードは無視することを検証する。
    it('uses the effective main branch and ignores later non-user activity', async () => {
      const [u1, a1, u2, a2] = chain(...TWO_TURNS);
      const inactive = record('u-inactive', a1.uuid, 'discarded branch');
      const notification = {
        ...record('u-notice', a2.uuid, 'notice'),
        subtype: 'notification',
        provenance: 'system',
      } as ChatRecord;
      const cron = {
        ...record('u-cron', notification.uuid, 'cron'),
        subtype: 'cron',
      } as ChatRecord;
      const goal = {
        ...record('u-goal', cron.uuid, 'goal'),
        provenance: 'goal_runtime',
      } as ChatRecord;
      await writeRecords([u1, a1, u2, inactive, a2, notification, cron, goal]);
      expect(
        await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
          sessionId,
        ),
      ).toBe(u2.timestamp);
    });

    // 【補足】添付ファイルのみの発話、音声（realtime_message）、ターン途中の人間の追加入力も
    // 「人間の質問」として数えることを検証する。キャッシュをリセットして毎回読み直している。
    it('includes attachment-only, realtime and persisted human mid-turn input', async () => {
      const u1 = record('u1', null, '');
      u1.message = {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }],
      };
      const reader = new SessionTranscriptReader(workspaceDir);
      const file = await writeRecords([u1]);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(u1.timestamp);
      const realtime = {
        ...record('u-voice', u1.uuid, 'voice'),
        subtype: 'realtime_message',
      } as ChatRecord;
      await appendRecords(file, realtime);
      resetSessionTranscriptIndexCacheForTest();
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(
        realtime.timestamp,
      );
      const midTurn = {
        ...record('u-mid', realtime.uuid, 'human follow-up'),
        subtype: 'mid_turn_user_message',
      } as ChatRecord;
      await appendRecords(file, midTurn);
      resetSessionTranscriptIndexCacheForTest();
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(
        midTurn.timestamp,
      );
    });

    // 【補足】人間からのエージェントメンションは数えるが、外部エージェント由来（provenance: external_agent）は除外する。
    it('includes human agent mentions but excludes messages from external agents', async () => {
      const humanMention = {
        ...record('u-human-mention', null, 'question for the agent'),
        subtype: 'agent_mention',
      } as ChatRecord;
      const externalMention = {
        ...record('u-external-mention', humanMention.uuid, 'agent message'),
        subtype: 'agent_mention',
        provenance: 'external_agent',
      } as ChatRecord;
      await writeRecords([humanMention, externalMention]);
      expect(
        await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
          sessionId,
        ),
      ).toBe(humanMention.timestamp);
    });

    // 【補足】継承履歴・サイドチェーン・エージェント帰属・不正タイムスタンプのレコードはすべて除外され、
    // 代わりに古いものへフォールバックもせず undefined になることを検証する。
    it('omits inherited, sidechain, attributed-agent and invalid questions without a fallback', async () => {
      const inheritedQuestion = inherited(
        record('u1', null, 'parent question'),
      );
      const sidechain = {
        ...record('u-side', inheritedQuestion.uuid, 'side'),
        isSidechain: true,
      };
      const agent = {
        ...record('u-agent', sidechain.uuid, 'agent'),
        agentId: 'worker',
      };
      const invalid = {
        ...record('u-invalid', agent.uuid, 'bad clock'),
        timestamp: 'invalid',
      };
      await writeRecords([inheritedQuestion, sidechain, agent, invalid]);
      expect(
        await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
          sessionId,
        ),
      ).toBeUndefined();
    });

    // 【補足】provenance がない旧形式のレコードも受け入れ、未来の時刻もそのまま返す（補正しない）ことを検証する。
    it('accepts legacy questions and preserves valid future source timestamps', async () => {
      const legacy = {
        ...record('u1', null, 'legacy'),
        provenance: undefined,
        timestamp: '2099-01-01T00:00:00.000Z',
      };
      await writeRecords([legacy]);
      expect(
        await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
          sessionId,
        ),
      ).toBe(legacy.timestamp);
    });

    // 【補足】600 セッション分（512 行超）の時刻を setLastUserPromptAt で通知しても保持され、
    // preferCache: true の温まった読み取りでは fs.stat すら呼ばない（ファイルアクセスなし）ことを検証する。
    it('retains a full question index beyond 512 rows and reads warm scalars without filesystem work', async () => {
      const first = record('u1', null, 'first');
      const file = await writeRecords([first]);
      const reader = new SessionTranscriptReader(workspaceDir);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      const stat = await fs.stat(file);
      const statSpy = vi.spyOn(fs, 'stat').mockResolvedValue(stat);
      for (let i = 0; i < 600; i++)
        await reader.setLastUserPromptAt(
          `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          first.timestamp,
        );
      statSpy.mockClear();
      expect(
        await reader.getLastUserPromptAt(sessionId, 'active', {
          preferCache: true,
        }),
      ).toBe(first.timestamp);
      for (let i = 0; i < 600; i++)
        expect(
          await reader.getLastUserPromptAt(
            `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
            'active',
            {
              preferCache: true,
            },
          ),
        ).toBe(first.timestamp);
      expect(statSpy).not.toHaveBeenCalled();
      statSpy.mockRestore();
      const next = record('u2', first.uuid, 'new question');
      await appendRecords(file, next);
      await reader.setLastUserPromptAt(sessionId, next.timestamp);
      expect(
        await reader.getLastUserPromptAt(sessionId, 'active', {
          preferCache: true,
        }),
      ).toBe(next.timestamp);
    });

    // 【補足】cold 初期化（インデックス構築）中に他の 64 ワークスペースの読み取りでキャッシュ追い出しが起き、
    // 同時に新しい質問が通知されても、通知された新しい時刻が失われないことを検証する。
    it('keeps a notified question when scope eviction overlaps cold initialization', async () => {
      const first = record('u1', null, 'first');
      const next = record('u2', first.uuid, 'new question');
      const file = await writeRecords([first]);
      const reader = newReader();
      setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
        if (builtPath !== file) return;
        setSessionTranscriptIndexBuildCompleteHookForTest(() => {});
        for (let i = 0; i < 64; i++) {
          await new SessionTranscriptReader(
            path.join(runtimeDir, `other-${i}`),
            undefined,
            runtimeDir,
          )
            .getLastUserPromptAt(sessionId)
            .catch(() => undefined);
        }
        await appendRecords(file, next);
        await reader.setLastUserPromptAt(sessionId, next.timestamp);
      });
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
    });

    // 【補足】アーカイブ → 解除 → 質問追加 → 再アーカイブ → 削除 の流れで、アーカイブ側のメタデータが
    // 古いまま残らず更新されることを検証する。
    it('refreshes archived metadata after unarchive, another question and rearchive', async () => {
      const first = record('u1', null, 'first');
      const next = record('u2', first.uuid, 'new question');
      const file = await writeRecords([first]);
      const service = svc();
      const reader = newReader();
      expect((await service.archiveSessions([sessionId])).errors).toEqual([]);
      expect(
        await reader.getLastUserPromptAt(sessionId, 'archived', {
          preferCache: true,
        }),
      ).toBe(first.timestamp);
      expect((await service.unarchiveSessions([sessionId])).errors).toEqual([]);
      await appendRecords(file, next);
      await service.setLastUserPromptAt(sessionId, next.timestamp);
      expect((await service.archiveSessions([sessionId])).errors).toEqual([]);
      expect(
        await reader.getLastUserPromptAt(sessionId, 'archived', {
          preferCache: true,
        }),
      ).toBe(next.timestamp);
      expect((await service.removeSessions([sessionId])).errors).toEqual([]);
      await writeRecords([first]);
      expect(
        await reader.getLastUserPromptAt(sessionId, 'active', {
          preferCache: true,
        }),
      ).toBe(first.timestamp);
    });

    // 【補足】assistant の追記では再スキャンせずホットな値を保ち、人間の質問は通知（setLastUserPromptAt）で
    // スキャンなしに更新されること、undefined を通知した場合だけ再構築されることを検証する。
    it('keeps hot metadata across assistant appends and updates persisted human input without scanning', async () => {
      const first = record('u1', null, 'first');
      const file = await writeRecords([first]);
      const reader = new SessionTranscriptReader(workspaceDir);
      const builds = countBuilds(file);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      clearSessionTranscriptIndexCacheEntriesForTest();
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      expect(builds.count).toBe(1);
      const assistant = record('a1', first.uuid, 'assistant output');
      assistant.type = 'assistant';
      await appendRecords(file, assistant);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      expect(builds.count).toBe(1);
      const next = record('u2', assistant.uuid, 'second');
      await appendRecords(file, next);
      await reader.setLastUserPromptAt(sessionId, next.timestamp);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
      expect(builds.count).toBe(1);
      await reader.setLastUserPromptAt(sessionId, undefined);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
      expect(builds.count).toBe(2);
    });

    // 【補足】cold 初期化の完了より前に新しい質問が通知された場合、後から完了した古い結果で上書きしない。
    it('keeps a newer notified question when cold initialization completes later', async () => {
      const first = record('u1', null, 'first');
      const next = record('u2', first.uuid, 'new persisted question');
      const file = await writeRecords([first]);
      const reader = new SessionTranscriptReader(workspaceDir);
      setSessionTranscriptIndexBuildCompleteHookForTest(async () => {
        setSessionTranscriptIndexBuildCompleteHookForTest(() => {});
        await appendRecords(file, next);
        await reader.setLastUserPromptAt(sessionId, next.timestamp);
      });
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
    });

    // 【補足】通知処理が失敗（EMFILE を注入）したら古い時刻を保持し続けず、次回読み取りで再構築して回復する。
    it('recovers instead of retaining an old time after a notified update fails', async () => {
      const first = record('u1', null, 'first');
      const next = record('u2', first.uuid, 'persisted next question');
      const file = await writeRecords([first]);
      const reader = new SessionTranscriptReader(workspaceDir);
      const builds = countBuilds(file);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      await appendRecords(file, next);
      const stat = vi
        .spyOn(fs, 'stat')
        .mockRejectedValueOnce(
          Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
        );
      await expect(
        reader.setLastUserPromptAt(sessionId, next.timestamp),
      ).rejects.toThrow('too many open files');
      stat.mockRestore();
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
      expect(builds.count).toBe(2);
    });

    // 【補足】100 セッション分の温まった値を保持でき（キャッシュ容量より大きくても）、
    // 同一セッションへの同時読み取りは 1 回の構築を共有することを検証する。
    it('holds a warm page larger than the dense index cache and shares concurrent reads', async () => {
      const reader = new SessionTranscriptReader(workspaceDir);
      const ids = Array.from(
        { length: 100 },
        (_, index) =>
          `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      );
      for (const id of ids)
        await writeRecords([record('u1', null, 'history', id)], id);
      let builds = 0;
      setSessionTranscriptIndexBuildCompleteHookForTest(() => {
        builds++;
      });
      await Promise.all([
        reader.getLastUserPromptAt(ids[0]!),
        reader.getLastUserPromptAt(ids[0]!),
      ]);
      expect(builds).toBe(1);
      for (const id of ids) await reader.getLastUserPromptAt(id);
      expect(builds).toBe(100);
      for (const id of ids) await reader.getLastUserPromptAt(id);
      expect(builds).toBe(100);
    });

    // 【補足】inode が 0（同一性を検証できないファイルシステム）でファイルが差し替えられた場合、
    // 再スキャンせず値を出さない（undefined）。通知されればその値を返す。
    it('omits changed snapshots with unverifiable identity without rescanning', async () => {
      statFault.zeroInode = true;
      const first = record('u1', null, 'first');
      const file = await writeRecords([first]);
      const reader = new SessionTranscriptReader(workspaceDir);
      const builds = countBuilds(file);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      const replacement = record('u2', null, 'a longer replacement question');
      await fs.rename(file, `${file}.old`);
      await writeRecords([replacement]);
      expect(await reader.getLastUserPromptAt(sessionId)).toBeUndefined();
      expect(builds.count).toBe(1);
      await reader.setLastUserPromptAt(sessionId, replacement.timestamp);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(
        replacement.timestamp,
      );
      expect(builds.count).toBe(1);
    });

    // 【補足】アクティブとアーカイブの履歴を別々に扱い、取り違えないことを検証する。
    it('keeps active and archived histories separate', async () => {
      const active = record('u1', null, 'active');
      const file = await writeRecords([active]);
      const archive = path.join(path.dirname(file), 'archive');
      await fs.mkdir(archive);
      const archived = record('u-archive', null, 'archived');
      await fs.writeFile(
        path.join(archive, `${sessionId}.jsonl`),
        jsonLine(archived),
      );
      const reader = new SessionTranscriptReader(workspaceDir);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(
        active.timestamp,
      );
      expect(await reader.getLastUserPromptAt(sessionId, 'archived')).toBe(
        archived.timestamp,
      );
    });

    // 【補足】存在しない日付（2/30）や数値のタイムスタンプを正規化せず拒否することを検証する。
    it('rejects numeric and invalid-calendar timestamps instead of normalizing them', async () => {
      const file = await writeRecords([
        {
          ...record('u1', null, 'invalid day'),
          timestamp: '2026-02-30T00:00:00.000Z',
        },
      ]);
      const reader = new SessionTranscriptReader(workspaceDir);
      expect(await reader.getLastUserPromptAt(sessionId)).toBeUndefined();
      await fs.writeFile(
        file,
        jsonLine({ ...record('u2', null, 'numeric'), timestamp: '123' }),
      );
      expect(await reader.getLastUserPromptAt(sessionId)).toBeUndefined();
      // The previous read warmed the cache; without a reset the longer payload
      // would be served from that cached undefined without parsing.
      //
      // 日本語
      // 直前の読み取りでキャッシュが温まっている。リセットしないと、長くなったペイロードも
      // パースされずにキャッシュ済みの undefined が返されてしまう。
      resetSessionTranscriptIndexCacheForTest();
      await writeRawTranscript(
        jsonLine({ ...record('u3', null, 'numeric value'), timestamp: 123 }),
      );
      const builds = countBuilds(file);
      expect(await reader.getLastUserPromptAt(sessionId)).toBeUndefined();
      expect(builds.count).toBe(1);
    });

    // 【補足】読み取り中の追記では凍結済みの先頭部分（prefix）を返し、読み取り中のファイル差し替えは
    // スナップショット利用不可（Unavailable）として拒否することを検証する。
    it('serves a frozen prefix while appending and rejects replacement during the read', async () => {
      const first = record('u1', null, 'first');
      const file = await writeRecords([first]);
      const next = record('u2', first.uuid, 'next');
      setSessionTranscriptIndexBuildCompleteHookForTest(async () => {
        setSessionTranscriptIndexBuildCompleteHookForTest(() => {});
        await appendRecords(file, next);
      });
      const reader = new SessionTranscriptReader(workspaceDir);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      await reader.setLastUserPromptAt(sessionId, next.timestamp);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(next.timestamp);
      resetSessionTranscriptIndexCacheForTest();
      setSessionTranscriptIndexBuildCompleteHookForTest(async () => {
        setSessionTranscriptIndexBuildCompleteHookForTest(() => {});
        await fs.rename(file, `${file}.old`);
        await fs.writeFile(file, jsonLine(first));
      });
      await expect(
        reader.getLastUserPromptAt(sessionId),
      ).rejects.toBeInstanceOf(Unavailable);
    });

    // 【補足】SessionService 経由では、別プロジェクト（cwd が異なる）のセッションの時刻を公開しない。
    it('applies service project ownership before exposing a timestamp', async () => {
      await writeRecords([
        {
          ...record('u1', null, 'foreign'),
          cwd: path.join(runtimeDir, 'foreign-workspace'),
        },
      ]);
      expect(
        await new SessionService(workspaceDir).getLastUserPromptAt(sessionId),
      ).toBeUndefined();
    });

    // 【補足】キャッシュ済みの他プロジェクトのスナップショットを、温まったサービス読み取りで
    // スキャンせず（stat も呼ばず）拒否することを検証する。
    it('rejects a cached foreign snapshot on the warm service read without scanning', async () => {
      const foreign = {
        ...record('u1', null, 'foreign'),
        cwd: path.join(runtimeDir, 'foreign-workspace'),
      };
      const file = await writeRecords([foreign]);
      const builds = countBuilds(file);
      expect(
        await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
          sessionId,
        ),
      ).toBe(foreign.timestamp);
      expect(builds.count).toBe(1);

      const stat = vi.spyOn(fs, 'stat');
      expect(
        await new SessionService(workspaceDir).getLastUserPromptAt(
          sessionId,
          'active',
          { preferCache: true },
        ),
      ).toBeUndefined();
      expect(stat).not.toHaveBeenCalled();
      expect(builds.count).toBe(1);
    });

    // 【補足】タイムスタンプ取得の途中でファイルパスが差し替えられても、所有権（プロジェクト）判定は
    // 時刻を読んだのと同じスナップショットに結び付けて行うことを検証する（キャッシュが温まっている/いない両方）。
    // mockImplementationOnce で読み取り直前に「自分のファイル」と「他プロジェクトのファイル」を入れ替え、
    // 確認時点と使用時点の食い違い（TOCTOU）で他プロジェクトの時刻が漏れないことを確かめている。
    it.each([false, true])(
      'binds ownership to the timestamp snapshot after a path replacement (warm cache: %s)',
      async (warmCache) => {
        const owned = record('u-owned', null, 'owned question');
        const foreign = {
          ...record('u-foreign', null, 'foreign question'),
          cwd: path.join(runtimeDir, 'foreign-workspace'),
        };
        const file = await writeRecords([foreign]);
        const builds = countBuilds(file);
        if (warmCache) {
          expect(
            await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
              sessionId,
            ),
          ).toBe(foreign.timestamp);
        }
        await fs.rename(file, `${file}.foreign`);
        await writeRecords([owned]);
        const original = SessionTranscriptReader.prototype.getLastUserPromptAt;
        const read = vi
          .spyOn(SessionTranscriptReader.prototype, 'getLastUserPromptAt')
          .mockImplementationOnce(async function (
            this: SessionTranscriptReader,
            ...args: Parameters<SessionTranscriptReader['getLastUserPromptAt']>
          ) {
            await fs.rename(file, `${file}.owned`);
            await fs.rename(`${file}.foreign`, file);
            return original.apply(this, args);
          });
        try {
          expect(
            await new SessionService(workspaceDir).getLastUserPromptAt(
              sessionId,
            ),
          ).toBeUndefined();
          expect(builds.count).toBe(1);
        } finally {
          read.mockRestore();
        }
      },
    );

    // 【補足】インデックス上限（SESSION_TRANSCRIPT_MAX_INDEX_BYTES）を超えるファイルはスキャンせず（構築 0 回）
    // 値なし（undefined）とすることを検証する。fs.truncate でファイルを疎に拡大して巨大ファイルを模擬している。
    it('omits unavailable metadata above the canonical index limit without scanning', async () => {
      const file = await writeRecords([record('u1', null, 'large history')]);
      await fs.truncate(file, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);
      const builds = countBuilds(file);
      expect(
        await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
          sessionId,
        ),
      ).toBeUndefined();
      expect(builds.count).toBe(0);
    });

    // 【補足】Managed セッションでは、コミットレコード（managed_session_commit_v1）まで書かれた発話だけを
    // 質問として扱うことを検証する。最後のコミット行を削って「未コミット」の状態を作っている。
    // readTurnHooksPage は Managed ログ非対応（coverage: 'unsupported'）を返すことも確認する。
    it('projects only committed Managed questions', async () => {
      const file = await writeRawTranscript('');
      const sessionKey = localManagedSessionKey(workspaceDir, sessionId);
      const store = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: runtimeDir,
        sessionKey,
      });
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: runtimeDir,
        sessionId,
        transcriptPath: file,
      });
      const reference = {
        resourceId: 'test-ref',
        kind: 'test',
        schemaVersion: 1,
        byteLength: 4,
        digest: 'e'.repeat(64),
      };
      const authority = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: workspaceDir,
        version: 'test',
        resources: store,
        create: {
          definitionRef: reference,
          rootSnapshotRef: reference,
          createdBy: 'daemon',
        },
      });
      const projection = new ManagedSessionMessageProjection(authority, store);
      const first = record('u1', null, 'committed');
      const last = record('u2', first.uuid, 'not committed in snapshot');
      try {
        for (const item of [first, last])
          await projection.commit(
            {
              operation: 'commitMessage',
              commandId: item.uuid,
              sessionKey,
              contentDigest: 'e'.repeat(64),
            },
            { record: item },
            { class: 'trusted_entry' },
          );
      } finally {
        await authority.close();
      }
      const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
      expect(JSON.parse(lines.at(-1)!).subtype).toBe(
        'managed_session_commit_v1',
      );
      await fs.writeFile(file, lines.slice(0, -1).join('\n') + '\n');
      const reader = new SessionTranscriptReader(workspaceDir);
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(first.timestamp);
      expect(
        await reader.readTurnHooksPage(sessionId, 'legacy-record:u1'),
      ).toMatchObject({
        coverage: 'unsupported',
        summary: null,
        totalExecutions: 0,
        executions: [],
      });
      const archive = path.join(path.dirname(file), 'archive');
      await fs.mkdir(archive);
      await fs.copyFile(file, path.join(archive, `${sessionId}.jsonl`));
      expect(await reader.getLastUserPromptAt(sessionId, 'archived')).toBe(
        first.timestamp,
      );
    });
  });

  // 【補足】ディレクトリ変更通知などの「ディレクトリコンテキスト」は、チェックポイント（圧縮）を保存・再読込しても
  // 中断扱い（interrupted_prompt）にならないことを検証する。一方で本物の未回答ユーザー入力（通常/ターン途中）を
  // 追加すると中断として検出されることも確認する。
  it.each(['user', 'mid-turn'] as const)(
    'keeps directory context non-interrupting after saving and reloading a checkpoint (%s)',
    async (inputKind) => {
      const config = {
        storage: new Storage(workspaceDir),
        getSessionId: () => sessionId,
        getProjectRoot: () => workspaceDir,
        getCliVersion: () => 'test',
        getModel: () => 'test',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getResumedSessionData: () => undefined,
      } as unknown as Config;
      const recorder = new ChatRecordingService(config, undefined, false);
      const history = [
        userText('review'),
        modelText('done'),
        markApiHistoryDirectoryContext(userText('Directory changed.')),
        markApiHistoryDirectoryContext(userText('Directory structure.')),
      ];
      const wireHistory = JSON.parse(JSON.stringify(history));
      recorder.recordChatCompression({
        info: {
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 100,
          newTokenCount: 50,
        },
        compressedHistory: history,
      });
      await recorder.flush();

      const service = svc();
      const loaded = await service.loadSession(sessionId);
      const checkpoint = loaded!.conversation.messages.find(
        (entry) => entry.subtype === 'chat_compression',
      );
      expect(checkpoint?.systemPayload).toMatchObject({
        compressedHistory: wireHistory,
        directoryContextIndices: [2, 3],
      });
      const projection = await service.readRestoreProjection(sessionId, NONE);
      const restored = buildSessionHistoryFromConversation(
        loaded!.conversation,
      );
      for (const apiHistory of [
        restored.apiHistory,
        projection!.runtime.apiHistory,
      ]) {
        expect(JSON.stringify(apiHistory)).toBe(JSON.stringify(wireHistory));
        expect(apiHistory.map(isApiHistoryDirectoryContext)).toEqual([
          false,
          false,
          true,
          true,
        ]);
        expect(detectTurnInterruption(apiHistory).kind).toBe('none');
      }

      if (inputKind === 'user') {
        recorder.recordUserMessage([{ text: 'Unanswered real input' }]);
      } else {
        recorder.recordMidTurnUserMessage(
          [{ text: 'Unanswered real input' }],
          'Unanswered real input',
        );
      }
      await recorder.flush();
      const next = await service.readRestoreProjection(sessionId, NONE);
      expect(detectTurnInterruption(next!.runtime.apiHistory)).toMatchObject({
        kind: 'interrupted_prompt',
        parts: expect.arrayContaining([{ text: 'Unanswered real input' }]),
      });
    },
  );

  // 【補足】メモリカタログ / 権限コンテキストのスナップショット（モデルに渡す補助情報）の位置とマーカーが、
  // 記録 → 再読込 → 圧縮 を経ても往復（round-trip）で保たれることを、従来ローダーと復元プロジェクションの両方で検証する。
  it.each(['memory', 'permissions', 'combined'] as const)(
    'round-trips %s snapshot positions and markers through recording and compression',
    async (kind) => {
      const config = {
        storage: new Storage(workspaceDir),
        getSessionId: () => sessionId,
        getProjectRoot: () => workspaceDir,
        getCliVersion: () => 'test',
        getModel: () => 'test',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getResumedSessionData: () => undefined,
      } as unknown as Config;
      const recorder = new ChatRecordingService(config, undefined, false);
      const getSnapshot =
        kind === 'memory'
          ? getAutoMemorySnapshot
          : (contents: Content[], value: string) =>
              getPermissionContextSnapshot(
                contents,
                value === 'catalog B'
                  ? ApprovalMode.AUTO
                  : ApprovalMode.DEFAULT,
              );
      const appendSnapshot =
        kind === 'memory' ? appendAutoMemorySnapshot : appendPermissionContext;
      const recordSnapshot =
        kind === 'memory'
          ? recorder.recordMemoryCatalogSnapshot.bind(recorder)
          : recorder.recordPermissionContextSnapshot.bind(recorder);
      const snapshot = getSnapshot([], 'catalog A')!;
      const user = userText(snapshot.text!);
      user.parts![0].partMetadata = { source: 'quoted-user-text' };
      const history = [user];
      recorder.recordUserMessage(user.parts!);
      appendSnapshot(history, snapshot);
      recordSnapshot(snapshot);
      if (kind === 'combined') {
        const memory = getAutoMemorySnapshot(history, 'catalog')!;
        appendAutoMemorySnapshot(history, memory);
        recorder.recordMemoryCatalogSnapshot(memory);
      }
      // Retry records the snapshot again without another user record.
      // リトライ時は、ユーザーレコードを追加せずにスナップショットだけを再度記録する。
      recordSnapshot(snapshot);
      recorder.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'answer' }],
      });
      history.push(modelText('answer'));
      await recorder.flush();
      const service = svc();
      const assertRestore = async () => {
        const loaded = await service.loadSession(sessionId);
        const restored = buildApiHistoryFromConversation(loaded!.conversation);
        expect(restored.map(({ role, parts }) => ({ role, parts }))).toEqual(
          history,
        );
        expect(
          (
            await service.readRestoreProjection(sessionId, NONE)
          )?.runtime.apiHistory.map(({ role, parts }) => ({ role, parts })),
        ).toEqual(history);
        expect(getSnapshot(restored, 'catalog A')).toBeUndefined();
        const userRecords = loaded!.conversation.messages.filter(
          (record) => record.type === 'user',
        );
        expect(userRecords).toHaveLength(1);
        expect(userRecords[0].message).toEqual(user);
      };
      await assertRestore();
      for (const catalog of ['catalog B', 'catalog A']) {
        const changed = getSnapshot(history, catalog)!;
        appendSnapshot(history, changed);
        recordSnapshot(changed);
      }
      await recorder.flush();
      await assertRestore();
      recorder.recordChatCompression({
        info: {
          originalTokenCount: 100,
          newTokenCount: 50,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: history,
      });
      recordSnapshot(snapshot);
      await recorder.flush();
      await assertRestore();
      history.splice(0, history.length, userText('summary'), modelText('ack'));
      recorder.recordChatCompression({
        info: {
          originalTokenCount: 100,
          newTokenCount: 50,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: history,
      });
      const reseeded = getSnapshot(history, 'catalog A')!;
      expect(reseeded).toEqual(snapshot);
      appendSnapshot(history, reseeded);
      recordSnapshot(reseeded);
      await recorder.flush();
      await assertRestore();
    },
  );

  // 【補足】記録されたゴール（Goal）ターン終了が、選択的復元・フォーク・巻き戻しを経ても正しく往復することを検証する。
  it('round-trips a recorded Goal turn end through selective restore, fork, and rewind', async () => {
    const config = {
      storage: new Storage(workspaceDir),
      getSessionId: () => sessionId,
      getProjectRoot: () => workspaceDir,
      getCliVersion: () => 'test',
      getModel: () => 'test',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getResumedSessionData: () => undefined,
    } as unknown as Config;
    const recorder = new ChatRecordingService(config, undefined, false);
    const goalTurn = async (prompt: string, turnId: string, id: string) => {
      const goalContext = { goalId: 'goal', revision: 1, turnId };
      recorder.recordUserMessage([{ text: prompt }]);
      recorder.recordAssistantTurn({
        model: 'test',
        goalContext,
        message: [fnCall('update_goal', undefined, id)],
      });
      recorder.recordToolResult(
        [fnResponse('update_goal', { readyForVerification: true }, id)],
        undefined,
        { goalContext, provenance: 'goal_runtime' },
      );
      await recorder.recordGoalTurnEnd(id, goalContext);
    };
    await goalTurn('complete the Goal', 'turn', 'finish');
    const service = svc();
    const restore = (id = sessionId) => service.readRestoreProjection(id, NONE);
    const loaded = await service.loadSession(sessionId);
    const legacy = buildSessionHistoryFromConversation(loaded!.conversation);
    const projection = await restore();
    expect(projection?.runtime.completedToolCallIds).toEqual(['finish']);
    expect(projection?.runtime.apiHistory).toEqual(legacy.apiHistory);
    expect(legacy.completedToolCallIds).toEqual(['finish']);
    expect(legacy.apiHistory).toHaveLength(3);
    expect(legacy.apiHistory.at(-1)?.parts?.[0]?.functionResponse?.id).toBe(
      'finish',
    );

    await goalTurn('another Goal turn', 'second-turn', 'finish-2');
    const forkId = '660e8400-e29b-41d4-a716-446655440001';
    await service.forkSession(sessionId, forkId);
    const fork = await restore(forkId);
    expect(fork?.runtime.completedToolCallIds).toEqual(['finish', 'finish-2']);

    recorder.recordMidTurnUserMessage(
      [{ text: 'next request' }],
      'next request',
    );
    await recorder.flush();
    const next = await restore();
    expect(next?.runtime.completedToolCallIds).toEqual(['finish', 'finish-2']);
    expect(next?.runtime.apiHistory).toHaveLength(7);
    expect(next?.runtime.apiHistory.at(-1)).toEqual(userText('next request'));

    recorder.rewindRecording(1, { truncatedCount: 4 });
    await recorder.flush();
    const earlier = await restore();
    expect(earlier?.runtime.completedToolCallIds).toEqual(['finish']);
    expect(earlier?.runtime.apiHistory).toEqual(legacy.apiHistory);

    recorder.rewindRecording(0, { truncatedCount: 3 });
    await recorder.flush();
    const rewound = await restore();
    expect(rewound?.runtime.completedToolCallIds).toBeUndefined();
    expect(rewound?.runtime.apiHistory).toEqual([]);
  });

  // 【補足】巻き戻しや圧縮をまたいでも最新のセッションソース（session_source）一覧を復元し、
  // モデル履歴は変えないことを検証する。
  it('restores the latest session sources across rewind and compression without changing model history', async () => {
    const persisted: SessionSourcesSnapshot[] = [];
    const sources = sourceService((snapshot) => persisted.push(snapshot));
    const added = await sources.upsert({
      title: 'Requirements',
      locator: { type: 'workspace_file', workspacePath: 'requirements.md' },
    });
    await sources.remove(added.source.id);
    await writeRecords([
      ...chain('original prompt', 'answer'),
      sys('sources-0', 'a1', 'session_sources_snapshot', persisted[0]!),
      sys('sources-1', 'a1', 'session_sources_snapshot', persisted[1]!),
      sys('rewind', null, 'rewind', { truncatedCount: 2 }),
      record('u2', 'rewind', 'replacement prompt'),
      sys('compression', 'u2', 'chat_compression', {
        info: {
          originalTokenCount: 100,
          newTokenCount: 10,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [userText('summary')],
      }),
    ]);
    const service = svc();
    const loaded = await service.loadSession(sessionId);
    const [restored, live] = await restoredAndLive(service);
    for (const state of [loaded, restored, live])
      expect(state?.sourcesSnapshot).toEqual({
        version: 1,
        revision: 2,
        sources: [],
      });
    expect(buildApiHistoryFromConversation(loaded!.conversation)).toEqual(
      restored?.apiHistory,
    );
    expect(JSON.stringify(restored?.apiHistory)).not.toContain('Requirements');
    expect(loaded?.lastCompletedUuid).toBe('compression');
  });

  // 【補足】最初の会話ターンより前にあるソースメタデータも読み取り、読み取り失敗を「空のリスト」と取り違えないこと。
  it('reads source metadata before the first conversation turn and never treats read failures as an empty list', async () => {
    const metadata = sys('sources-only', null, 'session_sources_snapshot', {
      version: 1,
      revision: 1,
      sources: [],
    });
    const filePath = await writeRecords([metadata]);
    const service = svc();
    expect(await service.readSessionSources(sessionId)).toEqual({
      sourcesSnapshot: metadata.systemPayload,
    });
    await appendRecords(filePath, record('first-turn', null, 'prompt'));
    const [restored, live] = await restoredAndLive(service);
    expect(restored?.sourcesSnapshot).toEqual(metadata.systemPayload);
    expect(live?.sourcesSnapshot).toEqual(metadata.systemPayload);
    await fs.unlink(filePath);
    await fs.mkdir(filePath);
    await expect(service.readSessionSources(sessionId)).resolves.toEqual({
      sourcesUnavailable: true,
    });
  });

  // 【補足】同一性が不正な物理レコードの後では、ソースの投影を「利用不可」とマークすることを検証する。
  it('marks source projections unavailable after an identity-invalid physical record', async () => {
    const filePath = await writeRecords([
      record('u1', null, 'prompt'),
      sys('sources', 'u1', 'session_sources_snapshot', {
        version: 1,
        revision: 1,
        sources: [],
      }),
    ]);
    await fs.appendFile(
      filePath,
      jsonLine({
        type: 'system',
        subtype: 'session_sources_snapshot',
        sessionId,
        cwd: workspaceDir,
        systemPayload: { version: 1, revision: 2, sources: [] },
      }),
    );
    const service = svc();
    expectSourcesUnavailable(...(await restoredAndLive(service)));
    expect(
      uuids((await service.loadSession(sessionId))?.conversation.messages),
    ).toEqual(['u1']);
  });

  // 【補足】最後のソーススナップショットが途中で切れていても、それより前のソース一覧を復活させないこと。
  it('never resurrects an earlier source list after a truncated last snapshot', async () => {
    let snapshot: SessionSourcesSnapshot = {
      version: 1,
      revision: 0,
      sources: [],
    };
    await sourceService((next) => (snapshot = next)).upsert({
      title: 'Old reference',
      locator: { type: 'url', url: 'https://example.com/removed' },
    });
    const filePath = await writeRecords([
      ...chain('prompt', 'answer'),
      sys('source-1', 'a1', 'session_sources_snapshot', snapshot),
    ]);
    await fs.appendFile(
      filePath,
      '{"type":"system","subtype":"session_sources_snapshot","systemPayload":{"version":1,"revision":2,"sources":',
    );
    const service = svc();
    const strict = await service.readSessionSources(sessionId);
    const loaded = await service.loadSession(sessionId);
    expectSourcesUnavailable(
      strict,
      loaded,
      ...(await restoredAndLive(service)),
    );
    expect(uuids(loaded?.conversation.messages)).toEqual(['u1', 'a1']);
  });

  // 【補足】最後のソーススナップショットが未対応形式でも、会話の読み込み自体は利用可能なままであること。
  it('keeps conversation loading available when the last source snapshot is unsupported', async () => {
    await writeRecords([
      ...chain('prompt', 'answer'),
      sys('sources', 'a1', 'session_sources_snapshot', {
        version: 9,
        revision: 2,
        sources: [],
      }),
    ]);
    const service = svc();
    const loaded = await service.loadSession(sessionId);
    expectSourcesUnavailable(loaded, ...(await restoredAndLive(service)));
    expect(uuids(loaded?.conversation.messages)).toEqual(['u1', 'a1']);
  });

  // 【補足】空のトランスクリプトスナップショットは拒否されることを検証する。
  it('rejects an empty transcript snapshot', async () => {
    await writeRawTranscript('');
    await rejectsWith(readPage(), Unavailable);
  });

  // 【補足】レコード 1 件だけのトランスクリプトでは続きのカーソル（nextCursor）を返さないことを検証する。
  it('returns a single-record transcript without a continuation cursor', async () => {
    const filePath = await writeRecords([record('u1', null, 'only record')]);
    const page = await readPage();
    expectPage(page, ['u1'], false);
    expect(page.nextCursorState).toBeUndefined();
    // Required page fields; the strict-ISO checks also guard against invalid
    // timestamps from the record() helper.
    //
    // 日本語
    // 必須のページフィールド。厳密な ISO 形式チェックは、record() ヘルパーが無効な
    // タイムスタンプを作っていないかの確認も兼ねる。
    expect(page.sessionId).toBe(sessionId);
    expect(page.filePath).toBe(filePath);
    const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    expect(page.startTime).toMatch(ISO_8601);
    expect(page.lastUpdated).toMatch(ISO_8601);
  });

  // 【補足】レコードのタイムスタンプが不正でも、本文（content）は捨てずに保持することを検証する。
  it('retains content with an invalid record timestamp', async () => {
    const invalidTimestamp = record('u1', null, 'kept content');
    invalidTimestamp.timestamp = 'not-a-date';
    await writeRecords([invalidTimestamp]);
    const page = await readPage();
    expect(page.records).toHaveLength(1);
    expect(page.records[0]).toMatchObject({ uuid: 'u1' });
    expect(page.records[0]?.timestamp).toBeUndefined();
    expect(Number.isFinite(new Date(page.startTime).getTime())).toBe(true);
  });

  // 【補足】末尾の成果物（artifact）レコードをアクティブな葉（leaf: 最新の会話位置）として選ばないこと。
  it('does not select a trailing artifact record as the active leaf', async () => {
    await writeRecords([
      record('u1', null, 'conversation'),
      sys('artifact', 'u1', 'session_artifact_event'),
    ]);
    expect(uuids((await readPage()).records)).toEqual(['u1']);
  });

  // 【補足】limit に不正値（0・負数・NaN・Infinity・上限超過・小数）を渡すと拒否されることを検証する。
  it.each([0, -1, NaN, Infinity, SESSION_TRANSCRIPT_MAX_LIMIT + 1, 1.5])(
    'rejects invalid page limit %s',
    async (limit) => {
      await rejectsWith(readPage({ limit }), RangeError);
    },
  );

  // 【補足】maxBytes（ページのバイト予算）に不正値を渡すと拒否されることを検証する。
  it.each([0, -1, 1.5])(
    'rejects invalid page byte limit %s',
    async (maxBytes) => {
      await rejectsWith(readPage({ maxBytes }), RangeError);
    },
  );

  // 【補足】ページのバイト予算に達したら、レコードの境界で止めることを検証する（レコードを途中で切らない）。
  it('stops at a record boundary when the page byte budget is reached', async () => {
    const records = chain('first', 'second', 'third');
    await writeRecords(records);
    const options = { limit: 3, maxBytes: jsonBytes(records[0], records[1]) };
    const reader = newReader();
    const first = await reader.readPage(sessionId, options);
    const second = await readAfter(reader, first.nextCursorState!, options);
    expectPage(first, ['u1', 'a1'], true);
    expect(first.nextCursorState?.position).toBe(2);
    expectPage(second, ['u2'], false);
  });

  // 【補足】1 件で予算を超える集約レコードでも、ページを空にせず 1 件は返すことを検証する。
  it('returns a single aggregate record that exceeds the page byte budget', async () => {
    const first = record('u1', null, 'first');
    const second = record('u1', null, 'second fragment');
    await writeRecords([first, second, record('a1', 'u1', 'reply')]);
    const page = await readPage({
      limit: 1,
      maxBytes: jsonBytes(first, second) - 1,
    });
    // An indivisible record rides over budget rather than dead-ending the page.
    // 分割できないレコードは予算を超えても載せる。そうしないとページが行き止まりになってしまう。
    expectPage(page, ['u1'], true);
  });

  // 【補足】parentUuid でたどれるアクティブな鎖だけをページングし、捨てられた枝（巻き戻し前の分岐）は飛ばすこと。
  it('pages only the active parentUuid chain and skips abandoned branches', async () => {
    await writeRecords([
      ...chain('root', 'old assistant'),
      record('u2-old', 'a1', 'abandoned'),
      record('a2-old', 'u2-old', 'abandoned reply'),
      record('u2-new', 'a1', 'active'),
      record('a2-new', 'u2-new', 'active reply'),
    ]);
    const reader = newReader();
    const first = await reader.readPage(sessionId, { limit: 2 });
    expect(first.nextCursorState).toBeDefined();
    const second = await readAfter(reader, first.nextCursorState!, {
      limit: 2,
    });
    expectPage(first, ['u1', 'a1'], true);
    expectPage(second, ['u2-new', 'a2-new'], false);
    expect(second.nextCursorState).toBeUndefined();
  });

  // 【補足】beforeRecordId（このレコードより前、自身は含まない）を境界とした後方ページングを検証する。
  it('pages backward before an exclusive active record boundary', async () => {
    await writeRecords(chain(...TWO_TURNS, 'third prompt', 'third answer'));
    const reader = newReader();
    const first = await reader.readPage(sessionId, {
      beforeRecordId: 'u3',
      limit: 2,
    });
    const second = await reader.readPage(sessionId, {
      beforeRecordId: first.records[0]!.uuid,
      limit: 2,
    });
    expect(uuids(first.records)).toEqual(['u2', 'a2']);
    expect(first.direction).toBe('backward');
    expect(first.hasMore).toBe(true);
    expect(first.nextCursorState).toMatchObject({
      position: 2,
      direction: 'backward',
    });
    expectPage(second, ['u1', 'a1'], false);
  });

  // 【補足】後方ページングは永続化された末尾（最新レコード）から始まることを検証する。
  it('starts backward paging at the persisted tail', async () => {
    await writeRecords(chain(...TWO_TURNS));
    const page = await readPage({ ...BACK, limit: 2 });
    expect(uuids(page.records)).toEqual(['u2', 'a2']);
    expect(page.direction).toBe('backward');
    expect(page.hasMore).toBe(true);
    expect(page.nextCursorState).toMatchObject({
      position: 2,
      direction: 'backward',
    });
  });

  // 【補足】後方の再生（replay）は、最新の有効な Goal 状態を起点（seed）にすることを検証する。
  it('seeds backward replay from the latest authoritative Goal state', async () => {
    await writeRecords([
      sys(
        'goal-state',
        null,
        'goal_state',
        goalStatePayload('ship backward replay', null, 'goal-1'),
      ),
      record('u1', 'goal-state', 'first prompt'),
      record('a1', 'u1', 'first answer'),
      record('u2', 'a1', 'second prompt'),
      sys('goal-clear', 'u2', 'goal_state', {
        v: 2,
        cause: 'clear',
        snapshot: { v: 2, activity: 'idle', goal: null },
      }),
      record('a2', 'goal-clear', 'second answer'),
      record('u3', 'a2', 'third prompt'),
    ]);
    const page = await readPage({ beforeRecordId: 'u3', limit: 2 });
    expect(uuids(page.records)).toEqual(['u2', 'goal-clear', 'a2']);
    expect(page.replay).toMatchObject({
      goalState: {
        v: 2,
        activity: 'idle',
        goal: { objective: 'ship backward replay' },
      },
      goalCause: 'create',
    });
  });

  // 【補足】最新の Goal 状態が不正な形式なら、古い Goal 状態を復活させないことを検証する。
  it('does not revive older Goal state when the latest state is malformed', async () => {
    const valid = goalStatePayload('do not revive me', null, 'goal-1');
    await writeRecords([
      sys('goal-state', null, 'goal_state', valid),
      record('u1', 'goal-state', 'first prompt'),
      record('a1', 'u1', 'first answer'),
      sys('goal-invalid', 'a1', 'goal_state', {
        ...valid,
        cause: 'clear',
        // Truthy but invalid: the parser accepts only `activity === 'idle'`.
        // A falsy `null` would pass even with the validation deleted.
        //
        // 日本語
        // 真値（truthy）だが不正な値: パーサーは `activity === 'idle'` しか受け付けない。
        // 偽値（falsy）の `null` だと、検証処理を削除してもテストが通ってしまうため、あえて真値を使う。
        snapshot: { ...valid.snapshot, activity: 'running' },
      }),
      record('u2', 'goal-invalid', 'second prompt'),
      record('a2', 'u2', 'second answer'),
      record('u3', 'a2', 'third prompt'),
    ]);
    const page = await readPage({ beforeRecordId: 'u3', limit: 2 });
    expect(uuids(page.records)).toEqual(['u2', 'a2']);
    expect(page.replay).toBeUndefined();
  });

  // 【補足】最初の後方ページには、先頭にあるセッションメタデータも含めることを検証する。
  it('includes leading session metadata with the first backward page', async () => {
    await writeRecords([
      sourceRecord('source', null, 'session source'),
      record('u1', 'source', 'first prompt'),
      record('a1', 'u1', 'first answer'),
    ]);
    const page = await readPage({ ...BACK, limit: 100 });
    expectPage(page, ['source', 'u1', 'a1'], false);
    expect(page.nextCursorState).toBeUndefined();
  });

  // 【補足】フォーク元から継承されたサイドタスクの文脈（inherited）にはページングで入り込まないこと。
  it('does not page into inherited side-task context', async () => {
    await writeRecords([
      sourceRecord('source', null, 'session source', {
        sourceType: 'side_task',
        sourceId: 'parent-session',
      }),
      inherited(record('parent-u1', 'source', 'parent prompt')),
      inherited(record('parent-a1', 'parent-u1', 'parent answer')),
      record('side-u1', 'parent-a1', 'side prompt'),
      record('side-a1', 'side-u1', 'side answer'),
    ]);
    const page = await readPage({ ...BACK, limit: 100 });
    expectPage(page, ['source', 'side-u1', 'side-a1'], false);
  });

  // 【補足】サイドタスクの境界はアクティブな鎖から導出されることを検証する。
  it('derives the side-task boundary from the active chain', async () => {
    await writeRecords([
      sourceRecord('source', null, 'session source', {
        sourceType: 'side_task',
        sourceId: 'parent-session',
      }),
      inherited(record('parent-u1', 'source', 'parent prompt')),
      record('side-u1', 'parent-u1', 'side prompt'),
      sourceRecord('dead-source', 'parent-u1', 'dead source', {
        sourceType: 'side_task',
        sourceId: 'abandoned-parent',
      }),
      record('side-a1', 'side-u1', 'side answer'),
    ]);
    const page = await readPage({ ...BACK, limit: 100 });
    expect(uuids(page.records)).toEqual(['source', 'side-u1', 'side-a1']);
  });

  // 【補足】断片化された（同じ uuid が複数の物理レコードに分かれた）セッションソースは最初の断片から導出する。
  it('derives a fragmented session source from the first fragment', async () => {
    const source = sys('source', null, 'session_source', {
      sourceType: 'daemon',
    });
    await writeRecords([
      source,
      {
        ...source,
        systemPayload: { sourceType: 'side_task', sourceId: 'parent-session' },
      },
      inherited(record('parent-u1', 'source', 'parent prompt')),
      record('u1', 'parent-u1', 'current prompt'),
    ]);
    const page = await readPage();
    expect(uuids(page.records)).toEqual(['source', 'parent-u1', 'u1']);
  });

  // 【補足】cold なランタイムプロジェクションが、従来のフルローダー（loadSession + 履歴構築）と同じ結果
  // （パリティ）になることを、多様なレコード種別を含むフィクスチャで検証する。復元処理の正しさの中核テスト。
  it('builds a cold runtime projection with full-loader parity', async () => {
    const uiEvent = { prompt_id: `${sessionId}########7`, duration_ms: 12 };
    const attributionSnapshot = { v: 1, commits: [] };
    await writeRecords([
      sys('source', null, 'session_source', {
        sourceType: 'daemon',
        sourceId: 'restore-test',
      }),
      {
        ...record('u1', 'source', 'first prompt'),
        promptId: `${sessionId}########3`,
        daemonPromptId: 'daemon-prompt-3',
      } as ChatRecord,
      {
        ...record('a1', 'u1', 'first answer'),
        usageMetadata: {
          promptTokenCount: 30,
          candidatesTokenCount: 4,
          totalTokenCount: 34,
        },
      },
      sys('compression', 'a1', 'chat_compression', compressedTurn()),
      sys('telemetry', 'compression', 'ui_telemetry', { uiEvent }),
      sys('request-start', 'telemetry', 'ui_telemetry', {
        uiEvent: {
          'event.name': 'request_lifecycle',
          v: 1,
          kind: 'request',
          phase: 'started',
          executionId: 'execution',
          sessionId,
          promptId: `${sessionId}########3`,
          model: 'model',
          startedAt: 10,
        },
      }),
      sys('tool-start', 'request-start', 'ui_telemetry', {
        uiEvent: {
          'event.name': 'tool_lifecycle',
          v: 1,
          kind: 'tool',
          phase: 'started',
          executionId: 'tool-execution',
          sessionId,
          callId: 'call',
          toolName: 'shell',
          startedAt: 12,
          executionStatus: 'running',
        },
      }),
      sys('attribution', 'tool-start', 'attribution_snapshot', {
        snapshot: attributionSnapshot,
      }),
      sys('files', 'attribution', 'file_history_snapshot', {
        snapshots: [
          {
            promptId: `${sessionId}########12`,
            timestamp: T0,
            trackedFileBackups: {},
          },
        ],
      }),
      sys(
        'goal',
        'files',
        'goal_state',
        goalStatePayload('finish the restore', 'goal', 'goal-1', 1),
      ),
      sub('notification', 'goal', 'background result', 'notification', {
        backgroundTask: { taskId: 'task-1' },
      }),
      sys(
        'artifact',
        'notification',
        'session_artifact_event',
        artifactEvent('https://example.com/report', 'Report'),
      ),
      record('a2', 'notification', 'after compression'),
      sys('title', 'a2', 'custom_title', {
        customTitle: 'Restored',
        titleSource: 'manual',
      }),
    ]);

    const [loaded, projection] = await loadAndRestore();

    expect(loaded).toBeDefined();
    expect(projection).toBeDefined();
    expect(projection?.replay).toBeUndefined();
    const runtime = projection?.runtime;
    expect(runtime?.apiHistory).toEqual(
      buildApiHistoryFromConversation(loaded!.conversation),
    );
    expect(runtime?.resumeTokenCounts).toEqual(
      getResumeTokenCounts(loaded!.conversation),
    );
    expect(runtime?.fileHistorySnapshots).toEqual(loaded?.fileHistorySnapshots);
    expect(runtime?.artifactSnapshot).toEqual(loaded?.artifactSnapshot);
    expect(runtime?.recording.lastCompletedUuid).toBe(
      loaded?.lastCompletedUuid,
    );
    const turnState = collectSessionTurnState(
      loaded!.conversation.messages,
      sessionId,
    );
    expect(turnState.initialTurn).toBe(12);
    expect(runtime?.recording.turnParentUuids).toEqual(
      turnState.turnParentUuids,
    );
    expect(runtime?.recording.turnPromptIds).toEqual([`${sessionId}########3`]);
    expect(runtime?.recording.turnDaemonPromptIds).toEqual(['daemon-prompt-3']);
    expect(runtime?.initialTurn).toBe(turnState.initialTurn);
    expect(runtime?.backgroundNotificationTaskIds).toEqual(
      turnState.backgroundNotificationTaskIds,
    );
    expect(runtime?.uiTelemetryEvents).toEqual([uiEvent]);
    expect(runtime?.attributionSnapshot).toEqual(attributionSnapshot);
    expect(runtime?.recording).toMatchObject({
      customTitle: 'Restored',
      titleSource: 'manual',
      sourceType: 'daemon',
      sourceId: 'restore-test',
    });
    expect(recoverGoalFromRecords(runtime!.goalRecords)).toEqual(
      recoverGoalFromRecords(loaded!.conversation.messages),
    );
    for (const name of [
      'transcript_index_ms',
      'resume_state_select_ms',
      'selected_record_read_ms',
      'transcript_bytes',
      'records_indexed',
      'active_records',
      'selected_records',
      'selected_bytes',
      'replay_records',
      'replay_bytes',
    ]) {
      expectRestoreAttribute(name, expect.any(Number));
    }
    expectRestoreAttribute('index_cache_state', 'fresh');
    expectRestoreAttribute('replay_mode', 'none');
    expectRestoreAttribute('compression_selected', expect.any(Boolean));
  });

  // 【補足】選択レコード読み取り時に、ライフサイクル系の ui_telemetry レコードを読み飛ばすことを検証する。
  it('skips lifecycle ui_telemetry records during selected-record reads', async () => {
    expect(SESSION_TRANSCRIPT_MAX_INDEX_BYTES).toBe(1024 * 1024 * 1024);

    const apiResponseEvent = {
      'event.name': 'qwen-code.api_response',
      'event.timestamp': T0,
      model: 'qwen3-coder',
      status_code: 200,
      duration_ms: 100,
      input_token_count: 10,
      output_token_count: 20,
      cached_content_token_count: 0,
      thoughts_token_count: 0,
      tool_token_count: 0,
      total_token_count: 30,
    };
    const requestLifecycle = sys('req-life', 'u1', 'ui_telemetry', {
      uiEvent: {
        'event.name': 'request_lifecycle',
        v: 1,
        kind: 'request',
        phase: 'started',
        executionId: 'exec-1',
        sessionId,
        promptId: `${sessionId}########1`,
        model: 'model',
        startedAt: 10,
      },
    });
    const toolLifecycle = sys('tool-life', 'req-life', 'ui_telemetry', {
      uiEvent: {
        'event.name': 'tool_lifecycle',
        v: 1,
        kind: 'tool',
        phase: 'started',
        executionId: 'tool-1',
        sessionId,
        callId: 'call-1',
        toolName: 'shell',
        startedAt: 12,
        executionStatus: 'running',
      },
    });
    const hookLifecycle = sys('hook-life', 'tool-life', 'ui_telemetry', {
      uiEvent: {
        'event.name': 'hook_lifecycle',
        v: 1,
        kind: 'hook',
        phase: 'started',
        executionId: 'hook-1',
        sessionId,
        startedAt: 13,
      },
    });
    const keptTelemetry = sys('kept-telemetry', 'hook-life', 'ui_telemetry', {
      uiEvent: apiResponseEvent,
    });
    const lines = [
      record('u1', null, 'hello'),
      requestLifecycle,
      toolLifecycle,
      hookLifecycle,
      keptTelemetry,
      record('a1', 'kept-telemetry', 'world'),
    ];
    const filePath = await writeRecords(lines);

    const fileContent = await fs.readFile(filePath, 'utf8');
    const offsetOf = (uuid: string) => {
      const idx = fileContent.indexOf(`"uuid":"${uuid}"`);
      expect(idx).toBeGreaterThan(-1);
      return fileContent.lastIndexOf('\n', idx) + 1;
    };
    const lifecycleOffsets = new Set([
      offsetOf('req-life'),
      offsetOf('tool-life'),
      offsetOf('hook-life'),
    ]);
    const keptTelemetryOffset = offsetOf('kept-telemetry');

    const readOffsets = new Set<number>();
    setSessionTranscriptSelectedLineReadHookForTest((offset) => {
      readOffsets.add(offset);
    });

    const projection = await newReader().readRestoreProjection(sessionId, {
      replay: { kind: 'none' },
    });

    expect(projection?.runtime.uiTelemetryEvents).toEqual([apiResponseEvent]);
    expect(readOffsets.has(keptTelemetryOffset)).toBe(true);
    for (const offset of lifecycleOffsets) {
      expect(readOffsets.has(offset)).toBe(false);
    }
  });

  // 【補足】以前の 256 MiB 上限を超える実ファイルでも開けることを検証する（上限は現在 1 GiB）。
  it('opens a real transcript above the former 256 MiB limit', async () => {
    const { filePath } = await writeLargeTranscript(
      256 * 1024 * 1024 + 256 * 1024,
    );
    expect((await fs.stat(filePath)).size).toBeGreaterThan(256 * 1024 * 1024);

    const reader = newReader();
    const page = await reader.readPage(sessionId, { limit: 20 });
    expect(page.records).toHaveLength(20);
    const restore = await reader.readRestoreProjection(sessionId, {
      replay: { kind: 'recent', limit: 20, hideInheritedHistory: false },
    });
    expect(restore?.replay?.records.length).toBe(20);
    expect(restore?.replay?.hasMore).toBe(true);
    // Restore records are replay updates, not a one-to-one projection of
    // the twenty records in the page above. The last page converts tool
    // results and metadata into additional update records.
    //
    // 日本語
    // 復元レコードは再生用の更新（replay update）であり、上のページの 20 件と 1 対 1 で対応する投影ではない。
    // 最後のページではツール結果やメタデータが追加の更新レコードに変換される。
    expect(restore?.replay?.records.length).toBeGreaterThan(0);
  });

  // 【補足】呼び出し側が上限なし（既定）を指定した場合、128 MiB 超でも全再生できることを検証する。
  it('replays more than 128 MiB when the caller asks for the unbounded default', async () => {
    const { filePath, recordCount } = await writeLargeTranscript(
      136 * 1024 * 1024,
    );
    expect((await fs.stat(filePath)).size).toBeGreaterThan(128 * 1024 * 1024);
    const restore = await newReader().readRestoreProjection(sessionId, {
      replay: { kind: 'all', hideInheritedHistory: false },
    });
    expect(restore?.replay?.records.length).toBe(recordCount);

    setSessionTranscriptMaxAllReplayBytesForTest(128 * 1024 * 1024);
    await expect(
      newReader().readRestoreProjection(sessionId, {
        replay: { kind: 'all', hideInheritedHistory: false },
      }),
    ).rejects.toThrow(SessionTranscriptTooLargeError);
  });

  // 【補足】チャンクをまたぐ改行なしの巨大行は、行全体を読み込むガードに到達する前に拒否することを検証する（メモリ保護）。
  it('rejects an oversized unterminated cross-chunk line before reaching the full-line guard', async () => {
    const filePath = await writeRecords([
      record('u1', null, 'hello'),
      record('a1', 'u1', 'z'.repeat(192 * 1024)),
    ]);
    await fs.truncate(filePath, (await fs.stat(filePath)).size - 1);
    setSessionTranscriptMaxLineBytesForTest(64 * 1024);

    let caught: unknown;
    try {
      await newReader().readPage(sessionId, { limit: 20 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptPageTooLargeError);
    const err = caught as SessionTranscriptPageTooLargeError;
    expect(err.pageBytes).toBeGreaterThan(64 * 1024);
    expect(err.pageBytes).toBeLessThan(128 * 1024);
  });

  // 【補足】ストリーミングでインデックスを構築している途中で、推定サイズが構築予算を超えたら拒否することを検証する。
  it('rejects a dense transcript during streaming index build when the index estimate exceeds the build budget', async () => {
    expect(SESSION_TRANSCRIPT_MAX_INDEX_ESTIMATE_BYTES).toBe(512 * 1024 * 1024);

    const lines: ChatRecord[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 40; i += 1) {
      const uuid = `dense-${i}`;
      lines.push(record(uuid, parent, `m${i}`));
      parent = uuid;
    }
    const filePath = await writeRecords(lines);
    const stat = await fs.stat(filePath);
    expect(stat.size).toBeLessThan(SESSION_TRANSCRIPT_MAX_INDEX_BYTES);

    // Reject inside the streaming pass, before all 40 records have been
    // scanned, rather than merely rejecting the completed index afterwards.
    //
    // 日本語
    // 構築完了後のインデックスを拒否するのではなく、40 件すべてを走査し終える前、
    // ストリーミング処理の途中で拒否すること。
    setSessionTranscriptMaxIndexEstimateBytesForTest(12 * 1024);
    let scannedLines = 0;
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
      scannedLines += 1;
    });

    let caught: unknown;
    try {
      await newReader().readPage(sessionId, { limit: 10 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
    const err = caught as SessionTranscriptTooLargeError;
    expect(err.snapshotSize).toBe(stat.size);
    expect(err.maxBytes).toBe(12 * 1024);
    expect(err.dimension).toBe('index');
    expect(err.measuredBytes).toBeGreaterThan(12 * 1024);
    expect(scannedLines).toBeLessThan(lines.length);

    await expect(
      newReader().readRestoreProjection(sessionId, {
        replay: { kind: 'none' },
      }),
    ).rejects.toThrow(SessionTranscriptTooLargeError);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  // 【補足】ヒープ（Node.js のメモリ領域）が制限されたプロセスでも、密なトランスクリプトを読んでヒープを
  // 使い果たさずに拒否することを検証する。spawnSync で --max-old-space-size を絞った子プロセスを起動して確認する。
  it('rejects a dense transcript without exhausting a constrained process heap', async () => {
    const readerUrl = pathToFileURL(
      path.resolve('dist/src/services/session-transcript-reader.js'),
    ).href;
    const { createWriteStream } = await import('node:fs');
    const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'heap-guard-'));
    try {
      const workspace = path.join(runtime, 'workspace');
      await fs.mkdir(workspace, { recursive: true });
      const denseSessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const chats = path.join(
        runtime,
        'projects',
        workspace.replace(/[^a-zA-Z0-9]/g, '-'),
        'chats',
      );
      await fs.mkdir(chats, { recursive: true });
      const target = path.join(chats, denseSessionId + '.jsonl');
      const out = createWriteStream(target);
      let parent: string | null = null;
      const payload = 'dense-payload-' + 'x'.repeat(240);
      for (let i = 0; i < 260000; i++) {
        const uuid = 'dense-' + String(i).padStart(7, '0');
        const rec = {
          uuid,
          parentUuid: parent,
          sessionId: denseSessionId,
          timestamp: '2026-11-22T00:00:00.000Z',
          type: i % 2 === 0 ? 'user' : 'assistant',
          cwd: workspace,
          version: '0.28.3',
          message: {
            role: i % 2 === 0 ? 'user' : 'model',
            parts: [{ text: payload }],
          },
        };
        if (!out.write(JSON.stringify(rec) + '\n')) {
          await new Promise<void>((resolve) => out.once('drain', resolve));
        }
        parent = uuid;
      }
      await new Promise<void>((resolve, reject) =>
        out.end((error: Error | null) => (error ? reject(error) : resolve())),
      );
      const fileSize = (await fs.stat(target)).size;
      const probe = `
        import { SessionTranscriptReader } from ${JSON.stringify(readerUrl)};
        let memorySamples = 0;
        const readMemory = process.memoryUsage.bind(process);
        process.memoryUsage = () => { memorySamples += 1; return readMemory(); };
        try {
          await new SessionTranscriptReader(${JSON.stringify(workspace)}, undefined, ${JSON.stringify(runtime)}).readPage(${JSON.stringify(denseSessionId)}, { limit: 10 });
          console.log(JSON.stringify({ result: 'served' }));
        } catch (error) {
          console.log(JSON.stringify({ result: 'rejected', name: error.name, message: error.message, dimension: error.dimension, maxBytes: error.maxBytes, snapshotSize: error.snapshotSize, retryable: error.retryable, memorySamples }));
        }
      `;
      const cleanEnv = { ...process.env };
      for (const name of Object.keys(cleanEnv)) {
        if (name.startsWith('QWEN_')) delete cleanEnv[name];
      }
      delete cleanEnv['NODE_OPTIONS'];
      const child = spawnSync(
        process.execPath,
        ['--max-old-space-size=256', '--input-type=module', '-e', probe],
        { encoding: 'utf8', env: cleanEnv, maxBuffer: 2 * 1024 * 1024 },
      );
      if (child.status !== 0) {
        throw new Error(
          `Memory guard probe failed (${child.status}/${child.signal}): ${child.stderr}`,
        );
      }
      const outcome = JSON.parse(child.stdout.trim()) as {
        result: string;
        name?: string;
        dimension?: string;
        maxBytes?: number;
        snapshotSize?: number;
        retryable?: boolean;
        memorySamples?: number;
      };
      expect(outcome).toMatchObject({
        result: 'rejected',
        name: 'SessionTranscriptTooLargeError',
        dimension: 'index',
      });
      expect(outcome.maxBytes).toBeLessThan(512 * 1024 * 1024);
      expect(outcome.memorySamples).toBeGreaterThan(0);
      expect(outcome.memorySamples).toBeLessThan(260_000 / 10);
      expect(outcome.snapshotSize).toBe(fileSize);
    } finally {
      await fs.rm(runtime, { recursive: true, force: true });
    }
  });

  // 【補足】ヒープ予算に再び余裕ができたら、プロンプト時刻を再問い合わせ（再計算）することを検証する。
  it('re-queries prompt time when the effective heap budget is available again', async () => {
    const records = longTurn(400, () => 'answer');
    await writeRecords(records);
    const expectedPromptTime = records[0]?.timestamp;
    setSessionTranscriptAvailableHeapBudgetForTest(64 * 1024);
    const reader = newReader();
    try {
      await expect(reader.getLastUserPromptAt(sessionId)).rejects.toMatchObject(
        {
          dimension: 'index',
          retryable: true,
        },
      );
    } finally {
      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    }

    expect(await reader.getLastUserPromptAt(sessionId)).toBe(
      expectedPromptTime,
    );
  });

  // 【補足】ヒープ予算の上限が有効でも、構造的な推定サイズ超過は「恒久的（再試行しても無駄）」として扱うこと。
  it('keeps structural estimate overflows terminal even when a heap budget cap is active', async () => {
    const oversizedUuid = 'u-' + 'a'.repeat(8 * 1024);
    await writeRecords([record(oversizedUuid, null, 'hello')]);
    setSessionTranscriptMaxIndexEstimateBytesForTest(8 * 1024);
    setSessionTranscriptAvailableHeapBudgetForTest(6 * 1024);
    try {
      let caught: unknown;
      try {
        await newReader().readPage(sessionId, { limit: 10 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
      const err = caught as SessionTranscriptTooLargeError;
      expect(err.dimension).toBe('index');
      expect(err.measuredBytes).toBeGreaterThan(8 * 1024);
      expect(err.retryable).toBeUndefined();
    } finally {
      setSessionTranscriptMaxIndexEstimateBytesForTest(undefined);
      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    }
  });

  // 【補足】最終段階の構造的推定超過も、ヒープ上限が有効なときに恒久的エラーとして扱うことを検証する。
  it('keeps final structural estimate overflows terminal even when a heap budget cap is active', async () => {
    const records: ChatRecord[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 6; i += 1) {
      const uuid = `${i % 2 === 0 ? 'u' : 'a'}-final-${i}-` + 'b'.repeat(2048);
      records.push(record(uuid, parent, i % 2 === 0 ? 'prompt' : 'reply'));
      parent = uuid;
    }
    await writeRecords(records);
    // Freeze heapUsed so cold-heap noise cannot trip maxHeapGrowthBytes first;
    // loop structural estimate stays under 140 KiB, while final estimate adds
    // runtimeUuids/replayUuids/navigationTurns (~199 KiB) and crosses 150 KiB.
    //
    // 日本語
    // heapUsed を固定し、cold 状態のヒープの揺らぎで maxHeapGrowthBytes が先に作動しないようにする。
    // ループ中の構造的推定は 140 KiB 未満に収まるが、最終推定では runtimeUuids/replayUuids/navigationTurns
    // （約 199 KiB）が加わり 150 KiB を超える。
    const fixedUsage = process.memoryUsage();
    const memSpy = vi.spyOn(process, 'memoryUsage').mockReturnValue(fixedUsage);
    setSessionTranscriptMaxIndexEstimateBytesForTest(150 * 1024);
    setSessionTranscriptAvailableHeapBudgetForTest(140 * 1024);
    try {
      let caught: unknown;
      try {
        await newReader().readPage(sessionId, { limit: 10 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
      const err = caught as SessionTranscriptTooLargeError;
      expect(err.dimension).toBe('index');
      expect(err.measuredBytes).toBeGreaterThan(150 * 1024);
      expect(err.retryable).toBeUndefined();
    } finally {
      memSpy.mockRestore();
      setSessionTranscriptMaxIndexEstimateBytesForTest(undefined);
      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    }
  });

  // 【補足】ヒープ制限による構造的拒否は、ヒープ使用量が一時的に高い状態なら「再試行可能（retryable）」とする。
  it('marks heap-limited structural rejections retryable when live heap occupancy is elevated', async () => {
    const records = longTurn(400, () => 'answer');
    await writeRecords(records);
    const { getHeapStatistics } = await import('node:v8');
    const heapLimit = getHeapStatistics().heap_size_limit;
    const original = process.memoryUsage.bind(process);
    const spy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
      const usage = original();
      return { ...usage, heapUsed: Math.max(0, heapLimit - 32 * 1024) };
    });
    try {
      await expect(
        newReader().readPage(sessionId, { limit: 10 }),
      ).rejects.toMatchObject({
        dimension: 'index',
        retryable: true,
      });
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】縮小ヒープでもアイドル状態（使用量が低い）のプロセスでは、ヒープ制限による拒否は恒久的とする。
  it('keeps heap-limited structural rejections terminal on an idle reduced-heap process', async () => {
    const readerUrl = pathToFileURL(
      path.resolve('dist/src/services/session-transcript-reader.js'),
    ).href;
    const { createWriteStream } = await import('node:fs');
    const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'heap-idle-512-'));
    try {
      const workspace = path.join(runtime, 'workspace');
      await fs.mkdir(workspace, { recursive: true });
      const denseSessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const chats = path.join(
        runtime,
        'projects',
        workspace.replace(/[^a-zA-Z0-9]/g, '-'),
        'chats',
      );
      await fs.mkdir(chats, { recursive: true });
      const target = path.join(chats, denseSessionId + '.jsonl');
      const out = createWriteStream(target);
      let parent: string | null = null;
      for (let i = 0; i < 420000; i += 1) {
        const uuid = 'idle-' + String(i).padStart(7, '0');
        const rec = {
          uuid,
          parentUuid: parent,
          sessionId: denseSessionId,
          timestamp: '2026-11-24T00:00:00.000Z',
          type: i % 2 === 0 ? 'user' : 'assistant',
          cwd: workspace,
          version: '0.28.3',
          message: {
            role: i % 2 === 0 ? 'user' : 'model',
            parts: [{ text: 't' }],
          },
        };
        if (!out.write(JSON.stringify(rec) + '\n')) {
          await new Promise<void>((resolve) => out.once('drain', resolve));
        }
        parent = uuid;
      }
      await new Promise<void>((resolve, reject) =>
        out.end((error: Error | null) => (error ? reject(error) : resolve())),
      );
      const probe = `
        import { SessionTranscriptReader } from ${JSON.stringify(readerUrl)};
        try {
          await new SessionTranscriptReader(${JSON.stringify(workspace)}, undefined, ${JSON.stringify(runtime)}).readPage(${JSON.stringify(denseSessionId)}, { limit: 10 });
          console.log(JSON.stringify({ result: 'served' }));
        } catch (error) {
          console.log(JSON.stringify({ result: 'rejected', name: error.name, dimension: error.dimension, retryable: error.retryable, maxBytes: error.maxBytes }));
        }
      `;
      const cleanEnv = { ...process.env };
      for (const name of Object.keys(cleanEnv)) {
        if (name.startsWith('QWEN_')) delete cleanEnv[name];
      }
      delete cleanEnv['NODE_OPTIONS'];
      const child = spawnSync(
        process.execPath,
        ['--max-old-space-size=512', '--input-type=module', '-e', probe],
        { encoding: 'utf8', env: cleanEnv, maxBuffer: 2 * 1024 * 1024 },
      );
      if (child.status !== 0) {
        throw new Error(
          `Idle 512 MiB probe failed (${child.status}/${child.signal}): ${child.stderr}`,
        );
      }
      const outcome = JSON.parse(child.stdout.trim()) as {
        result: string;
        name?: string;
        dimension?: string;
        retryable?: boolean;
        maxBytes?: number;
      };
      expect(outcome).toMatchObject({
        result: 'rejected',
        name: 'SessionTranscriptTooLargeError',
        dimension: 'index',
      });
      expect(outcome.retryable).toBeUndefined();
      expect(outcome.maxBytes).toBeLessThan(512 * 1024 * 1024);
    } finally {
      await fs.rm(runtime, { recursive: true, force: true });
    }
  });

  // 【補足】走査途中のヒープ急増は再試行可能とし、プロンプト時刻のキャッシュを汚染しない（失敗値を記憶しない）こと。
  it('marks a mid-scan heap spike retryable and does not poison the prompt cache', async () => {
    const records = longTurn(4, () => 'answer');
    await writeRecords(records);
    const expectedPromptTime = records[0]?.timestamp;
    setSessionTranscriptAvailableHeapBudgetForTest(64 * 1024);
    const baseline = process.memoryUsage();
    let calls = 0;
    const spy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
      calls += 1;
      // Call 1 is buildHeapUsedStart; call 2 is the first in-loop sample at
      // sequence 1 and must trip the mid-scan guard; call 3 (final check)
      // returns to baseline so only the loop guard can reject this fixture.
      //
      // 日本語
      // 1 回目の呼び出しは buildHeapUsedStart、2 回目は sequence 1 のループ内サンプルで、走査途中ガードを
      // 作動させる必要がある。3 回目（最終チェック）は基準値に戻すので、このフィクスチャを拒否できるのはループのガードだけになる。
      return calls === 2
        ? { ...baseline, heapUsed: baseline.heapUsed + 128 * 1024 }
        : baseline;
    });
    const reader = newReader();
    try {
      await expect(reader.getLastUserPromptAt(sessionId)).rejects.toMatchObject(
        {
          dimension: 'index',
          retryable: true,
        },
      );
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    }

    expect(await reader.getLastUserPromptAt(sessionId)).toBe(
      expectedPromptTime,
    );
  });

  // 【補足】走査後の最終ヒープ増加の急増も再試行可能とし、プロンプト時刻キャッシュを汚染しないこと。
  it('marks a final heap-growth spike retryable and does not poison the prompt cache', async () => {
    const records = longTurn(4, () => 'answer');
    await writeRecords(records);
    const expectedPromptTime = records[0]?.timestamp;
    setSessionTranscriptAvailableHeapBudgetForTest(64 * 1024);
    const baseline = process.memoryUsage();
    let calls = 0;
    const spy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
      calls += 1;
      // Calls 1 (buildHeapUsedStart) and 2 (sequence 1 loop sample) stay at
      // baseline; call 3 (finalHeapGrowth after the scan loop) spikes above 64 KiB.
      //
      // 日本語
      // 1 回目（buildHeapUsedStart）と 2 回目（sequence 1 のループサンプル）は基準値のまま、
      // 3 回目（走査ループ後の finalHeapGrowth）で 64 KiB 超に跳ね上げる。
      return calls <= 2
        ? baseline
        : { ...baseline, heapUsed: baseline.heapUsed + 128 * 1024 };
    });
    const reader = newReader();
    try {
      await expect(reader.getLastUserPromptAt(sessionId)).rejects.toMatchObject(
        {
          dimension: 'index',
          retryable: true,
        },
      );
      expect(calls).toBe(3);
    } finally {
      spy.mockRestore();
      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    }

    expect(await reader.getLastUserPromptAt(sessionId)).toBe(
      expectedPromptTime,
    );
  });

  // 【補足】1 行が上限を超える場合、その行全体をバッファに溜める前に拒否することを検証する。
  it('rejects a single oversized transcript line before buffering it whole', async () => {
    expect(SESSION_TRANSCRIPT_MAX_LINE_BYTES).toBe(32 * 1024 * 1024);

    await writeRecords([
      record('u-ok', null, 'small'),
      record('a-huge', 'u-ok', 'x'.repeat(16 * 1024)),
    ]);

    setSessionTranscriptMaxLineBytesForTest(4 * 1024);

    let caught: unknown;
    try {
      await newReader().readPage(sessionId, { limit: 10 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptPageTooLargeError);
    const err = caught as SessionTranscriptPageTooLargeError;
    expect(err.maxBytes).toBe(4 * 1024);
    expect(err.pageBytes).toBeGreaterThan(4 * 1024);
  });

  // 【補足】readRestoreProjection で replay.kind=all の総再生バイト数が予算を超える場合、
  // レコード本文を 1 件も読む前に拒否することを検証する。
  it('rejects replay.kind=all in readRestoreProjection before reading any record body when total replay bytes exceed the budget', async () => {
    expect(SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES).toBe(256 * 1024 * 1024);

    const lines: ChatRecord[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 6; i += 1) {
      const uuid = `body-${i}`;
      lines.push(record(uuid, parent, 'b'.repeat(12 * 1024)));
      parent = uuid;
    }
    const filePath = await writeRecords(lines);
    const stat = await fs.stat(filePath);

    setSessionTranscriptMaxAllReplayBytesForTest(32 * 1024);
    let selectedReads = 0;
    setSessionTranscriptSelectedLineReadHookForTest(() => {
      selectedReads += 1;
    });

    let caught: unknown;
    try {
      await newReader().readRestoreProjection(sessionId, {
        replay: { kind: 'all', hideInheritedHistory: false },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
    const err = caught as SessionTranscriptTooLargeError;
    expect(err.dimension).toBe('replay');
    expect(err.snapshotSize).toBe(stat.size);
    expect(err.maxBytes).toBe(32 * 1024);
    expect(err.measuredBytes).toBeGreaterThan(32 * 1024);
    expect(selectedReads).toBe(0);
  });

  // 【補足】キャッシュ区分の予算は超えるが構築上限内のインデックスは、キャッシュせずに返す（uncached）ことを検証する。
  it('serves a terse transcript uncached when its index exceeds the cache-class budget but stays within the build ceiling', async () => {
    const lines: ChatRecord[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 40; i += 1) {
      const uuid = `terse-${i}`;
      lines.push(record(uuid, parent, `m${i}`));
      parent = uuid;
    }
    await writeRecords(lines);

    // Cache-class budget refuses admission (~12 KiB < ~55 KiB), while the
    // decoupled hard build budget stays at its 512 MiB default.
    //
    // 日本語
    // キャッシュ区分の予算は受け入れを拒否する（約 12 KiB < 約 55 KiB）が、
    // それとは切り離された構築のハード予算は既定の 512 MiB のまま。
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(12 * 1024);
    setSessionTranscriptIndexCacheMaxBytesForTest(4 * 1024);

    const page = await newReader().readPage(sessionId, { limit: 10 });
    expect(page.records).toHaveLength(10);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  // 【補足】予算超過で getLastUserPromptAt が失敗した結果をメモ化（記憶）し、セッション一覧を繰り返し読んでも
  // 毎回インデックスを再構築しないことを検証する（index 予算 / page 予算の両方）。
  it.each(['index', 'page'])(
    'memoizes over-budget getLastUserPromptAt outcomes so repeated list reads do not rebuild (%s)',
    async (budgetKind) => {
      const lines: ChatRecord[] = [];
      let parent: string | null = null;
      for (let i = 0; i < 40; i += 1) {
        const uuid = `prompt-dense-${i}`;
        lines.push(
          record(uuid, parent, i === 39 ? 'x'.repeat(8 * 1024) : `m${i}`),
        );
        parent = uuid;
      }
      await writeRecords(lines);

      if (budgetKind === 'index') {
        setSessionTranscriptMaxIndexEstimateBytesForTest(16 * 1024);
      } else {
        setSessionTranscriptMaxLineBytesForTest(4 * 1024);
      }
      let yieldCount = 0;
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        yieldCount += 1;
      });

      const reader = newReader();
      expect(await reader.getLastUserPromptAt(sessionId)).toBeUndefined();
      const afterFirst = yieldCount;

      expect(await reader.getLastUserPromptAt(sessionId)).toBeUndefined();
      expect(yieldCount).toBe(afterFirst);
    },
  );

  // 【補足】永続化タイトルの選択に、アクティブ鎖全体ではなく範囲を限定した選択処理を使うことを検証する。
  it('uses the bounded persisted-title picker instead of the full active chain', async () => {
    const largeText = 'x'.repeat(70 * 1024);
    await writeRecords([
      record('u1', null, largeText),
      sys('title', 'u1', 'custom_title', {
        customTitle: 'Middle title',
        titleSource: 'manual',
      }),
      record('a1', 'title', largeText),
    ]);
    const service = svc();
    const projection = await service.readRestoreProjection(sessionId, NONE);
    expect(service.getSessionTitleInfo(sessionId)).toEqual({});
    expect(projection?.runtime.recording.customTitle).toBeUndefined();
    expect(projection?.runtime.recording.titleSource).toBeUndefined();
  });

  async function expectArtifactParity(url: string) {
    const [loaded, projection] = await loadAndRestore();
    expect(projection?.runtime.artifactSnapshot).toEqual(
      loaded?.artifactSnapshot,
    );
    expect(
      projection?.runtime.artifactSnapshot?.artifacts.map(({ id }) => id),
    ).toEqual([artifactId(url)]);
  }

  // 【補足】捨てられた枝をまたいでも、成果物（artifact）の選択がフルローダーと一致することを検証する。
  it('matches full-loader artifact selection across an abandoned branch', async () => {
    const artifactAt = (
      uuid: string,
      parentUuid: string,
      sequence: number,
      url: string,
    ) =>
      sys(
        uuid,
        parentUuid,
        'session_artifact_event',
        artifactEvent(
          url,
          url,
          `2026-01-01T00:00:0${sequence}.000Z`,
          T0,
          sequence,
        ),
      );
    await writeRecords([
      ...chain('prompt', 'answer'),
      record('abandoned', 'a1', 'dead branch'),
      artifactAt(
        'abandoned-artifact',
        'abandoned',
        2,
        'https://example.com/abandoned',
      ),
      artifactAt('active-artifact', 'a1', 1, 'https://example.com/active'),
      record('u2', 'a1', 'next prompt'),
      record('a2', 'u2', 'next answer'),
    ]);
    await expectArtifactParity('https://example.com/active');
  });

  // 【補足】先頭の成果物レコードを復元の開始時刻として使うことを検証する。
  it('uses a leading artifact record as the restore start time', async () => {
    const leadingTimestamp = '2025-12-31T23:59:59.000Z';
    await writeRecords([
      sys(
        'leading-artifact',
        null,
        'session_artifact_event',
        artifactEvent(
          'https://example.com/leading',
          'Leading artifact',
          leadingTimestamp,
        ),
        { timestamp: leadingTimestamp },
      ),
      record('u1', null, 'prompt'),
    ]);
    const [loaded, projection] = await loadAndRestore();
    expect(projection?.startTime).toBe(loaded?.conversation.startTime);
    expect(projection?.startTime).toBe(leadingTimestamp);
  });

  // 【補足】成果物の選択で、物理的なアクティブ断片マーカーを保持することを検証する。
  it('preserves physical active-fragment markers for artifact selection', async () => {
    const url = 'https://example.com/fragmented';
    await writeRecords([
      record('u1', null, 'first fragment'),
      sys(
        'artifact',
        'u1',
        'session_artifact_event',
        artifactEvent(url, 'Fragmented', T1, T0),
      ),
      record('u1', null, 'second fragment'),
      record('dead', null, 'abandoned blocker'),
      record('u1', null, 'final fragment'),
    ]);
    await expectArtifactParity(url);
  });

  // 【補足】直近の復元再生（recent）を、より古い Goal ブートストラップ（初期状態）と組み合わせて選ぶことを検証する。
  it('selects recent restore replay with an older Goal bootstrap', async () => {
    const goalPayload = goalStatePayload('continue', 'goal', 'goal-1', 1);
    await writeRecords([
      ...chain('one', 'one answer'),
      sys('goal', 'a1', 'goal_state', goalPayload),
      record('u2', 'goal', 'two'),
      record('a2', 'u2', 'two answer'),
      record('u3', 'a2', 'three'),
      record('a3', 'u3', 'three answer'),
    ]);
    const projection = await coldProjection(recent());
    expect(projection?.replay).toMatchObject({
      records: [
        expect.objectContaining({ uuid: 'u3' }),
        expect.objectContaining({ uuid: 'a3' }),
      ],
      hasMore: true,
      anchorRecordId: 'u3',
      replay: {
        goalState: goalPayload.snapshot,
        goalCause: goalPayload.cause,
      },
    });
  });

  // 【補足】継承履歴を隠すフィルター（hideInheritedHistory）は再生（replay）にだけ適用し、モデル履歴には適用しないこと。
  it('applies inherited-history filtering only to replay', async () => {
    await writeRecords([
      inherited(record('u1', null, 'inherited prompt'), 'parent'),
      inherited(record('a1', 'u1', 'inherited answer'), 'parent'),
      inherited(
        sys('goal', 'a1', 'goal_state', goalStatePayload('inherited goal')),
        'parent',
      ),
      record('u2', 'goal', 'branch prompt'),
      record('a2', 'u2', 'branch answer'),
    ]);
    const reader = newReader();
    const visible = await reader.readRestoreProjection(sessionId, all(false));
    const hidden = await reader.readRestoreProjection(sessionId, all(true));

    expect(uuids(visible?.replay?.records)).toEqual([
      'u1',
      'a1',
      'goal',
      'u2',
      'a2',
    ]);
    expect(uuids(hidden?.replay?.records)).toEqual(['u2', 'a2']);
    expect(hidden?.runtime.apiHistory).toEqual(visible?.runtime.apiHistory);
    expect(visible?.runtime.goalRecoverySourceUuid).toBe('goal');
    expect(hidden?.runtime.goalRecoverySourceUuid).toBe('goal');
    expect(hidden?.replay?.goalRecoverySourceUuid).toBeUndefined();
    expect(hidden?.runtime.goalRecords).toEqual([
      expect.objectContaining({ uuid: 'goal' }),
    ]);

    const hiddenLive = await reader.readLiveRestoreProjection(
      sessionId,
      all(true),
    );
    expect(uuids(hiddenLive?.replay?.records)).toEqual(['u2', 'a2']);
    expect(hiddenLive?.goalRecoverySourceUuid).toBeUndefined();
    expect(hiddenLive?.goalRecords).toBeUndefined();
  });

  // 【補足】Goal ブートストラップの優先順位は、フィルター後に見える履歴から選ぶことを検証する。
  it('selects Goal bootstrap precedence from filtered visible history', async () => {
    await writeRecords([
      record('u0', null, 'older prompt'),
      record('a0', 'u0', 'older answer'),
      sys('visible-goal', 'a0', 'goal_state', goalStatePayload('visible goal')),
      inherited(
        sys(
          'hidden-goal',
          'visible-goal',
          'goal_state',
          goalStatePayload('hidden goal'),
        ),
        'parent',
      ),
      record('u1', 'hidden-goal', 'branch prompt'),
      record('a1', 'u1', 'branch answer'),
      record('u2', 'a1', 'latest prompt'),
      record('a2', 'u2', 'latest answer'),
    ]);
    const reader = newReader();
    const cold = await reader.readRestoreProjection(sessionId, recent(2, true));
    const live = await reader.readLiveRestoreProjection(
      sessionId,
      recent(2, true),
    );

    expect(uuids(cold?.replay?.records)).toEqual(['u2', 'a2']);
    expect(cold?.runtime.goalRecoverySourceUuid).toBe('hidden-goal');
    expect(cold?.replay?.goalRecoverySourceUuid).toBe('visible-goal');
    expect(cold?.replay?.goalBootstrapRecords).toEqual([
      expect.objectContaining({ uuid: 'visible-goal' }),
    ]);
    expect(live?.goalRecoverySourceUuid).toBe('visible-goal');
    expect(uuids(live?.goalRecords)).toEqual(['visible-goal']);
  });

  // 【補足】再開時のトークン数の選択に、集約された最終 usage メタデータ（トークン使用量）を使うことを検証する。
  it('uses the aggregated final usage metadata when selecting resume tokens', async () => {
    await writeRecords([
      record('u1', null, 'first'),
      {
        ...record('a1', 'u1', 'earlier answer'),
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 3 },
      },
      record('u2', 'a1', 'second'),
      {
        ...record('a2', 'u2', 'latest answer'),
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      },
      {
        ...record('a2', 'u2', 'latest tail'),
        usageMetadata: {
          promptTokenCount: 0,
          totalTokenCount: 0,
          candidatesTokenCount: 0,
        },
      },
    ]);
    const [loaded, projection] = await loadAndRestore();
    expect(projection?.runtime.resumeTokenCounts).toEqual(
      getResumeTokenCounts(loaded!.conversation),
    );
    expect(projection?.runtime.resumeTokenCounts).toMatchObject({
      promptTokenCount: 20,
    });
  });

  // 【補足】後続のスナップショットでない帰属（attribution）レコードは、フルローダーと同様に無視する。
  it('ignores a later non-snapshot attribution record like the full loader', async () => {
    const snapshot = {
      type: 'attribution-snapshot' as const,
      version: 1,
      surface: 'cli',
      fileStates: {},
      promptCount: 2,
      promptCountAtLastCommit: 1,
    };
    await writeRecords([
      record('u1', null, 'prompt'),
      sys('attribution', 'u1', 'attribution_snapshot', { snapshot }),
      sys('malformed-attribution', 'attribution', 'attribution_snapshot', {
        ignored: true,
      }),
      record('a1', 'malformed-attribution', 'answer'),
    ]);
    const projection = await coldProjection();
    expect(projection?.runtime.attributionSnapshot).toEqual(snapshot);
  });

  // 【補足】凍結したトランスクリプトが変更されたら、cold プロジェクションを拒否することを検証する。
  it('rejects a cold projection when the frozen transcript changes', async () => {
    const filePath = await writeRecords([record('u1', null, 'one')]);
    let appended = false;
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath !== filePath || appended) return;
      appended = true;
      await appendRecords(filePath, record('a1', 'u1', 'late'));
    });
    await rejectsWith(coldProjection(), Unavailable);
    expectEmptyCache();
  });

  // 【補足】凍結したトランスクリプトが削除された場合はスナップショット利用不可（Unavailable）として報告する。
  it('reports a removed frozen transcript as snapshot-unavailable', async () => {
    const filePath = await writeRecords([record('u1', null, 'one')]);
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath === filePath) await fs.unlink(filePath);
    });
    await rejectsWith(coldProjection(), Unavailable);
    expectEmptyCache();
  });

  // 【補足】不正な recent 指定（limit など）は走査前に拒否することを検証する。
  it('rejects an invalid recent projection before scanning', async () => {
    const builds = countBuilds(await writeRecords([record('u1', null, 'one')]));
    await rejectsWith(coldProjection(recent(0)), RangeError);
    expect(builds.count).toBe(0);
  });

  // 【補足】空のセッションでは cold プロジェクションを返さず（undefined）、他セッションのものは拒否する。
  it('returns no cold projection for empty sessions and rejects foreign ones', async () => {
    await writeRawTranscript('');
    const reader = newReader();
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeUndefined();

    await writeRawTranscript('{not-json}\n');
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeUndefined();

    await writeRecords([record('u1', null, 'foreign')]);
    const foreign = { validateFirstRecord: () => false };
    await rejectsWith(
      reader.readRestoreProjection(sessionId, NONE, foreign),
      Unavailable,
    );
    await rejectsWith(
      reader.readLiveRestoreProjection(sessionId, NONE, foreign),
      Unavailable,
    );
  });

  // 【補足】cold 復元でトランスクリプトがない場合は安全側に失敗（fail closed）すること。
  it('fails closed when a cold restore transcript is missing', async () => {
    await rejectsWith(coldProjection(), Unavailable);
  });

  // 【補足】メタデータのみのセッションでも本当の葉（leaf）を保持することを検証する。
  it('preserves the real leaf for a metadata-only session', async () => {
    await writeRecords([
      sys('source', null, 'session_source', {
        sourceType: 'daemon',
        sourceId: 'metadata-only',
      }),
    ]);
    const projection = await coldProjection();
    expect(projection?.runtime.apiHistory).toEqual([]);
    expect(projection?.runtime.recording).toMatchObject({
      lastCompletedUuid: 'source',
      sourceType: 'daemon',
      sourceId: 'metadata-only',
    });
  });

  // 【補足】最後の session_model ペイロード（使用モデルの記録）を復元することを検証する。
  it('restores the last session_model payload', async () => {
    await writeRecords([
      sys('model-1', null, 'session_model', {
        modelId: 'old-model',
        authType: 'openai',
      }),
      sys('model-2', 'model-1', 'session_model', {
        modelId: 'qwen3-coder-plus',
        authType: 'openai',
        baseUrl: 'https://example.test/v1',
      }),
      record('u1', 'model-2', 'prompt'),
      { ...record('a1', 'u1', 'answer'), model: 'other-turn-model' },
    ]);
    const recording = (await coldProjection())?.runtime.recording;
    expect(recording?.sessionModel).toEqual({
      modelId: 'qwen3-coder-plus',
      authType: 'openai',
      baseUrl: 'https://example.test/v1',
    });
    expect(recording?.lastAssistantModel).toBe('other-turn-model');
  });

  // 【補足】アクティブなブランチ上の最後の有効なワークフローモードを、再生とは独立に選ぶことを検証する。
  it('selects the last valid workflow mode on the active branch independently of replay', async () => {
    await writeRecords([
      sys('mode-off', null, 'session_workflow_mode', { enabled: false }),
      record('u1', 'mode-off', 'first'),
      record('a1', 'u1', 'answer'),
      sys('mode-abandoned', 'a1', 'session_workflow_mode', { enabled: true }),
      record('u2', 'mode-abandoned', 'abandoned'),
      record('a2', 'u2', 'abandoned answer'),
      sys('rewind', 'a1', 'rewind', { truncatedCount: 1 }),
      sys('mode-invalid', 'rewind', 'session_workflow_mode', {
        enabled: 'true',
      }),
      record('u3', 'mode-invalid', 'active'),
      record('a3', 'u3', 'active answer'),
    ]);
    const projection = await coldProjection();
    expect(projection?.runtime.recording.sessionWorkflowMode).toEqual({
      enabled: false,
    });
    expect(JSON.stringify(projection?.runtime.apiHistory)).not.toContain(
      'enabled',
    );
    const loaded = await svc().loadSession(sessionId);
    expect(
      loaded?.conversation.messages.map((record) => record.uuid),
    ).not.toContain('mode-abandoned');
  });

  // 【補足】過去のフォーク地点を選んだ場合、モードのメタデータは元の先端（tip）ではなくその地点のものを使う。
  it('retains mode metadata on a selected historical fork, not the source tip', async () => {
    await writeRecords([
      sys('mode-off', null, 'session_workflow_mode', { enabled: false }),
      record('u1', 'mode-off', 'first'),
      record('a1', 'u1', 'answer'),
      sys('checkpoint', 'a1', 'branch_checkpoint', {
        v: 1,
        startExclusiveRecordUuid: null,
        assistantRecordUuid: 'a1',
      }),
      sys('mode-on', 'checkpoint', 'session_workflow_mode', { enabled: true }),
      record('u2', 'mode-on', 'second'),
      record('a2', 'u2', 'answer'),
    ]);
    const service = svc();
    expect(
      (await coldProjection())?.runtime.recording.sessionWorkflowMode,
    ).toEqual({ enabled: true });
    await service.forkSession(sessionId, otherSessionId, {
      atRecordId: 'checkpoint',
    });
    const fork = await service.readRestoreProjection(otherSessionId, NONE);
    expect(fork?.runtime.recording.sessionWorkflowMode).toEqual({
      enabled: false,
    });
    expect(
      (await coldProjection())?.runtime.recording.sessionWorkflowMode,
    ).toEqual({ enabled: true });
  });

  // 【補足】最後の有効な承認モード（approval mode）の状態を、再生とは独立に復元することを検証する。
  it('restores the last valid session approval state independently of replay', async () => {
    const yolo: ChatRecord = {
      ...record('approval-1', null, ''),
      type: 'system',
      subtype: 'session_approval_mode',
      message: undefined,
      systemPayload: { mode: ApprovalMode.YOLO },
    };
    const invalid = {
      ...record('approval-3', 'approval-2', ''),
      type: 'system' as const,
      subtype: 'session_approval_mode',
      message: undefined,
      systemPayload: {
        mode: ApprovalMode.PLAN,
        prePlanMode: ApprovalMode.PLAN,
      },
    };
    const autoWithIgnoredPredecessor = {
      ...record('approval-2', 'approval-1', ''),
      type: 'system' as const,
      subtype: 'session_approval_mode',
      message: undefined,
      systemPayload: {
        mode: ApprovalMode.AUTO,
        prePlanMode: 'not-a-mode',
      },
    };
    await writeRecords([
      yolo,
      autoWithIgnoredPredecessor as unknown as ChatRecord,
      invalid as unknown as ChatRecord,
    ]);

    const projection = await new SessionTranscriptReader(
      workspaceDir,
    ).readRestoreProjection(sessionId, { replay: { kind: 'none' } });

    expect(projection?.runtime.recording.sessionApprovalMode).toEqual({
      mode: ApprovalMode.AUTO,
    });
  });

  // 【補足】旧形式の Plan 承認レコードの直前状態（predecessor）が不明なら default とみなすことを検証する。
  it('defaults a legacy Plan approval record predecessor to default', async () => {
    await writeRecords([
      {
        ...record('approval-1', null, ''),
        type: 'system',
        subtype: 'session_approval_mode',
        message: undefined,
        systemPayload: { mode: ApprovalMode.PLAN },
      },
    ]);

    const projection = await new SessionTranscriptReader(
      workspaceDir,
    ).readRestoreProjection(sessionId, { replay: { kind: 'none' } });

    expect(projection?.runtime.recording.sessionApprovalMode).toEqual({
      mode: ApprovalMode.PLAN,
      prePlanMode: ApprovalMode.DEFAULT,
    });
  });

  // 【補足】末尾が不正でも、最後の有効な Plan 実行モードを保持することを検証する。
  it('keeps the last valid Plan execution mode when the tail is invalid', async () => {
    await writeRecords([
      {
        ...record('approval-1', null, ''),
        type: 'system',
        subtype: 'session_approval_mode',
        message: undefined,
        systemPayload: {
          mode: ApprovalMode.PLAN,
          prePlanMode: ApprovalMode.YOLO,
          planExecutionMode: ApprovalMode.AUTO_EDIT,
        },
      },
      {
        ...record('approval-2', 'approval-1', ''),
        type: 'system',
        subtype: 'session_approval_mode',
        message: undefined,
        systemPayload: {
          mode: ApprovalMode.PLAN,
          prePlanMode: ApprovalMode.YOLO,
          planExecutionMode: ApprovalMode.PLAN,
        },
      } as ChatRecord,
    ]);

    const projection = await new SessionTranscriptReader(
      workspaceDir,
    ).readRestoreProjection(sessionId, { replay: { kind: 'none' } });

    expect(projection?.runtime.recording.sessionApprovalMode).toEqual({
      mode: ApprovalMode.PLAN,
      prePlanMode: ApprovalMode.YOLO,
      planExecutionMode: ApprovalMode.AUTO_EDIT,
    });
  });

  // 【補足】巻き戻し後は、アクティブなブランチから承認状態を選ぶことを検証する。
  it('selects approval state from the active branch after rewind', async () => {
    const approval = (
      uuid: string,
      parentUuid: string | null,
      mode: ApprovalMode,
    ): ChatRecord => ({
      ...record(uuid, parentUuid, ''),
      type: 'system',
      subtype: 'session_approval_mode',
      message: undefined,
      systemPayload: { mode },
    });
    await writeRecords([
      approval('approval-default', null, ApprovalMode.DEFAULT),
      record('u1', 'approval-default', 'first'),
      record('a1', 'u1', 'answer'),
      approval('approval-abandoned', 'a1', ApprovalMode.YOLO),
      record('u2', 'approval-abandoned', 'abandoned'),
      record('a2', 'u2', 'abandoned answer'),
      {
        ...record('rewind', 'a1', ''),
        type: 'system',
        subtype: 'rewind',
        message: undefined,
        systemPayload: { truncatedCount: 1 },
      },
      approval('approval-active', 'rewind', ApprovalMode.AUTO),
      record('u3', 'approval-active', 'active'),
      record('a3', 'u3', 'active answer'),
    ]);

    const projection = await new SessionTranscriptReader(
      workspaceDir,
    ).readRestoreProjection(sessionId, { replay: { kind: 'none' } });

    expect(projection?.runtime.recording.sessionApprovalMode).toEqual({
      mode: ApprovalMode.AUTO,
    });
  });

  // 【補足】プロンプトのスナップショットを読み込み・フォークを通して保持し、復元状態やモデル入力を変えないこと。
  it('preserves prompt snapshots through load and fork without changing restored state or model input', async () => {
    const messages = chain(...TWO_TURNS);
    const executionContext = {
      modelId: 'recorded-prompt-model',
      authType: 'openai',
      approvalMode: ApprovalMode.YOLO,
    };
    messages[2].executionContext = executionContext;
    await writeRecords(messages);
    const service = svc();
    const loaded = await service.loadSession(sessionId);
    expect(loaded?.conversation.messages[0].executionContext).toBeUndefined();
    expect(loaded?.conversation.messages[2].executionContext).toEqual(
      executionContext,
    );
    const restored = await service.readRestoreProjection(sessionId, NONE);
    expect(
      restored?.runtime.apiHistory.map(({ role, parts }) => ({ role, parts })),
    ).toEqual(messages.map((message) => message.message));
    expect(restored?.runtime.recording.sessionModel).toBeUndefined();
    expect(restored?.runtime.recording.sessionApprovalMode).toBeUndefined();

    await service.forkSession(sessionId, otherSessionId);
    const fork = await service.loadSession(otherSessionId);
    expect(fork?.conversation.messages[0].executionContext).toBeUndefined();
    expect(fork?.conversation.messages[2].executionContext).toEqual(
      executionContext,
    );
  });

  // 【補足】session_model レコードがない場合、最後の assistant レコードのモデル（lastAssistantModel）を捕捉する。
  it('captures lastAssistantModel when no session_model record exists', async () => {
    await writeRecords([
      record('u1', null, 'prompt'),
      { ...record('a1', 'u1', 'answer'), model: 'session-a-model' },
    ]);
    const recording = (await coldProjection())?.runtime.recording;
    expect(recording?.sessionModel).toBeUndefined();
    expect(recording?.lastAssistantModel).toBe('session-a-model');
  });

  // 【補足】末尾の圧縮が最後の assistant レコードを除外していても、再開時に lastAssistantModel を捕捉する。
  it('captures lastAssistantModel on resume when a trailing compression excludes the last assistant record', async () => {
    await writeRecords([
      record('u1', null, 'prompt'),
      { ...record('a1', 'u1', 'answer'), model: 'session-a-model' },
      sys('compression', 'a1', 'chat_compression', compressedTurn()),
    ]);
    const recording = (await coldProjection())?.runtime.recording;
    expect(recording?.sessionModel).toBeUndefined();
    expect(recording?.lastAssistantModel).toBe('session-a-model');
  });

  // 【補足】末尾の session_model ペイロードが使えない場合、最後の有効なものを保持する。
  it('keeps the last valid session_model when a trailing payload is unusable', async () => {
    await writeRecords([
      sys('model-1', null, 'session_model', {
        modelId: 'qwen3-coder-plus',
        authType: 'openai',
      }),
      sys('model-2', 'model-1', 'session_model', {
        modelId: 42,
        authType: 'openai',
      }),
    ]);
    expect((await coldProjection())?.runtime.recording.sessionModel).toEqual({
      modelId: 'qwen3-coder-plus',
      authType: 'openai',
    });
  });

  // 【補足】使える文字列ペアでない session_model ペイロードは捨てることを検証する。
  it('drops a session_model payload that is not a usable string pair', async () => {
    await writeRecords([
      sys('model-1', null, 'session_model', {
        modelId: 42,
        authType: 'openai',
      }),
    ]);
    expect(
      (await coldProjection())?.runtime.recording.sessionModel,
    ).toBeUndefined();
  });

  // 【補足】不正な圧縮レコードに対する失敗時の振る舞いを（従来どおりに）保つことを検証する。
  it('preserves malformed compression failure behavior', async () => {
    await writeRecords([
      record('u1', null, 'prompt'),
      sys('compression', 'u1', 'chat_compression', {
        compressedHistory: { malformed: true },
      }),
      record('a1', 'compression', 'answer'),
    ]);
    const loaded = await svc().loadSession(sessionId);
    expect(() => buildApiHistoryFromConversation(loaded!.conversation)).toThrow(
      TypeError,
    );
    await rejectsWith(coldProjection(), TypeError);
  });

  // 【補足】Goal 候補の正規化を行っても、回復時の優先順位は変えないことを検証する。
  it('normalizes Goal candidates without changing recovery precedence', async () => {
    const validGoal = goalStatePayload(
      'keep the valid v2 state',
      'u1',
      'goal-1',
    );
    await writeRecords([
      record('u1', null, 'prompt'),
      // A goal_status card from a build before #7895 is history, not a
      // recovery candidate: it is neither normalized nor carried.
      //
      // 日本語
      // #7895 より前のビルドが書いた goal_status カードは単なる履歴であり、回復候補ではない。
      // 正規化も引き継ぎもされない。
      sys('legacy', 'u1', 'slash_command', {
        phase: 'result',
        rawCommand: '/goal legacy',
        outputHistoryItems: [
          { type: 'message', text: 'discard me' },
          { type: 'goal_status', kind: 'set', condition: 'legacy goal' },
        ],
      }),
      sys('valid-goal', 'legacy', 'goal_state', validGoal),
      sys('malformed-goal', 'valid-goal', 'goal_state', {
        v: 2,
        cause: 'create',
        snapshot: null,
      }),
      record('a1', 'malformed-goal', 'answer'),
    ]);
    const projection = await coldProjection();
    expect(recoverGoalFromRecords(projection!.runtime.goalRecords)).toEqual({
      kind: 'v2',
      payload: validGoal,
    });
    expect(projection?.runtime.goalRecoverySourceUuid).toBe('valid-goal');
    expect(projection?.runtime.goalRecords).toEqual([
      expect.objectContaining({ uuid: 'valid-goal', systemPayload: validGoal }),
      expect.objectContaining({ uuid: 'malformed-goal', systemPayload: null }),
    ]);
  });

  // 【補足】事前読み取りで見つかった不正な Goal レコードを、他の利用者へは 1 回だけ渡す（重複させない）こと。
  it('dispatches a pre-read malformed Goal record to other consumers once', async () => {
    await writeRecords([
      record('u1', null, 'prompt'),
      sub('a-goal', 'u1', 'model payload', 'goal_state', { malformed: true }),
    ]);
    const [loaded, projection] = await loadAndRestore();
    expect(projection?.runtime.apiHistory).toEqual(
      buildApiHistoryFromConversation(loaded!.conversation),
    );
    expect(projection?.runtime.apiHistory).toHaveLength(2);
    expect(recoverGoalFromRecords(projection!.runtime.goalRecords)).toEqual({
      kind: 'unsupported',
      reason: expect.stringContaining('a-goal'),
    });
  });

  // 【補足】cold ランタイム状態なしで、範囲の狭いライブプロジェクションを読めることを検証する。
  it('reads a narrow live projection without cold runtime state', async () => {
    await writeRecords([
      record('u1', null, 'one'),
      sys(
        'artifact',
        'u1',
        'session_artifact_event',
        artifactEvent('https://example.com/live', 'Live'),
      ),
      record('a1', 'u1', 'one answer'),
      record('u2', 'a1', 'two'),
      record('a2', 'u2', 'two answer'),
    ]);
    const reader = newReader();
    const liveLoad = await reader.readLiveRestoreProjection(
      sessionId,
      recent(),
    );
    const liveResume = await reader.readLiveRestoreProjection(sessionId, NONE);

    expect(uuids(liveLoad?.replay?.records)).toEqual(['u2', 'a2']);
    expect(liveLoad?.artifactSnapshot?.artifacts).toHaveLength(1);
    expect(liveResume?.replay).toBeUndefined();
    expect(liveResume?.artifactSnapshot).toEqual(liveLoad?.artifactSnapshot);
    expect(liveResume).not.toHaveProperty('runtime');
    expectRestoreAttribute('index_cache_state', 'miss');
    expectRestoreAttribute('index_cache_state', 'hit');
  });

  // 【補足】後方ページは通常のユーザーターンの境界に揃えることを検証する（ターンの途中から始めない）。
  it('keeps backward pages within a normal user turn boundary', async () => {
    await writeRecords([
      ...toolTurn('first prompt', 'a1', 'first answer'),
      record('u2', 'a1', 'second prompt'),
      record('a2', 'u2', 'second answer'),
    ]);
    const page = await readPage({ beforeRecordId: 'u2', limit: 4 });
    expect(uuids(page.records)).toEqual(['u1', 'a-tool', 't1', 'a1']);
  });

  // 【補足】ページ内の assistant レコードに対して、検証済みのブランチポイント（巻き戻し可能地点）を投影する。
  it('projects validated branch points for Assistant records in the page', async () => {
    await writeRecords([
      ...chain('prompt', 'answer'),
      branchCheckpoint('checkpoint-1'),
    ]);
    const page = await readPage({ ...BACK, limit: 2 });
    expect(uuids(page.records)).toContain('a1');
    expect(page.branchPointsByAssistantUuid).toEqual({ a1: 'checkpoint-1' });
    expect(vi.mocked(fs.open)).toHaveBeenCalledTimes(1);
  });

  // 【補足】より前の重複レコードに隠されたチェックポイントは、ブランチポイントとして提示しない。
  it('does not advertise a checkpoint shadowed by an earlier duplicate record', async () => {
    await writeRecords([
      ...chain('prompt', 'answer'),
      { ...record('dup', 'a1', 'ordinary duplicate'), type: 'assistant' },
      branchCheckpoint('dup'),
    ]);
    expect((await readPage()).branchPointsByAssistantUuid).toBeUndefined();
  });

  // 【補足】subtype を持たない最初の重複レコードにマージされたチェックポイントも提示しない。
  it('does not advertise a checkpoint merged into a subtype-less first duplicate', async () => {
    await writeRecords([
      ...chain('prompt', 'answer'),
      { ...record('dup', 'a1', ''), type: 'system', message: undefined },
      branchCheckpoint('dup'),
    ]);
    expect((await readPage()).branchPointsByAssistantUuid).toBeUndefined();
  });

  // 【補足】チェックポイントが後のページにあるブランチポイントも報告することを検証する。
  it('reports a branch point whose checkpoint falls on a later page', async () => {
    await writeRecords([
      ...chain('prompt', 'answer'),
      branchCheckpoint('checkpoint-1'),
      record('u2', 'checkpoint-1', 'next prompt'),
      record('a2', 'u2', 'next answer'),
    ]);
    const page = await readPage({ limit: 2 });
    expect(uuids(page.records)).toEqual(['u1', 'a1']);
    expect(page.branchPointsByAssistantUuid).toEqual({ a1: 'checkpoint-1' });
  });

  // 【補足】復元時の再生ページでもブランチポイントを提示することを検証する。
  it('advertises branch points on the restore replay pages', async () => {
    await writeRecords([
      ...chain('prompt', 'answer'),
      branchCheckpoint('checkpoint-1'),
    ]);
    const reader = newReader();
    const restored = await reader.readRestoreProjection(sessionId, all(false));
    expect(uuids(restored?.replay?.records)).toContain('a1');
    expect(restored?.replay?.branchPointsByAssistantUuid).toEqual({
      a1: 'checkpoint-1',
    });

    const live = await reader.readLiveRestoreProjection(sessionId, all(false));
    expect(live?.replay?.branchPointsByAssistantUuid).toEqual({
      a1: 'checkpoint-1',
    });
  });

  // 【補足】レコード件数の上限を超えても、長いユーザーターンは途中で切らず丸ごと返すことを検証する。
  it('keeps a long user turn complete when it exceeds the record limit', async () => {
    await writeRecords([
      ...toolTurn('prompt', 'a-final', 'final answer'),
      record('u2', 'a-final', 'next prompt'),
    ]);
    const page = await readPage({ beforeRecordId: 'u2', limit: 2 });
    expectPage(page, ['u1', 'a-tool', 't1', 'a-final'], false);
  });

  // 【補足】境界揃え（alignment）の後に maxBytes を超える後方ターンでも返すことを検証する。
  it('returns a backward turn that exceeds maxBytes after alignment', async () => {
    const turnRecords = toolTurn('prompt', 'a-final', 'final answer');
    await writeRecords([
      ...turnRecords,
      record('u2', 'a-final', 'next prompt'),
    ]);
    const page = await readPage({
      beforeRecordId: 'u2',
      limit: 2,
      // The turn exceeds the soft budget, but it still fits one extra
      // budget (2 * maxBytes), so alignment admits it whole.
      //
      // 日本語
      // このターンはソフト予算を超えるが、追加予算 1 つ分（2 * maxBytes）にはまだ収まるので、
      // 境界揃えによって丸ごと採用される。
      maxBytes: Math.ceil(jsonBytes(...turnRecords) / 2),
    });
    expectPage(page, ['u1', 'a-tool', 't1', 'a-final'], false);
  });

  // 【補足】アクティブな鎖の外にある後方境界は拒否することを検証する。
  it('rejects a backward boundary outside the active chain', async () => {
    await writeRecords(chain('root', 'answer'));
    await rejectsWith(readPage({ beforeRecordId: 'missing' }), BadCursor);
  });

  // 【補足】新しいレコードが追記された後も、凍結スナップショットの続きを読めることを検証する（追記分は混ざらない）。
  it('continues a frozen snapshot after new records are appended', async () => {
    const filePath = await writeRecords(chain('root', 'assistant', 'second'));
    const reader = newReader();
    const first = await reader.readPage(sessionId, { limit: 2 });
    await appendRecords(filePath, record('a2', 'u2', 'late append'));
    const second = await readAfter(reader, first.nextCursorState!, {
      limit: 2,
    });
    expectPage(second, ['u2'], false);
  });

  // 【補足】他セッションのカーソルは、トランスクリプトファイルに触れる前に拒否することを検証する。
  it('rejects cursors from another session before touching transcript files', async () => {
    const { reader, state } = await firstPage('root', 'assistant');
    await rejectsWith(
      reader.readPage(otherSessionId, { cursor: encodeCursor(state) }),
      BadCursor,
    );
  });

  // 【補足】不正な形式・未対応バージョンのカーソルを拒否することを検証する。
  it('rejects malformed and unsupported-version cursors', async () => {
    await rejectsWith(readPage({ cursor: 'not-a-cursor' }), BadCursor);
    const { reader, state } = await firstPage('root', 'assistant');
    await rejectsWith(readAfter(reader, { ...state, v: 99 as 1 }), BadCursor);
  });

  // 【補足】凍結したスナップショットが切り詰められた（truncate）後のカーソルは拒否する。
  it('rejects a cursor after the frozen snapshot is truncated', async () => {
    const { filePath, reader, state } = await firstPage(
      'root',
      'assistant',
      'second',
    );
    await fs.truncate(filePath, 1);
    await rejectsWith(readAfter(reader, state), Unavailable);
  });

  // 【補足】凍結時のファイル同一性（dev/ino）が一致しなくなったカーソルは拒否する。
  it('rejects a cursor when the frozen file identity no longer matches', async () => {
    const { reader, state } = await firstPage('root', 'assistant', 'second');
    const fileIdentity = { dev: 999_999, ino: 999_999 };
    await rejectsWith(
      readAfter(reader, { ...state, fileIdentity }),
      Unavailable,
    );
  });

  // 【補足】ファイルシステムが inode 0 を返す（同一性を inode で確認できない）環境でもページングできること。
  it('paginates when the filesystem reports inode zero', async () => {
    statFault.zeroInode = true;
    const { reader, first, state } = await firstPage(
      'root',
      'assistant',
      'second',
    );
    expectPage(first, ['u1'], true);
    expect(state.fileIdentity.ino).toBe(0);
    const second = await readAfter(reader, state);
    expect(uuids(second.records)).toEqual(['a1', 'u2']);
  });

  // 【補足】凍結時の inode がファイルと一致しないカーソルは拒否する。
  it('rejects a cursor whose frozen inode no longer matches the file', async () => {
    const { reader, state } = await firstPage('root', 'assistant', 'second');
    const fileIdentity = { ...state.fileIdentity, ino: 0 };
    await rejectsWith(
      readAfter(reader, { ...state, fileIdentity }),
      Unavailable,
    );
  });

  // 【補足】inode が 2^53 を超えるファイル同一性（Windows のファイルインデックス）を受け入れることを検証する。
  it('accepts a file identity whose inode exceeds 2^53 (Windows file index)', async () => {
    const { reader, state } = await firstPage('root', 'assistant');
    // Windows derives Stats.ino from a 64-bit file index above 2^53, so a
    // safe-integer gate would reject every cursor there. The large inode must
    // pass shape validation and reach (and fail) the real identity match.
    //
    // 日本語
    // Windows は Stats.ino を 2^53 を超える 64 ビットのファイルインデックスから導出するため、
    // 安全な整数（safe integer）かどうかで弾くと、そこではすべてのカーソルが拒否されてしまう。
    // 大きな inode は形式検証を通過し、実際の同一性照合まで到達（してそこで失敗）しなければならない。
    const bigIno = 2 ** 53 + 2;
    expect(Number.isSafeInteger(bigIno)).toBe(false);
    const fileIdentity = { dev: 1, ino: bigIno };
    await rejectsWith(
      readAfter(reader, { ...state, fileIdentity }),
      Unavailable,
    );
  });

  // 【補足】カーソル内のバイトオフセットが安全な整数でなければ、引き続き拒否することを検証する。
  it('still rejects a non-safe-integer byte offset in a cursor', async () => {
    const { reader, state } = await firstPage('root', 'assistant');
    // snapshotSize/position are arithmetic operands and stay safe-integer even
    // though dev/ino were relaxed for Windows.
    //
    // 日本語
    // snapshotSize/position は算術演算に使うので、dev/ino を Windows 向けに緩めた後も安全な整数のまま検証する。
    const unsafeOffset = 2 ** 53 + 2;
    expect(Number.isSafeInteger(unsafeOffset)).toBe(false);
    await rejectsWith(
      readAfter(reader, { ...state, snapshotSize: unsafeOffset }),
      BadCursor,
    );
  });

  // 【補足】位置がアクティブな鎖を越えているカーソルは拒否する。
  it('rejects cursors whose position is past the active chain', async () => {
    const { reader, state } = await firstPage('root', 'assistant', 'second');
    await rejectsWith(
      readAfter(reader, { ...state, position: 999 }),
      BadCursor,
    );
  });

  // 【補足】parentUuid が循環していても無限ループせずに終了することを検証する。
  it('terminates cyclic parentUuid chains without looping', async () => {
    await writeRecords([
      record('u1', 'a1', 'root'),
      record('a1', 'u1', 'assistant'),
    ]);
    const page = await readPage({ limit: 10 });
    expectPage(page, ['u1', 'a1'], false);
  });

  // 【補足】同じアクティブ uuid の複数の物理レコードを 1 件に集約することを検証する。
  it('aggregates multiple physical records for the same active uuid', async () => {
    await writeRecords([
      record('u1', null, 'hello'),
      record('u1', null, ' world'),
      record('a1', 'u1', 'reply'),
    ]);
    const page = await readPage({ limit: 1 });
    expect(page.records).toHaveLength(1);
    expect(page.records[0]?.uuid).toBe('u1');
    expect(page.records[0]?.message?.parts).toEqual([
      { text: 'hello' },
      { text: ' world' },
    ]);
    expect(page.hasMore).toBe(true);
  });

  // 【補足】parentUuid の欠落（親が見つからない）箇所を印付けし、存在しない uuid をページングしないこと。
  it('marks missing parentUuid gaps without paging phantom uuids', async () => {
    await writeRecords([
      record('u2', 'missing-a1', 'tail'),
      record('a2', 'u2', 'tail reply'),
    ]);
    const gaps = [{ childUuid: 'u2', missingParentUuid: 'missing-a1' }];
    const reader = newReader();
    const first = await reader.readPage(sessionId, { limit: 1 });
    expect(uuids(first.records)).toEqual(['u2']);
    expect(first.gaps).toEqual(gaps);
    expect(first.hasMore).toBe(true);

    const second = await readAfter(reader, first.nextCursorState!, {
      limit: 1,
    });
    expect(uuids(second.records)).toEqual(['a2']);
    expect(second.gaps).toEqual(gaps);
    expect(second.hasMore).toBe(false);
  });

  // 【補足】メモリ上の鍵キャッシュをリセットしても、カーソルは有効なまま（鍵はファイルに永続化されている）。
  it('keeps cursors valid after the in-memory key cache is reset', async () => {
    const { state } = await firstPage('hello', 'reply', 'next');
    const cursor = encodeCursor(state);
    resetSessionTranscriptIndexCacheForTest();
    const second = await readPage({ cursor, limit: 1 });
    expectPage(second, ['a1'], true);
  });

  // 【補足】メモリ上のコーデック（SessionTranscriptCursorCodec）を注入した場合、カーソル鍵ファイルを作らないこと。
  it('uses an injected in-memory codec without creating a cursor key file', async () => {
    await writeRecords(chain('hello', 'reply'));
    const key = Buffer.alloc(32, 7);
    const codec = new SessionTranscriptCursorCodec(key);
    key.fill(9);
    const sameOriginalKey = new SessionTranscriptCursorCodec(
      Buffer.alloc(32, 7),
    );
    const reader = new SessionTranscriptReader(workspaceDir, codec);
    const first = await reader.readPage(sessionId, { limit: 1 });
    const cursor = codec.encode(first.nextCursorState!);
    expect(sameOriginalKey.decode(cursor).sessionId).toBe(sessionId);
    const second = await reader.readPage(sessionId, { cursor, limit: 1 });

    expect(uuids(second.records)).toEqual(['a1']);
    await expect(fs.stat(cursorKeyPath())).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】別の鍵で署名された、または改ざんされたメモリ上のカーソルは拒否する。
  it('rejects in-memory cursors signed with another key or tampered', () => {
    const first = new SessionTranscriptCursorCodec(Buffer.alloc(32, 1));
    const second = new SessionTranscriptCursorCodec(Buffer.alloc(32, 2));
    const cursor = first.encode({
      v: 1,
      sessionId,
      fileIdentity: { dev: 1, ino: 2 },
      snapshotSize: 3,
      position: 1,
      leafUuid: 'leaf',
      startTime: 'start',
      lastUpdated: 'end',
    });
    expect(() => second.decode(cursor)).toThrow(BadCursor);
    expect(() => first.decode(`${cursor.slice(0, -1)}A`)).toThrow(BadCursor);
  });

  // 【補足】不正な長さのメモリ上カーソル鍵は拒否する。
  it('rejects an invalid in-memory cursor key length', () => {
    expect(() => new SessionTranscriptCursorCodec(Buffer.alloc(31))).toThrow(
      /must be 32 bytes/,
    );
  });

  // 【補足】永続化されたカーソル署名鍵が壊れていたら、警告して置き換えることを検証する。
  it('warns and replaces a corrupt persisted cursor signing key', async () => {
    const keyPath = cursorKeyPath();
    await fs.mkdir(path.dirname(keyPath), { recursive: true });
    await fs.writeFile(keyPath, 'corrupt-key\n', 'utf8');
    encodeCursor((await firstPage('root', 'assistant')).state);

    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('invalid cursor signing key'),
    );
    const replacement = Buffer.from(
      (await fs.readFile(keyPath, 'utf8')).trim(),
      'base64url',
    );
    expect(replacement).toHaveLength(32);
  });

  // 【補足】別のワークスペース向けに署名されたカーソルは拒否する。
  it('rejects cursors signed for another workspace', async () => {
    const cursor = encodeCursor(
      (await firstPage('hello', 'reply', 'next')).state,
    );
    const otherWorkspaceDir = path.join(runtimeDir, 'other-workspace');
    await fs.mkdir(otherWorkspaceDir, { recursive: true });
    await rejectsWith(
      new SessionTranscriptReader(otherWorkspaceDir).readPage(sessionId, {
        cursor,
      }),
      BadCursor,
    );
  });

  // 【補足】1 つの JSONL 行にくっついた同じ uuid の断片を重複させないことを検証する。
  it('does not duplicate same-uuid fragments parsed from one glued JSONL line', async () => {
    await writeRawTranscript(
      jsonLine(record('u1', null, 'hello'), record('u1', null, ' world')) +
        jsonLine(record('a1', 'u1', 'reply')),
    );
    const page = await readPage({ limit: 1 });
    expect(page.records).toHaveLength(1);
    expect(page.records[0]?.message?.parts).toEqual([
      { text: 'hello' },
      { text: ' world' },
    ]);
  });

  // 【補足】くっついた行の断片は、バイト予算に対して保守的に（多めに）数えることを検証する。
  it('counts glued-line fragments conservatively against the byte budget', async () => {
    const first = record('u1', null, 'hello');
    const second = record('u1', null, ' world');
    await writeRawTranscript(
      jsonLine(first, second) + jsonLine(record('a1', 'u1', 'reply')),
    );
    const page = await readPage({
      limit: 2,
      maxBytes: jsonBytes(first, second) * 2,
    });
    // Conservative per-fragment counting spends the whole budget on the glued
    // aggregate, so the next record must wait for the following page.
    //
    // 日本語
    // 断片ごとに保守的に数えるため、くっついた集約レコードで予算を使い切り、
    // 次のレコードは次のページに回る。
    expectPage(page, ['u1'], true);
  });

  // 【補足】ChatRecord でない JSON 行はインデックス作成時に読み飛ばすことを検証する。
  it('skips non-ChatRecord JSON lines while indexing', async () => {
    await writeRawTranscript(
      jsonLine({ event: 'metadata' }) + jsonLine(record('u1', null, 'hello')),
    );
    expect(uuids((await readPage()).records)).toEqual(['u1']);
  });

  // 【補足】同サイズの書き換えでキャッシュ済みセグメントが再利用される場合、スナップショット利用不可を発生させる。
  it('raises snapshot-unavailable when a same-size in-place rewrite reuses a cached segment', async () => {
    const initial = jsonLine(record('u1', null, 'hello'));
    const filePath = await writeRawTranscript(initial);
    await pinMtime(filePath);
    const reader = newReader();
    await expect(reader.readPage(sessionId)).resolves.toMatchObject({
      records: [expect.objectContaining({ uuid: 'u1' })],
    });

    // Byte length and (pinned) mtime keep the cached index, but the recorded
    // offset now parses to a different uuid: surface 409, never drop it.
    //
    // 日本語
    // バイト長と（固定した）mtime が同じなのでキャッシュ済みインデックスは維持されるが、記録済みオフセットを
    // パースすると別の uuid になる。この場合は 409（競合）として表に出し、決して黙って捨てない。
    await renameU1InPlace(filePath, initial);
    await rejectsWith(reader.readPage(sessionId), Unavailable);
  });

  // 【補足】1 件の大きなレコードについて、保留中のバイト列を何度もコピーしない（O(n^2) にしない）ことを検証する。
  it('does not repeatedly copy pending bytes for one large record', async () => {
    const largeRecord = record('u1', null, 'x'.repeat(512 * 1024));
    const filePath = await writeRawTranscript(jsonLine(largeRecord));
    const snapshotSize = (await fs.stat(filePath)).size;
    const originalConcat = Buffer.concat;
    let copiedBytes = 0;
    const concatSpy = vi
      .spyOn(Buffer, 'concat')
      .mockImplementation((list, totalLength) => {
        copiedBytes += list.reduce((sum, buffer) => sum + buffer.length, 0);
        return originalConcat(list, totalLength);
      });

    try {
      const page = await readPage();
      expect(uuids(page.records)).toEqual(['u1']);
      expect(copiedBytes).toBeLessThan(snapshotSize * 2);
    } finally {
      concatSpy.mockRestore();
    }
  });

  // 【補足】走査行と選択レコードの読み取り後に協調的に処理を譲る（yield）ことを検証する。
  // イベントループを長時間占有せず、他のリクエストを処理できるようにするため。
  it('yields cooperatively after complete scan lines and selected records', async () => {
    const yielded: number[] = [];
    let readSettled = false;
    let siblingRanBeforeSettlement = false;
    let siblingScheduled = false;
    setSessionTranscriptCooperativeReadBudgetForTest(
      1,
      Number.POSITIVE_INFINITY,
      () => {
        yielded.push(yielded.length + 1);
        if (siblingScheduled) return;
        siblingScheduled = true;
        setImmediate(() => {
          siblingRanBeforeSettlement = !readSettled;
        });
      },
    );
    await writeRecords(chain('first', 'second', 'third'));

    const page = await readPage().finally(() => {
      readSettled = true;
    });

    expect(uuids(page.records)).toEqual(['u1', 'a1', 'u2']);
    expect(yielded.length).toBeGreaterThanOrEqual(6);
    expect(siblingRanBeforeSettlement).toBe(true);
  });

  // 【補足】くっついた 1 つの物理行を、プロジェクションの事前読み取りと配送（dispatch）で再利用すること。
  it('reuses one glued physical line across projection pre-read and dispatch', async () => {
    const first = record('u1', null, 'first');
    const second = record('a1', 'u1', 'second');
    await writeRawTranscript(jsonLine(first, second));
    const selectedReads: Array<{ offset: number; length: number }> = [];
    setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
      selectedReads.push({ offset, length });
    });

    const projection = await coldProjection();

    expect(
      projection?.runtime.apiHistory.map(({ role, parts }) => ({
        role,
        parts,
      })),
    ).toEqual([first.message, second.message]);
    expect(projection?.runtime.apiHistory.map(getApiHistoryPromptId)).toEqual([
      'legacy-record:u1',
      undefined,
    ]);
    expect(selectedReads).toEqual([
      { offset: 0, length: jsonBytes(first, second) },
    ]);
  });

  // 【補足】大きすぎるスナップショットは、インデックス作成前に拒否することを検証する。
  it('rejects oversized snapshots before indexing', async () => {
    const filePath = await writeRecords([record('u1', null, 'hello')]);
    await fs.truncate(filePath, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);
    await expect(readPage()).rejects.toMatchObject({
      name: 'SessionTranscriptTooLargeError',
      sessionId,
      snapshotSize: SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1,
      maxBytes: SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
    });
  });

  // 【補足】大きすぎる進行中のインデックス構築は共有するが、完了結果を保持しないことを検証する。
  it('shares an oversized in-flight index without retaining its completion', async () => {
    const filePath = await writeRecords(chain('hello', 'reply'));
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const builds = countBuilds(filePath);
    const reader = newReader();
    const [first, second] = await Promise.all([
      reader.readPage(sessionId),
      reader.readPage(sessionId),
    ]);
    expect(builds.count).toBe(1);
    expect(first.records).toEqual(second.records);
    expectEmptyCache();
  });

  // 【補足】新しいインデックス単体でバイト予算を超えても、既存のキャッシュ済みインデックスを追い出さない。
  it('does not evict cached indexes when a new index exceeds the byte budget alone', async () => {
    const { filePath, reader, state } = await firstPage('hello', 'reply');
    const warmCache = getSessionTranscriptIndexCacheStatsForTest();
    expect(warmCache.entries).toBe(1);
    setSessionTranscriptIndexCacheMaxBytesForTest(warmCache.byteSize + 1);

    const large = (i: number) => `large transcript ${i}`;
    await writeRecords(
      linear('large-', 0, 19, null, large, otherSessionId),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    // The oversized index is retained in its own budget class; the warm
    // shared entry keeps its place and its bytes.
    //
    // 日本語
    // 大きすぎるインデックスは専用の予算区分（oversized クラス）に保持され、
    // 温まっている共有（shared）区分のエントリはその位置とバイト数を維持する。
    const afterOversizedRead = getSessionTranscriptIndexCacheStatsForTest();
    expect(afterOversizedRead.entries).toBe(2);
    expect(afterOversizedRead.byteSize).toBeGreaterThan(warmCache.byteSize);

    const builds = countBuilds(filePath);
    const second = await readAfter(reader, state, { limit: 1 });
    expect(uuids(second.records)).toEqual(['a1']);
    expect(builds.count).toBe(0);
  });

  // 【補足】共有バイト予算を超えるインデックスも保持し、繰り返しの読み取りで再構築しない（#17889）。
  it('retains an index above the shared byte budget and serves repeats without rebuilding (#17889)', async () => {
    const filePath = await writeRecords(chain('hello', 'reply'));
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const builds = countBuilds(filePath);
    const reader = newReader();
    const first = await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    const cached = getSessionTranscriptIndexCacheStatsForTest();
    expect(cached.entries).toBe(1);
    expect(cached.byteSize).toBeGreaterThan(1);

    const repeat = await reader.readPage(sessionId, { limit: 1 });
    const continuation = await readAfter(reader, first.nextCursorState!, {
      limit: 1,
    });
    expect(builds.count).toBe(1);
    expect(uuids(repeat.records)).toEqual(uuids(first.records));
    expect(uuids(continuation.records)).toEqual(['a1']);
  });

  // 【補足】oversized 予算に収まらない 2 つ目の大きなインデックスは受け入れを拒否する。
  it('refuses a second oversized index that does not fit the oversized budget', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    await writeRecords(chain('hello', 'reply'));
    await reader.readPage(sessionId, { limit: 1 });
    const firstBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;

    const secondPath = await writeRecords(
      linear(
        'large-',
        0,
        19,
        null,
        (i) => `large transcript ${i}`,
        otherSessionId,
      ),
      otherSessionId,
    );
    // Learn the second index's estimate under the default oversized budget,
    // then cap the class so each index fits alone but not together.
    //
    // 日本語
    // 既定の oversized 予算で 2 つ目のインデックスの推定サイズを測り、その後、各インデックスは単独なら
    // 収まるが 2 つ同時には収まらないように区分の上限を設定する。
    await reader.readPage(otherSessionId, { limit: 1 });
    const secondBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - firstBytes;
    expect(secondBytes).toBeGreaterThan(firstBytes);
    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(secondBytes + 1);

    const builds = countBuilds(secondPath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(otherSessionId, { limit: 1 });
    await reader.readPage(otherSessionId, { limit: 1 });
    expect(builds.count).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
      entries: 1,
      byteSize: firstBytes,
    });
  });

  // 【補足】oversized インデックスは自身の予算で刈り込み（prune）、shared 側には触れないことを検証する。
  it('prunes oversized indexes by their own budget without touching shared ones', async () => {
    const reader = newReader();
    await writeRecords(chain('hello', 'reply'));
    await reader.readPage(sessionId, { limit: 1 });
    const firstBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    setSessionTranscriptIndexCacheMaxBytesForTest(firstBytes);

    await writeRecords(
      linear(
        'large-',
        0,
        19,
        null,
        (i) => `large transcript ${i}`,
        otherSessionId,
      ),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const both = getSessionTranscriptIndexCacheStatsForTest();
    expect(both.entries).toBe(2);
    const secondBytes = both.byteSize - firstBytes;
    expect(secondBytes).toBeGreaterThan(firstBytes);

    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
      entries: 1,
      byteSize: firstBytes,
    });
  });

  // 【補足】保持された oversized インデックスは、トランスクリプトへの追記で無効化されることを検証する。
  it('invalidates a retained oversized index when the transcript is appended', async () => {
    const filePath = await writeRecords(chain('hello', 'reply'));
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const builds = countBuilds(filePath);
    const reader = newReader();
    await reader.readPage(sessionId, { limit: 1 });
    await appendRecords(filePath, record('u2', 'a1', 'next prompt'));
    const page = await reader.readPage(sessionId, { limit: 500 });
    expect(builds.count).toBe(2);
    expect(uuids(page.records)).toEqual(['u1', 'a1', 'u2']);
  });

  // 【補足】両区分が温まっていても、受け入れの判定は合計バイトではなくエントリの属する区分で行うこと。
  it('accounts admission against the entry class, not total bytes, with both classes warm', async () => {
    const reader = newReader();
    const thirdSessionId = '730e8400-e29b-41d4-a716-446655440000';
    const large = (i: number) => `large transcript ${i}`;
    await writeRecords(chain('hello', 'reply'));
    await reader.readPage(sessionId, { limit: 1 });
    const sharedBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await writeRecords(
      linear('large-', 0, 19, null, large, otherSessionId),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const secondLargePath = await writeRecords(
      linear('large-', 0, 19, null, large, thirdSessionId),
      thirdSessionId,
    );
    await reader.readPage(thirdSessionId, { limit: 1 });
    const warm = getSessionTranscriptIndexCacheStatsForTest();
    expect(warm.entries).toBe(3);

    // Each class fits its own entries exactly; the total exceeds the
    // oversized budget, so total-byte accounting would refuse the re-read.
    //
    // 日本語
    // 各区分はそれぞれ自身のエントリがちょうど収まる。合計は oversized 予算を超えるので、
    // 合計バイトで判定すると再読み取りが拒否されてしまう。
    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheMaxBytesForTest(sharedBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      warm.byteSize - sharedBytes,
    );
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(otherSessionId, { limit: 1 });
    const builds = countBuilds(secondLargePath);
    await reader.readPage(thirdSessionId, { limit: 1 });
    await reader.readPage(thirdSessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual(warm);
  });

  // 【補足】復元時に構築された oversized インデックスを、後続ページのためにキャッシュへ提供する（#17889）。
  it('offers a restore-built oversized index to the cache for later pages (#17889)', async () => {
    const filePath = await writeRecords(chain('hello', 'reply'));
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    const cached = getSessionTranscriptIndexCacheStatsForTest();
    expect(cached.entries).toBe(1);
    expect(cached.byteSize).toBeGreaterThan(1);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(0);
  });

  // 【補足】同サイズのインプレース書き換え（同じ inode・同じバイト長）の後、凍結カーソルを拒否することを
  // oversized / shared 両方のキャッシュ区分で検証する。サイズだけでは変更を検出できないケースの安全性確認。
  it.each([
    ['oversized', true],
    ['shared', false],
  ] as const)(
    'rejects a frozen cursor after an equal-size in-place rewrite (%s class)',
    async (_label, forceOversized) => {
      const filePath = await writeRecords(chain('hello', 'reply', 'third'));
      if (forceOversized) setSessionTranscriptIndexCacheMaxBytesForTest(1);
      const reader = newReader();
      const first = await reader.readPage(sessionId, { limit: 1 });
      const state = first.nextCursorState!;
      const raw = await fs.readFile(filePath, 'utf8');
      const rewritten = raw
        .replace('"text":"reply"', '"text":"REPLY"')
        .replace('"uuid":"u2"', '"uuid":"x2"');
      expect(Buffer.byteLength(rewritten, 'utf8')).toBe(
        Buffer.byteLength(raw, 'utf8'),
      );
      await fs.writeFile(filePath, rewritten, 'utf8');
      const stats = await fs.stat(filePath);
      await fs.utimes(filePath, stats.atime, new Date(stats.mtimeMs + 1000));
      await expect(
        readAfter(reader, state, { limit: 1 }),
      ).rejects.toMatchObject({
        name: 'SessionTranscriptSnapshotUnavailableError',
      });
    },
  );

  // 【補足】同サイズのインプレース書き換え後、凍結スナップショットのアンカー（ターン一覧用）を拒否することを検証する。
  it.each([
    ['oversized', true],
    ['shared', false],
  ] as const)(
    'rejects a frozen snapshot anchor after an equal-size in-place rewrite (%s class)',
    async (_label, forceOversized) => {
      const filePath = await writeRecords(chain('hello', 'reply', 'third'));
      if (forceOversized) setSessionTranscriptIndexCacheMaxBytesForTest(1);
      const reader = newReader();
      const { snapshot } = await reader.readTurnIndexPage(sessionId);
      await reader.readPage(sessionId, { limit: 1 });
      const raw = await fs.readFile(filePath, 'utf8');
      // Text-only equal-length edit: uuids and the leaf stay intact, so only
      // the mtime guard can fail this closed.
      //
      // 日本語
      // テキストだけを同じ長さで書き換える。uuid と葉は変わらないので、安全側に失敗させられるのは mtime ガードだけ。
      const rewritten = raw.replace('"text":"reply"', '"text":"REPLY"');
      expect(Buffer.byteLength(rewritten, 'utf8')).toBe(
        Buffer.byteLength(raw, 'utf8'),
      );
      await fs.writeFile(filePath, rewritten, 'utf8');
      const stats = await fs.stat(filePath);
      await fs.utimes(filePath, stats.atime, new Date(stats.mtimeMs + 1000));
      await expect(
        reader.readPage(sessionId, { snapshot, atRecordId: 'u1' }),
      ).rejects.toMatchObject({
        name: 'SessionTranscriptSnapshotUnavailableError',
      });
    },
  );

  // 【補足】区分の予算が満杯でも、同じファイルの新しいスナップショットを受け入れるために古いものの場所を空けること。
  it('makes room for a newer snapshot of the same file when the class budget is full', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    // Calibrate the new snapshot's estimate under the default budget, then
    // tighten the class so one snapshot fits but two do not.
    //
    // 日本語
    // 既定の予算で新スナップショットの推定サイズを測り、その後、1 つは収まるが 2 つは収まらないよう区分を絞る。
    await reader.readPage(sessionId, { limit: 1 });
    const newBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    expect(newBytes).toBeGreaterThan(0);
    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(newBytes + 1);
    await readAfter(reader, oldState, { limit: 1 });

    const builds = countBuilds(filePath);
    const newFirst = await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    await reader.readPage(sessionId, { limit: 1 });
    const continuation = await readAfter(reader, newFirst.nextCursorState!, {
      limit: 1,
    });
    expect(builds.count).toBe(1);
    expect(uuids(continuation.records)).toEqual(['large-1']);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      newBytes,
    );
    // The superseded frozen cursor still reads its original prefix; its
    // index may rebuild, but the page contract holds.
    //
    // 日本語
    // 置き換えられた凍結カーソルは元の先頭部分を引き続き読める。インデックスは再構築されうるが、ページの契約は守られる。
    const oldPage = await readAfter(reader, oldState, { limit: 1 });
    expect(uuids(oldPage.records)).toEqual(['large-1']);
  });

  // 【補足】保持された Managed プロジェクション（デコード済み本文）も、インデックスの予算区分に計上することを検証する。
  it('accounts a retained Managed projection against the index budget class', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    await authority.close();

    const reader = newReader();
    // readTurnHooksPage caches the physical index without projecting the
    // Managed log (it reports unsupported), so the calibration below measures
    // the physical hints alone.
    //
    // 日本語
    // readTurnHooksPage は Managed ログを投影せずに物理インデックスだけをキャッシュする（非対応と報告する）ため、
    // 下の較正では物理ヒント分のサイズだけを測れる。
    await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
    const physicalBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(physicalBytes).toBeGreaterThan(0);
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    // Room for the physical index but not for the decoded message bodies.
    // 物理インデックス分の余地はあるが、デコード済みメッセージ本文の余地はない。
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      physicalBytes + 1024,
    );
    projectionReads.count = 0;
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      physicalBytes,
    );
    const tightPage = await reader.readPage(sessionId, { limit: 3 });
    expect(uuids(tightPage.records)).toEqual(['u1', 'a1', 'u2']);
    // The bodies do not fit the class budget, so the projection is not
    // retained and the next page projects the log again.
    //
    // 日本語
    // 本文は区分の予算に収まらないのでプロジェクションは保持されず、次のページで再度ログを投影する。
    expect(projectionReads.count).toBe(2);

    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(256 * 1024 * 1024);
    projectionReads.count = 0;
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);
    expect(
      getSessionTranscriptIndexCacheStatsForTest().byteSize,
    ).toBeGreaterThan(physicalBytes + bigText.length);
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);
  });

  // 【補足】区分が満杯のとき、同サイズ書き換えで取り残された古いエントリ（orphan）を追い出して最新を受け入れる。
  it('evicts an equal-size rewrite orphan to admit the live snapshot when the class is full', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 1);
    const raw = await fs.readFile(filePath, 'utf8');
    const rewritten = raw.replace(
      '"text":"large transcript 5"',
      '"text":"LARGE transcript 5"',
    );
    expect(Buffer.byteLength(rewritten, 'utf8')).toBe(
      Buffer.byteLength(raw, 'utf8'),
    );
    await fs.writeFile(filePath, rewritten, 'utf8');
    const stats = await fs.stat(filePath);
    await fs.utimes(filePath, stats.atime, new Date(stats.mtimeMs + 1000));
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldBytes,
    );
  });

  // 【補足】古い同サイズ版の構築（stale build）が、最新のエントリを追い出さないことを検証する。
  it('does not let a stale equal-size build evict the live newer entry', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    let releaseBuild: (() => void) | undefined;
    const buildBlocked = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let firstBuild = true;
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath === filePath && firstBuild) {
        firstBuild = false;
        await buildBlocked;
      }
    });
    const staleRead = reader.readPage(sessionId, { limit: 1 });
    await vi.waitFor(() => expect(firstBuild).toBe(false));
    const raw = await fs.readFile(filePath, 'utf8');
    const rewritten = raw.replace(
      '"text":"large transcript 5"',
      '"text":"LARGE transcript 5"',
    );
    expect(Buffer.byteLength(rewritten, 'utf8')).toBe(
      Buffer.byteLength(raw, 'utf8'),
    );
    await fs.writeFile(filePath, rewritten, 'utf8');
    const stats = await fs.stat(filePath);
    await fs.utimes(filePath, stats.atime, new Date(stats.mtimeMs + 1000));
    await reader.readPage(sessionId, { limit: 1 });
    const liveBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(liveBytes);
    releaseBuild!();
    // The stale build fails closed instead of serving its torn snapshot,
    // and it must not evict the live newer entry on its way out.
    //
    // 日本語
    // 古い構築は破損した（torn）スナップショットを返さず安全側に失敗し、その際に最新のエントリを追い出してもならない。
    await expect(staleRead).rejects.toMatchObject({
      name: 'SessionTranscriptSnapshotUnavailableError',
    });
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      liveBytes,
    );
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(0);
  });

  // 【補足】再構築を共有する全員（sharer）に対し、構築中に凍結スナップショットが書き換えられたら全員を失敗させる。
  // キャッシュに残っている / エントリが消された / 上限超過 の 3 条件で検証する。
  it.each(['resident', 'entry-cleared', 'over-cap'] as const)(
    'fails every sharer of a rebuild closed when the frozen snapshot is rewritten under it (%s)',
    async (condition) => {
      if (condition === 'over-cap') {
        setSessionTranscriptIndexCacheMaxBytesForTest(1);
        setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
      }
      const filePath = await writeRecords(chain('hello', 'reply', 'third'));
      const reader = newReader();
      const first = await reader.readPage(sessionId, { limit: 1 });
      const state = first.nextCursorState!;
      clearSessionTranscriptIndexCacheEntriesForTest();
      let releaseBuild: (() => void) | undefined;
      const buildBlocked = new Promise<void>((resolve) => {
        releaseBuild = resolve;
      });
      let firstBuild = true;
      setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
        if (builtPath === filePath && firstBuild) {
          firstBuild = false;
          await buildBlocked;
        }
      });
      const initiator = readAfter(reader, state, { limit: 1 });
      await vi.waitFor(() => expect(firstBuild).toBe(false));
      // A second request with the same frozen cursor shares the pending build.
      // 同じ凍結カーソルでの 2 つ目のリクエストは、保留中の構築を共有する。
      const waiter = readAfter(reader, state, { limit: 1 });
      // Mark both promises handled before releasing the build so no
      // rejection window is left unhandled; the assertions follow below.
      //
      // 日本語
      // 構築を解放する前に両方の Promise を「処理済み」にしておき、未処理の reject（unhandled rejection）が
      // 発生する隙間を作らない。検証（assert）はこの後で行う。
      void initiator.catch(() => {});
      void waiter.catch(() => {});
      // Wait until the waiter has actually taken the pending-hit path; on a
      // loaded runner its stat can lag, and clearing before it shares would
      // let it start a second build against the not-yet-rewritten file.
      //
      // 日本語
      // 待機側が実際に「保留中ヒット」の経路に入るまで待つ。負荷の高い CI ランナーでは stat が遅れることがあり、
      // 共有前にクリアしてしまうと、まだ書き換えていないファイルに対して 2 つ目の構築を始めてしまう。
      await vi.waitFor(() =>
        expect(
          mockDebugLogger.debug.mock.calls.some((call) =>
            String(call[0]).includes('index cache pending hit'),
          ),
        ).toBe(true),
      );
      if (condition === 'entry-cleared') {
        // The placeholder loses its cache slot mid-build (via the test clear
        // seam; count-cap eviction of in-flight placeholders is prevented by
        // design). The completion must still verify for every sharer instead
        // of serving the torn build uncached.
        //
        // 日本語
        // 構築中にプレースホルダーがキャッシュの枠を失う（テスト用のクリア口を使う。件数上限による進行中
        // プレースホルダーの追い出しは設計上起きない）。それでも完了時には共有者全員について検証を行い、
        // 破損した構築結果をキャッシュせずに返すようなことをしてはならない。
        clearSessionTranscriptIndexCacheEntriesForTest();
      }
      const raw = await fs.readFile(filePath, 'utf8');
      const rewritten = raw.replace('"text":"reply"', '"text":"REPLY"');
      expect(Buffer.byteLength(rewritten, 'utf8')).toBe(
        Buffer.byteLength(raw, 'utf8'),
      );
      await fs.writeFile(filePath, rewritten, 'utf8');
      const stats = await fs.stat(filePath);
      await fs.utimes(filePath, stats.atime, new Date(stats.mtimeMs + 1000));
      releaseBuild!();
      await expect(initiator).rejects.toMatchObject({
        name: 'SessionTranscriptSnapshotUnavailableError',
      });
      await expect(waiter).rejects.toMatchObject({
        name: 'SessionTranscriptSnapshotUnavailableError',
      });
    },
  );

  // 【補足】件数上限（count cap）の圧力下でも、進行中の構築プレースホルダーを保持し、完了後に受け入れること。
  it('retains an in-flight build placeholder under count pressure and admits its completion', async () => {
    const filePath = await writeRecords(chain('hello', 'reply', 'third'));
    const reader = newReader();
    let releaseBuild: (() => void) | undefined;
    const buildBlocked = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let firstBuild = true;
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath === filePath && firstBuild) {
        firstBuild = false;
        await buildBlocked;
      }
    });
    const pendingRead = reader.readPage(sessionId, { limit: 1 });
    await vi.waitFor(() => expect(firstBuild).toBe(false));
    // Admit more distinct sessions than the count cap while the build is
    // awaited: the placeholder must survive the LRU prune (it holds no
    // bytes and its build is still in flight).
    //
    // 日本語
    // 構築を待っている間に、件数上限より多くのセッションを受け入れる。プレースホルダーは LRU の刈り込みを
    // 生き残る必要がある（バイトを持たず、構築も進行中なので）。
    for (let i = 0; i < 33; i++) {
      const sid = `770e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`;
      await writeRecords(
        linear('f-', 0, 1, null, () => 'filler', sid),
        sid,
      );
      await reader.readPage(sid, { limit: 1 });
    }
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
    releaseBuild!();
    await pendingRead;
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    // The completion admitted the index instead of returning it uncached.
    // 完了時、キャッシュせずに返すのではなく、インデックスを受け入れた。
    expect(builds.count).toBe(0);
  });

  // 【補足】完了したプレースホルダーを自分自身で追い出さず、MRU（最近使った側）の末尾に移すことを検証する。
  // JavaScript の Map は挿入順を保つため、delete してから set しないと古い挿入位置のままになる点がポイント。
  it('moves a completing placeholder to the MRU tail instead of self-evicting it', async () => {
    const filePath = await writeRecords(chain('hello', 'reply', 'third'));
    const secondSessionId = '880e8400-e29b-41d4-a716-446655440000';
    const secondPath = await writeRecords(
      linear('s-', 0, 1, null, () => 'second', secondSessionId),
      secondSessionId,
    );
    const reader = newReader();
    const releases = new Map<string, () => void>();
    const started = new Map<string, boolean>();
    const blockFor = (target: string) => {
      const blocked = new Promise<void>((resolve) => {
        releases.set(target, resolve);
      });
      return blocked;
    };
    const targetBlocked = blockFor(filePath);
    const secondBlocked = blockFor(secondPath);
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (started.has(builtPath)) return;
      if (builtPath === filePath) {
        started.set(builtPath, true);
        await targetBlocked;
      } else if (builtPath === secondPath) {
        started.set(builtPath, true);
        await secondBlocked;
      }
    });
    const pendingRead = reader.readPage(sessionId, { limit: 1 });
    await vi.waitFor(() => expect(started.has(filePath)).toBe(true));
    for (let i = 0; i < 33; i++) {
      const sid = `770e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`;
      await writeRecords(
        linear('f-', 0, 1, null, () => 'filler', sid),
        sid,
      );
      await reader.readPage(sid, { limit: 1 });
    }
    // A second in-flight placeholder pushes the map past the count cap, so
    // the completion's prune must evict a value entry — and the completing
    // key, still at its placeholder insertion position without a delete
    // before set, would be the first value the prune sees.
    //
    // 日本語
    // 2 つ目の進行中プレースホルダーで Map が件数上限を超えるため、完了時の刈り込みは値を持つエントリを追い出す
    // 必要がある。完了したキーが（set の前に delete されず）プレースホルダー時の挿入位置のままだと、
    // 刈り込みが最初に見る値はそのキーになってしまう。
    const pendingSecond = reader.readPage(secondSessionId, { limit: 1 });
    await vi.waitFor(() => expect(started.has(secondPath)).toBe(true));
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(33);
    releases.get(filePath)!();
    await pendingRead;
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    // The completion survived its own prune.
    // 完了したエントリは自身の刈り込みを生き残った。
    expect(builds.count).toBe(0);
    // The next unrelated admission evicts the true LRU value, not the
    // freshly completed entry.
    //
    // 日本語
    // 次の無関係な受け入れでは、完了したばかりのエントリではなく、本当の LRU の値が追い出される。
    const lateSid = '990e8400-e29b-41d4-a716-446655440000';
    await writeRecords(
      linear('late-', 0, 1, null, () => 'late', lateSid),
      lateSid,
    );
    await reader.readPage(lateSid, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(0);
    releases.get(secondPath)!();
    await pendingSecond;
  });

  // 【補足】区分が満杯のとき、同じ mtime でより小さい先頭部分（追記前の版）を追い出して最新を受け入れる。
  it('evicts a same-mtime smaller prefix to admit the live snapshot when the class is full', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    // Pin a whole-millisecond mtime and restore it after the append, so the
    // equal-mtime/smaller-size arm (a same-millisecond append) is the only
    // one that can reclaim the old prefix.
    //
    // 日本語
    // ミリ秒単位の mtime に固定し、追記後に元へ戻す。これにより、古い先頭部分を回収できるのは
    // 「mtime が同じでサイズが小さい」分岐（同一ミリ秒内の追記）だけになる。
    await pinMtime(filePath);
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    await fs.utimes(filePath, frozen.atime, frozen.mtime);
    // Fits the grown snapshot alone, but not it plus the old prefix.
    // 大きくなったスナップショット単体なら収まるが、古い先頭部分と合わせると収まらない。
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 2048);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    // The superseded frozen prefix still reads its original content.
    // 置き換えられた凍結先頭部分は、元の内容を引き続き読める。
    const oldPage = await readAfter(reader, oldState, { limit: 1 });
    expect(uuids(oldPage.records)).toEqual(['large-1']);
  });

  // 【補足】追記で mtime が古い値に戻された場合も、長さで判断して短い先頭部分を追い出すことを検証する。
  it('evicts a shorter prefix by length when an append restored an older mtime', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    // An in-place sync that appends and then restores an older source
    // timestamp: the live snapshot's mtime is older than the prefix's.
    //
    // 日本語
    // 追記した後に古い元タイムスタンプを復元するインプレース同期: 最新スナップショットの mtime が先頭部分より古くなる。
    await fs.utimes(filePath, frozen.atime, new Date(frozen.mtimeMs - 60000));
    // Fits the grown snapshot alone, but not it plus the old prefix.
    // 大きくなったスナップショット単体なら収まるが、古い先頭部分と合わせると収まらない。
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 2048);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    // Length decides supersession, not mtime order: the live snapshot
    // reclaims the shorter prefix and repeats hit.
    //
    // 日本語
    // 置き換えの判断は mtime の順序ではなく長さで行う。最新スナップショットが短い先頭部分を回収し、繰り返しの読み取りはヒットする。
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    // The superseded frozen prefix rebuilds on demand (the second build),
    // and its admission must not evict the live index even though the
    // live mtime is older: the following live read still hits.
    //
    // 日本語
    // 置き換えられた凍結先頭部分は必要に応じて再構築される（2 回目の構築）。その受け入れでは、最新の mtime の方が
    // 古くても最新インデックスを追い出してはならない。続く最新の読み取りはヒットし続ける。
    const oldPage = await readAfter(reader, oldState, { limit: 1 });
    expect(uuids(oldPage.records)).toEqual(['large-1']);
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
  });

  // 【補足】凍結先頭部分の受け入れが、より新しい最新インデックスを回収（追い出し）しないことを検証する。
  it('does not let a frozen-prefix admission reclaim the live newer index', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const large = (i: number) => `large transcript ${i}`;
    const filePath = await writeRecords(linear('large-', 0, 19, null, large));
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const frozenBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    await reader.readPage(sessionId, { limit: 1 });
    const liveBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - frozenBytes;
    await writeRecords(
      linear('other-', 0, 19, null, large, otherSessionId),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const fillerBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize -
      frozenBytes -
      liveBytes;
    // Tighten so the class holds live + filler exactly; the LRU prune drops
    // the frozen prefix, whose rebuild must not reclaim the live index.
    //
    // 日本語
    // 区分を「最新 + 埋め草（filler）」がちょうど収まるよう絞る。LRU の刈り込みで凍結先頭部分が落ち、
    // その再構築で最新インデックスを回収してはならない。
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      liveBytes + fillerBytes,
    );
    const builds = countBuilds(filePath);
    // The frozen prefix rebuilds, but its admission must not reclaim the
    // live newer index (which is newer in time, though larger in size).
    //
    // 日本語
    // 凍結先頭部分は再構築されるが、その受け入れで最新インデックス（時間的には新しく、サイズは大きい）を回収してはならない。
    const oldPage = await readAfter(reader, oldState, { limit: 1 });
    expect(uuids(oldPage.records)).toEqual(['large-1']);
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      liveBytes + fillerBytes,
    );
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
  });

  // 【補足】構築中に追記だけが行われた共有構築は、受け入れることを検証する。
  it('admits a shared build whose snapshot was only appended under it', async () => {
    const filePath = await writeRecords(chain('hello', 'reply', 'third'));
    const reader = newReader();
    const first = await reader.readPage(sessionId, { limit: 1 });
    const state = first.nextCursorState!;
    clearSessionTranscriptIndexCacheEntriesForTest();
    let releaseBuild: (() => void) | undefined;
    const buildBlocked = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let firstBuild = true;
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath === filePath && firstBuild) {
        firstBuild = false;
        await buildBlocked;
      }
    });
    const initiator = readAfter(reader, state, { limit: 1 });
    await vi.waitFor(() => expect(firstBuild).toBe(false));
    const waiter = readAfter(reader, state, { limit: 1 });
    // A pure append under the build: allowAppend keeps the frozen prefix
    // valid, so both sharers resolve and the index is admitted.
    //
    // 日本語
    // 構築中の純粋な追記: allowAppend により凍結先頭部分は有効なままなので、両方の共有者が解決し、インデックスも受け入れられる。
    await appendRecords(filePath, record('u3', 'u2', 'appended'));
    releaseBuild!();
    const [initPage, waitPage] = await Promise.all([initiator, waiter]);
    expect(uuids(initPage.records)).toEqual(['a1']);
    expect(uuids(waitPage.records)).toEqual(['a1']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    const builds = countBuilds(filePath);
    await readAfter(reader, state, { limit: 1 });
    expect(builds.count).toBe(0);
  });

  // 【補足】受け入れ時の stat が一時的に失敗した場合、構築済みページをキャッシュせずに返すことを検証する。
  it('serves a built page uncached when the admission stat fails transiently', async () => {
    const filePath = await writeRecords(chain('hello', 'reply'));
    const reader = newReader();
    setSessionTranscriptIndexBuildCompleteHookForTest((builtPath) => {
      if (builtPath === filePath) statFault.failNextWith = 'EACCES';
    });
    const page = await reader.readPage(sessionId, { limit: 1 });
    expect(uuids(page.records)).toEqual(['u1']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  // 【補足】回収（reclaim）分岐で、未捕捉の失敗を起こしうる 2 回目の stat を発行しないことを検証する。
  it('runs the reclaim branch without a second stat that can fail uncaught', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    await reader.readPage(sessionId, { limit: 1 });
    const targetBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    clearSessionTranscriptIndexCacheEntriesForTest();
    await writeRecords(
      linear(
        'filler-',
        0,
        19,
        null,
        (i) => `filler transcript ${i}`,
        otherSessionId,
      ),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const fillerBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // The class holds the filler but not filler + target, so admission
    // enters the reclaim branch and refuses (no superseded same-file
    // entry). The third stat on this path would be a second admission
    // stat after readPage's and the re-verification's; the synchronous
    // tail never issues it, so the injected fault must not fire.
    //
    // 日本語
    // 区分には filler は収まるが filler + 対象は収まらないので、受け入れは回収分岐に入り、拒否する
    // （置き換え対象となる同一ファイルのエントリがない）。この経路での 3 回目の stat は、readPage と再検証の後の
    // 2 回目の受け入れ用 stat にあたる。同期的な後半処理はそれを発行しないので、注入した故障は発火してはならない。
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      fillerBytes + targetBytes - 1,
    );
    statFault.pathCalls.delete(filePath);
    statFault.failOnCall = { path: filePath, call: 3, code: 'EIO' };
    const page = await reader.readPage(sessionId, { limit: 1 });
    expect(uuids(page.records)).toEqual(['large-0']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    expect(
      mockDebugLogger.debug.mock.calls.some((call) =>
        String(call[0]).includes('index cache skipped byte-budget admission'),
      ),
    ).toBe(true);
  });

  // 【補足】再検証の後に書き換えが起きても、凍結スナップショットの共有者には凍結時点の内容を返すことを検証する。
  it('serves frozen sharers the frozen snapshot when a rewrite lands after the re-verification', async () => {
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    const warm = await reader.readPage(sessionId, { limit: 1 });
    const state = warm.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await writeRecords(
      linear(
        'filler-',
        0,
        19,
        null,
        (i) => `filler transcript ${i}`,
        otherSessionId,
      ),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const fillerBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    clearSessionTranscriptIndexCacheEntriesForTest();
    await reader.readPage(otherSessionId, { limit: 1 });
    // The filler occupies the class so the stale completion enters the
    // reclaim branch; a second admission stat there would suspend after
    // the re-verification already passed.
    //
    // 日本語
    // filler が区分を占めているので、古い完了処理は回収分岐に入る。そこで 2 回目の受け入れ用 stat を発行すると、
    // 再検証を通過した後で処理が中断（await）してしまう。
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      fillerBytes + oldBytes - 1,
    );
    let releaseBuild: (() => void) | undefined;
    const buildBlocked = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let firstBuild = true;
    let newerBuilds = 0;
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath !== filePath) return;
      if (firstBuild) {
        firstBuild = false;
        await buildBlocked;
        return;
      }
      newerBuilds++;
    });
    const initiator = readAfter(reader, state, { limit: 6 });
    await vi.waitFor(() => expect(firstBuild).toBe(false));
    const waiter = readAfter(reader, state, { limit: 6 });
    void initiator.catch(() => {});
    void waiter.catch(() => {});
    await vi.waitFor(() =>
      expect(
        mockDebugLogger.debug.mock.calls.some((call) =>
          String(call[0]).includes('index cache pending hit'),
        ),
      ).toBe(true),
    );
    // The second stat on this path after the reset would be a reclaim
    // stat issued after the re-verification already passed. Before it
    // runs, rewrite the file equal-size at an advanced mtime and read the
    // newer snapshot, exactly the reviewer's interleaving. The
    // synchronous tail never issues that stat, so the rewrite can only
    // land before the re-verification (which fails every sharer closed)
    // or after the admission (the documented live-body residual).
    //
    // 日本語
    // リセット後のこの経路での 2 回目の stat は、再検証を通過した後に発行される回収用 stat にあたる。
    // それが走る前に、ファイルを同サイズ・進んだ mtime で書き換え、新しいスナップショットを読む
    // （レビュアーが指摘した割り込み順序そのもの）。同期的な後半処理はその stat を発行しないので、
    // 書き換えが起こりうるのは再検証の前（共有者全員が安全側に失敗する）か、受け入れの後
    // （文書化された「最新本文」の残余ケース）のどちらかだけになる。
    statFault.pathCalls.delete(filePath);
    statFault.beforeCall = {
      path: filePath,
      call: 2,
      action: async () => {
        const raw = await fs.readFile(filePath, 'utf8');
        const rewritten = raw.replace(
          '"text":"large transcript 5"',
          '"text":"LARGE transcript 5"',
        );
        expect(Buffer.byteLength(rewritten, 'utf8')).toBe(
          Buffer.byteLength(raw, 'utf8'),
        );
        await fs.writeFile(filePath, rewritten, 'utf8');
        await fs.utimes(filePath, new Date(), new Date(Date.now() + 60000));
        await reader.readPage(sessionId, { limit: 1 });
        await reader.readPage(sessionId, { limit: 1 });
      },
    };
    releaseBuild!();
    const [initPage, waitPage] = await Promise.all([initiator, waiter]);
    statFault.beforeCall = null;
    // The frozen pages serve the frozen snapshot, and the newer snapshot
    // was never built under the stale completion.
    //
    // 日本語
    // 凍結ページは凍結スナップショットを返し、新しいスナップショットは古い完了処理の下では構築されていない。
    expect(uuids(initPage.records)).toEqual([
      'large-1',
      'large-2',
      'large-3',
      'large-4',
      'large-5',
      'large-6',
    ]);
    expect(initPage.records[4]!.message?.parts?.[0]).toMatchObject({
      text: 'large transcript 5',
    });
    expect(uuids(waitPage.records)).toEqual(uuids(initPage.records));
    expect(newerBuilds).toBe(0);
    // The refusal keeps the filler; the frozen build returns uncached.
    // 拒否により filler は残り、凍結時点の構築結果はキャッシュせずに返される。
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
      entries: 1,
      byteSize: fillerBytes,
    });
  });

  // 【補足】新しい inode で同サイズに置き換えられた取り残しエントリを追い出し、最新を受け入れることを検証する。
  it('evicts an equal-size replacement orphan at a new inode to admit the live snapshot', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    // Whole-millisecond mtime: utimes rounds sub-ms precision, which would
    // let the mtime arm see the replacement and mask the identity arm.
    //
    // 日本語
    // ミリ秒単位の mtime にする: utimes はミリ秒未満を丸めるため、そうしないと mtime の分岐が置き換えを検出し、
    // 同一性（identity）の分岐の検証を覆い隠してしまう。
    await pinMtime(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    // Same-size replacement at a new inode with the mtime pinned to the
    // frozen value: only the identity arm of the orphan predicate sees it.
    //
    // 日本語
    // 新しい inode で同サイズに置き換え、mtime を凍結時の値に固定する: 取り残し判定のうち同一性の分岐だけが検出できる。
    const raw = await fs.readFile(filePath, 'utf8');
    const replaced = raw.replace(
      '"text":"large transcript 5"',
      '"text":"LARGE transcript 5"',
    );
    expect(Buffer.byteLength(replaced, 'utf8')).toBe(
      Buffer.byteLength(raw, 'utf8'),
    );
    const tempPath = `${filePath}.replacement`;
    await fs.writeFile(tempPath, replaced, 'utf8');
    await fs.utimes(tempPath, frozen.atime, frozen.mtime);
    await fs.rename(tempPath, filePath);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 1);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
      entries: 1,
      byteSize: oldBytes,
    });
  });

  // 【補足】区分が満杯のとき、切り詰め前の（より長い）先頭部分を追い出して最新を受け入れることを検証する。
  it('evicts a truncated longer prefix to admit the live snapshot when the class is full', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    // Pin the mtime and restore it after the truncation: a same-millisecond
    // truncation keeps the mtime on fast filesystems, so the reclaim must
    // come from the current-file-length clause, not temporal order.
    //
    // 日本語
    // mtime を固定し、切り詰め後に元へ戻す: 高速なファイルシステムでは同一ミリ秒内の切り詰めで mtime が変わらないため、
    // 回収は時間順ではなく「現在のファイル長」の条件から行われなければならない。
    await pinMtime(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    const raw = await fs.readFile(filePath, 'utf8');
    const lines = raw.trimEnd().split('\n');
    await fs.writeFile(filePath, lines.slice(0, 10).join('\n') + '\n');
    await fs.utimes(filePath, frozen.atime, frozen.mtime);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 1);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    const after = getSessionTranscriptIndexCacheStatsForTest();
    expect(after.entries).toBe(1);
    expect(after.byteSize).toBeLessThan(oldBytes);
  });

  // 【補足】mtime が進んだ状態での切り詰め前の長い先頭部分も追い出せることを検証する。
  it('evicts a truncated longer prefix at advanced mtime to admit the live snapshot', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    await pinMtime(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    const raw = await fs.readFile(filePath, 'utf8');
    const lines = raw.trimEnd().split('\n');
    await fs.writeFile(filePath, lines.slice(0, 10).join('\n') + '\n');
    await fs.utimes(filePath, frozen.atime, new Date(frozen.mtimeMs + 60000));
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 1);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
  });

  // 【補足】バックアップから復元して mtime が古くなった置き換えも追い出せることを検証する。
  it('evicts a backup replacement that restored an older mtime', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    await pinMtime(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    // Grown replacement at a new inode whose backup mtime is older than
    // the original: neither temporal order nor the size/mtime clauses can
    // see it (the entry is smaller than the current file and older-mtime
    // comparisons point the wrong way); only the identity clause can.
    //
    // 日本語
    // 新しい inode で大きくなった置き換えで、バックアップの mtime が元より古い: 時間順でもサイズ/mtime の条件でも
    // 検出できない（エントリは現在のファイルより小さく、mtime の比較は逆方向を指す）。検出できるのは同一性の条件だけ。
    const raw = await fs.readFile(filePath, 'utf8');
    const grown =
      raw +
      JSON.stringify(record('u21', 'large-19', 'replacement extra')) +
      '\n';
    const tempPath = `${filePath}.replacement`;
    await fs.writeFile(tempPath, grown, 'utf8');
    await fs.utimes(tempPath, frozen.atime, new Date(frozen.mtimeMs - 60000));
    await fs.rename(tempPath, filePath);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 2048);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
  });

  // 【補足】mtime が過去に戻った同サイズ書き換えも追い出せることを検証する。
  it('evicts an equal-size rewrite whose mtime moved backwards', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    await pinMtime(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const frozen = await fs.stat(filePath);
    const raw = await fs.readFile(filePath, 'utf8');
    const replaced = raw.replace(
      '"text":"large transcript 5"',
      '"text":"LARGE transcript 5"',
    );
    await fs.writeFile(filePath, replaced, 'utf8');
    await fs.utimes(filePath, frozen.atime, new Date(frozen.mtimeMs - 60000));
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(oldBytes + 1);
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
  });

  // 【補足】同じファイルの置き換え済み shared 区分の先頭部分を追い出すことを検証する。
  it('evicts a superseded shared-class prefix of the same file', async () => {
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const v1Bytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    await reader.readPage(sessionId, { limit: 1 });
    const v2Bytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - v1Bytes;
    expect(v2Bytes).toBeGreaterThan(v1Bytes);
    clearSessionTranscriptIndexCacheEntriesForTest();
    // Both snapshots stay shared-class; together they exceed the budget.
    // 両スナップショットとも shared 区分のまま。合わせると予算を超える。
    setSessionTranscriptIndexCacheMaxBytesForTest(v2Bytes + 1);
    await readAfter(reader, oldState, { limit: 1 });
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(v2Bytes);
  });

  // 【補足】oversized スナップショットを受け入れる際、同じファイルの shared 区分の先頭部分は追い出さないこと。
  it('does not evict a shared prefix of the same file when admitting an oversized snapshot', async () => {
    const reader = newReader();
    const filePath = await writeRecords(chain('hello', 'reply'));
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const sharedBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await writeRecords(
      linear(
        'large-',
        0,
        19,
        null,
        (i) => `large transcript ${i}`,
        otherSessionId,
      ),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const largeBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - sharedBytes;
    await appendRecords(
      filePath,
      ...linear('grow-', 0, 19, 'a1', (i) => `grown ${i}`),
    );
    // Calibrate under the default budget: the grown small-file index must fit
    // the oversized cap alone (so admission reaches the class-total eviction
    // branch, not the single-entry cap) while the other file's index fills it.
    //
    // 日本語
    // 既定の予算で較正する: 大きくなった小ファイルのインデックスは単体で oversized 上限に収まり
    // （受け入れが単一エントリ上限ではなく区分合計の追い出し分岐に到達するように）、もう一方のファイルのインデックスで満杯にする。
    await reader.readPage(sessionId, { limit: 1 });
    const newBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize -
      sharedBytes -
      largeBytes;
    expect(newBytes).toBeGreaterThan(0);
    expect(newBytes).toBeGreaterThan(largeBytes);
    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheMaxBytesForTest(sharedBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(newBytes + 1);
    await readAfter(reader, oldState, { limit: 1 });
    await reader.readPage(otherSessionId, { limit: 1 });
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      sharedBytes + largeBytes,
    );
    const builds = countBuilds(filePath);
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      sharedBytes + largeBytes,
    );
    const oldPage = await readAfter(reader, oldState, { limit: 1 });
    expect(uuids(oldPage.records)).toEqual(['a1']);
  });

  // 【補足】区分予算が満杯のとき、復元時に構築したインデックスの提供で置き換え済み先頭部分を追い出すことを検証する。
  it('evicts a superseded prefix when a restore-built index is offered under a full class budget', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    await reader.readPage(sessionId, { limit: 1 });
    const newBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(newBytes + 1);
    await readAfter(reader, oldState, { limit: 1 });
    const builds = countBuilds(filePath);
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      newBytes,
    );
  });

  // 【補足】新しいスナップショットが古いものを回収しても収まらない場合は、古い先頭部分をキャッシュに残すこと。
  it.each([
    ['oversized', true],
    ['shared', false],
  ] as const)(
    'keeps a superseded prefix cached when the newer snapshot cannot fit even after reclaiming it (%s class)',
    async (_label, forceOversized) => {
      const reader = newReader();
      const large = (i: number) => `large transcript ${i}`;
      const filePath = await writeRecords(linear('large-', 0, 19, null, large));
      const first = await reader.readPage(sessionId, { limit: 1 });
      const oldState = first.nextCursorState!;
      const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
      await writeRecords(
        linear('other-', 0, 19, null, large, otherSessionId),
        otherSessionId,
      );
      await reader.readPage(otherSessionId, { limit: 1 });
      const otherBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
      await appendRecords(filePath, record('u21', 'large-19', 'appended'));
      // Calibrate the grown estimate under the default budget: it exceeds
      // the old prefix, so the class budget that fits old+other exactly
      // cannot admit the new snapshot even after reclaiming the old one.
      //
      // 日本語
      // 大きくなった推定サイズを既定予算で較正する: 古い先頭部分より大きいので、古い版 + 別ファイルがちょうど収まる
      // 区分予算では、古い版を回収しても新しいスナップショットを受け入れられない。
      await reader.readPage(sessionId, { limit: 1 });
      const newBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize -
        oldBytes -
        otherBytes;
      expect(newBytes).toBeGreaterThan(oldBytes);
      clearSessionTranscriptIndexCacheEntriesForTest();
      if (forceOversized) {
        setSessionTranscriptIndexCacheMaxBytesForTest(1);
        setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
          oldBytes + otherBytes,
        );
      } else {
        setSessionTranscriptIndexCacheMaxBytesForTest(oldBytes + otherBytes);
      }
      await readAfter(reader, oldState, { limit: 1 });
      await reader.readPage(otherSessionId, { limit: 1 });
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        oldBytes + otherBytes,
      );
      const builds = countBuilds(filePath);
      await reader.readPage(sessionId, { limit: 1 });
      expect(builds.count).toBe(1);
      // The refusal must not evict the superseded prefix: its frozen cursor
      // still reads the original prefix without a rebuild.
      //
      // 日本語
      // 拒否しても置き換え済み先頭部分を追い出してはならない: その凍結カーソルは再構築なしで元の先頭部分を読める。
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        oldBytes + otherBytes,
      );
      const oldPage = await readAfter(reader, oldState, { limit: 1 });
      expect(builds.count).toBe(1);
      expect(uuids(oldPage.records)).toEqual(['large-1']);
    },
  );

  // 【補足】shared 予算が満杯のとき、復元時の提供で置き換え済み shared 区分の先頭部分を追い出すことを検証する。
  it('evicts a superseded shared-class prefix when a restore-built index is offered under a full shared budget', async () => {
    const reader = newReader();
    const filePath = await writeRecords(
      linear('large-', 0, 19, null, (i) => `large transcript ${i}`),
    );
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    await reader.readPage(sessionId, { limit: 1 });
    const newBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    expect(newBytes).toBeGreaterThan(oldBytes);
    clearSessionTranscriptIndexCacheEntriesForTest();
    // Both snapshots stay shared-class; together they exceed the budget.
    // 両スナップショットとも shared 区分のまま。合わせると予算を超える。
    setSessionTranscriptIndexCacheMaxBytesForTest(newBytes + 1);
    await readAfter(reader, oldState, { limit: 1 });
    const builds = countBuilds(filePath);
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      newBytes,
    );
  });

  // 【補足】回収しても復元時の提供が収まらない場合は、置き換え済み先頭部分をキャッシュに残すこと。
  it('keeps a superseded prefix cached when a restore offer cannot fit even after reclaiming it', async () => {
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    const reader = newReader();
    const large = (i: number) => `large transcript ${i}`;
    const filePath = await writeRecords(linear('large-', 0, 19, null, large));
    const first = await reader.readPage(sessionId, { limit: 1 });
    const oldState = first.nextCursorState!;
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await writeRecords(
      linear('other-', 0, 19, null, large, otherSessionId),
      otherSessionId,
    );
    await reader.readPage(otherSessionId, { limit: 1 });
    const otherBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    await appendRecords(filePath, record('u21', 'large-19', 'appended'));
    await reader.readPage(sessionId, { limit: 1 });
    const newBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize -
      oldBytes -
      otherBytes;
    expect(newBytes).toBeGreaterThan(oldBytes);
    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      oldBytes + otherBytes,
    );
    await readAfter(reader, oldState, { limit: 1 });
    await reader.readPage(otherSessionId, { limit: 1 });
    const builds = countBuilds(filePath);
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    // The offer builds the new index once but must not evict the old prefix
    // it cannot replace.
    //
    // 日本語
    // 提供では新しいインデックスを 1 回構築するが、置き換えられない古い先頭部分は追い出してはならない。
    expect(builds.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldBytes + otherBytes,
    );
    await readAfter(reader, oldState, { limit: 1 });
    expect(builds.count).toBe(1);
  });

  // 【補足】件数上限が満杯でも、置き換え済みエントリの枠を回収して新しいスナップショットを提供できることを検証する。
  it.each(['shared', 'oversized'] as const)(
    'offers a newer snapshot into a full count cap by reclaiming the superseded entry (%s class)',
    async (klass) => {
      if (klass === 'oversized') {
        setSessionTranscriptIndexCacheMaxBytesForTest(1);
      }
      const reader = newReader();
      const filePath = await writeRecords(chain('hello', 'reply'));
      await reader.readPage(sessionId, { limit: 1 });
      // Fill the global 32-entry count cap (the byte budget stays roomy).
      // グローバルな 32 件の件数上限を埋める（バイト予算には余裕を残す）。
      for (let i = 0; i < 31; i++) {
        const sid = `770e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`;
        await writeRecords(
          linear('f-', 0, 1, null, () => 'filler', sid),
          sid,
        );
        await reader.readPage(sid, { limit: 1 });
      }
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
      await appendRecords(filePath, record('u2', 'a1', 'appended'));
      const builds = countBuilds(filePath);
      await expect(
        reader.readRestoreProjection(sessionId, NONE),
      ).resolves.toBeDefined();
      // The offer reclaimed the superseded slot instead of overflowing the
      // cap (the offer door does not run the count prune itself).
      //
      // 日本語
      // 提供は上限を超えるのではなく、置き換え済みの枠を回収した（提供の入口自体は件数の刈り込みを行わない）。
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
      // The next page hits the offered index.
      // 次のページは提供されたインデックスにヒットする。
      await reader.readPage(sessionId, { limit: 1 });
      expect(builds.count).toBe(1);
    },
  );

  // 【補足】件数上限が満杯のとき、もう一方の区分にある置き換え済みエントリを回収して提供できることを検証する。
  it('offers into a full count cap by reclaiming a superseded entry in the other class', async () => {
    const reader = newReader();
    const large = (i: number) => `large transcript ${i}`;
    const filePath = await writeRecords(linear('large-', 0, 1999, null, large));
    const oldRaw = await fs.readFile(filePath, 'utf8');
    await reader.readPage(sessionId, { limit: 1 });
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // Truncate to half the records: the new estimate is shared-class once
    // the shared budget is tightened below the old oversized estimate.
    //
    // 日本語
    // レコードを半分に切り詰める: shared 予算を古い oversized の推定値より下に絞ると、新しい推定値は shared 区分になる。
    const lines = oldRaw.trimEnd().split('\n');
    const newRaw = lines.slice(0, 1000).join('\n') + '\n';
    await fs.writeFile(filePath, newRaw);
    await reader.readPage(sessionId, { limit: 1 });
    const newBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    // 31 one-record fillers, all shared-class. Calibrate the filler
    // estimate from a single read: reading all 31 here would push the map
    // past the count cap and LRU-evict the old/new entries being measured.
    //
    // 日本語
    // 1 レコードの filler を 31 個、すべて shared 区分。filler の推定サイズは 1 回の読み取りで較正する:
    // ここで 31 個すべてを読むと Map が件数上限を超え、測定中の古い/新しいエントリが LRU で追い出されてしまう。
    const fillerSids: string[] = [];
    for (let i = 0; i < 31; i++) {
      fillerSids.push(`770e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`);
    }
    const beforeFiller = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await writeRecords(
      linear('f-', 0, 0, null, () => 'filler', fillerSids[0]),
      fillerSids[0],
    );
    await reader.readPage(fillerSids[0], { limit: 1 });
    const fillerBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - beforeFiller;
    const fillersTotal = fillerBytes * 31;
    clearSessionTranscriptIndexCacheEntriesForTest();
    // Shared budget fits the new index plus the fillers exactly, and stays
    // below the old estimate so the old prefix is oversized-class.
    //
    // 日本語
    // shared 予算は新インデックス + filler がちょうど収まり、かつ古い推定値より小さいので古い先頭部分は oversized 区分になる。
    setSessionTranscriptIndexCacheMaxBytesForTest(newBytes + fillersTotal);
    expect(oldBytes).toBeGreaterThan(newBytes + fillersTotal);
    // Re-cache the old (oversized) prefix, then fill the count cap.
    // 古い（oversized の）先頭部分を再キャッシュし、その後件数上限を埋める。
    await fs.writeFile(filePath, oldRaw);
    await reader.readPage(sessionId, { limit: 1 });
    for (const sid of fillerSids) {
      await writeRecords(
        linear('f-', 0, 0, null, () => 'filler', sid),
        sid,
      );
      await reader.readPage(sid, { limit: 1 });
    }
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
    // Truncate again and offer the new shared-class snapshot: the count
    // slot must come from the superseded oversized entry (other class).
    //
    // 日本語
    // 再び切り詰めて新しい shared 区分のスナップショットを提供する: 件数の枠は、置き換え済みの oversized エントリ
    // （もう一方の区分）から確保されなければならない。
    await fs.writeFile(filePath, newRaw);
    const builds = countBuilds(filePath);
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
    await reader.readPage(sessionId, { limit: 1 });
    expect(builds.count).toBe(1);
  });

  // 【補足】復元時に提供された Managed プロジェクションも、インデックスの予算区分に計上することを検証する。
  it('accounts a restore-offered Managed projection against the index budget class', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    await authority.close();

    const reader = newReader();
    await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
    const physicalBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(physicalBytes).toBeGreaterThan(0);
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
      physicalBytes + 1024,
    );
    // Clear so the restore offer does not early-return on an existing key.
    // 既存キーがあると復元時の提供が早期 return してしまうので、クリアしておく。
    clearSessionTranscriptIndexCacheEntriesForTest();
    projectionReads.count = 0;
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    expect(projectionReads.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      physicalBytes,
    );
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(2);

    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(256 * 1024 * 1024);
    projectionReads.count = 0;
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    expect(projectionReads.count).toBe(1);
    expect(
      getSessionTranscriptIndexCacheStatsForTest().byteSize,
    ).toBeGreaterThan(physicalBytes + bigText.length);
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);
  });

  // 【補足】Managed の replay.kind=all で、投影した本文の合計が再生予算を超えたら拒否することを検証する。
  it('rejects Managed replay.kind=all when projected bodies exceed the replay budget', async () => {
    const { authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'prompt' },
      { uuid: 'a1', parent: 'u1', text: 'x'.repeat(4096) },
    ]);
    await authority.close();

    setSessionTranscriptMaxAllReplayBytesForTest(1);
    try {
      await expect(
        newReader().readRestoreProjection(sessionId, all(false)),
      ).rejects.toMatchObject({ dimension: 'replay' });
      await expect(
        newReader().readLiveRestoreProjection(sessionId, all(false)),
      ).rejects.toMatchObject({ dimension: 'replay' });
    } finally {
      setSessionTranscriptMaxAllReplayBytesForTest(undefined);
    }
  });

  // 【補足】Managed の全再生（all-replay）で、バイト予算を超える本文を読む前に停止することを検証する。
  it('stops Managed all-replay before reading a body past the byte budget', async () => {
    const first = record('u1', null, 'a'.repeat(2048));
    const second = record('a1', 'u1', 'b'.repeat(2048));
    const third = record('u2', 'a1', 'c'.repeat(2048));
    const { file, authority, store, sessionKey } = await openManagedFixture([
      { uuid: first.uuid, parent: null, text: 'a'.repeat(2048) },
      { uuid: second.uuid, parent: first.uuid, text: 'b'.repeat(2048) },
      { uuid: third.uuid, parent: second.uuid, text: 'c'.repeat(2048) },
    ]);
    await authority.close();
    const scan = await readManagedSessionLog({
      transcriptPath: file,
      runtimeBaseDir: runtimeDir,
      sessionKey,
    });
    const bodies = scan.events
      .map((event) => managedSessionReaderFacingBody(event))
      .filter((body) => body !== undefined);
    expect(bodies).toHaveLength(3);
    const thirdRef = assertManagedSessionDurableRef(
      bodies[2]!.ref,
      'third body ref',
    );
    await fs.unlink(
      path.join(store.sessionRoot, thirdRef.kind, thirdRef.resourceId),
    );
    const firstBytes = Buffer.byteLength(JSON.stringify(first), 'utf8');
    setSessionTranscriptMaxAllReplayBytesForTest(firstBytes + 1);
    try {
      // If maxBodyBytes is not wired for replay.kind=all, projection reaches
      // the now-missing third body and surfaces snapshot-unavailable instead.
      //
      // 日本語
      // replay.kind=all に maxBodyBytes が渡されていないと、投影は削除済みの 3 つ目の本文に到達し、
      // 代わりにスナップショット利用不可を返してしまう。
      await expect(
        newReader().readRestoreProjection(sessionId, all(false)),
      ).rejects.toMatchObject({ dimension: 'replay' });
    } finally {
      setSessionTranscriptMaxAllReplayBytesForTest(undefined);
    }
  });

  // 【補足】エントリを shared から oversized 区分へ移すプロジェクションも保持されることを検証する。
  it('retains a projection that moves its entry from the shared into the oversized class', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    await authority.close();

    const reader = newReader();
    await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
    const physicalBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(physicalBytes).toBeGreaterThan(0);
    // The physical index fits the shared budget; the decoded bodies push
    // the combined entry past it while the oversized class has room. The
    // class must follow the post-add total, or every page re-projects.
    //
    // 日本語
    // 物理インデックスは shared 予算に収まるが、デコードした本文を足すと合算エントリが shared を超え、
    // oversized 区分には余裕がある。区分は追加後の合計に従わなければならず、そうしないと毎ページ再投影になる。
    setSessionTranscriptIndexCacheMaxBytesForTest(physicalBytes + 1024);
    clearSessionTranscriptIndexCacheEntriesForTest();
    projectionReads.count = 0;
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);
    const accounted = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(accounted).toBeGreaterThan(physicalBytes + bigText.length);
    expect(accounted).toBeGreaterThan(physicalBytes + 1024);
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);

    // The restore-offer door accounts the same crossing.
    // 復元時の提供の入口でも、同じ区分の移動を計上する。
    clearSessionTranscriptIndexCacheEntriesForTest();
    projectionReads.count = 0;
    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    expect(projectionReads.count).toBe(1);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      accounted,
    );
    await reader.readPage(sessionId, { limit: 3 });
    expect(projectionReads.count).toBe(1);
  });

  // 【補足】並行するページ読み取りでデコードされたプロジェクションも、区分予算に計上することを検証する。
  it('accounts projections decoded by concurrent pages against the class budget', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { file, authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      expect(physicalBytes).toBeGreaterThan(0);
      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
        physicalBytes + 1024,
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      // Pause the admission stat so a second page shares the pending build
      // and can attach its projection before the index is admitted.
      //
      // 日本語
      // 受け入れ時の stat を一時停止し、2 つ目のページが保留中の構築を共有して、インデックスの受け入れ前に
      // プロジェクションを付け加えられるようにする。
      let releaseVerify: (() => void) | undefined;
      const verifyBlocked = new Promise<void>((resolve) => {
        releaseVerify = resolve;
      });
      let armed = true;
      setSessionTranscriptIndexBuildCompleteHookForTest((builtPath) => {
        if (builtPath === file && armed) {
          armed = false;
          statFault.pauseNext = verifyBlocked;
        }
      });
      projectionReads.count = 0;
      const first = reader.readPage(sessionId, { limit: 3 });
      await vi.waitFor(() => expect(armed).toBe(false));
      const second = reader.readPage(sessionId, { limit: 3 });
      releaseVerify!();
      await Promise.all([first, second]);
      // The bodies do not fit the class budget: the entry stays at the
      // physical estimate and the next page must re-decode them.
      //
      // 日本語
      // 本文は区分予算に収まらない: エントリは物理推定サイズのままで、次のページは本文を再デコードする必要がある。
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes,
      );
      expect(projectionReads.count).toBe(2);
      await reader.readPage(sessionId, { limit: 3 });
      expect(projectionReads.count).toBe(3);
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes,
      );
    } finally {
      await authority.close();
    }
  });

  // 【補足】新しいスナップショットが oversized 区分へ移るとき、置き換え済みプロジェクションを回収することを検証する。
  it('reclaims a superseded projection when a newer snapshot crosses into the oversized class', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { authority, commit } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      expect(physicalBytes).toBeLessThan(32 * 1024);
      setSessionTranscriptIndexCacheMaxBytesForTest(32 * 1024);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(700 * 1024);
      clearSessionTranscriptIndexCacheEntriesForTest();
      projectionReads.count = 0;
      await reader.readPage(sessionId, { limit: 3 });
      const oldTotal = getSessionTranscriptIndexCacheStatsForTest().byteSize;
      expect(oldTotal).toBeGreaterThan(32 * 1024);
      expect(oldTotal).toBeLessThan(700 * 1024);
      await reader.readPage(sessionId, { limit: 3 });
      expect(projectionReads.count).toBe(1);
      // Append a short message: the new physical index fits the shared
      // class, but its projection crosses into the oversized class the old
      // snapshot holds; the crossing must reclaim the superseded entry.
      //
      // 日本語
      // 短いメッセージを追記する: 新しい物理インデックスは shared 区分に収まるが、そのプロジェクションは古い
      // スナップショットがいる oversized 区分へ移る。この移動では置き換え済みエントリを回収しなければならない。
      await commit('a2', 'u2', 'short appended reply');
      await reader.readPage(sessionId, { limit: 4 });
      const newTotal = getSessionTranscriptIndexCacheStatsForTest().byteSize;
      expect(newTotal).toBeGreaterThan(oldTotal);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
      const readsAfterNew = projectionReads.count;
      await reader.readPage(sessionId, { limit: 4 });
      expect(projectionReads.count).toBe(readsAfterNew);
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        newTotal,
      );
    } finally {
      await authority.close();
    }
  });

  // 【補足】凍結時点のプロジェクション保持が、より新しい最新インデックスを追い出さないことを検証する。
  it('does not let a frozen projection retention evict the live newer index', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { file, authority, commit } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      // Cache the old physical index without its projection: the bodies
      // do not fit the tightened class, so retention is refused.
      //
      // 日本語
      // 古い物理インデックスをプロジェクションなしでキャッシュする: 本文は絞った区分に収まらないので保持は拒否される。
      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
        physicalBytes + 1024,
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      const first = await reader.readPage(sessionId, { limit: 1 });
      const oldState = first.nextCursorState!;
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes,
      );
      setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(256 * 1024 * 1024);
      // Append and cache the live snapshot with its projection retained.
      // 追記し、プロジェクションを保持したまま最新スナップショットをキャッシュする。
      await commit('a2', 'u2', 'short appended reply');
      await reader.readPage(sessionId, { limit: 1 });
      const liveTotal =
        getSessionTranscriptIndexCacheStatsForTest().byteSize - physicalBytes;
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      // Room for the old physical index plus the live entry exactly; the
      // frozen projection on top does not fit.
      //
      // 日本語
      // 古い物理インデックス + 最新エントリがちょうど収まる余地。その上に凍結プロジェクションは収まらない。
      setSessionTranscriptIndexCacheMaxBytesForTest(physicalBytes + liveTotal);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
      const builds = countBuilds(file);
      projectionReads.count = 0;
      await readAfter(reader, oldState, { limit: 1 });
      // Retention is refused without evicting the live newer index.
      // 最新の新しいインデックスを追い出すことなく、保持が拒否される。
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes + liveTotal,
      );
      await reader.readPage(sessionId, { limit: 1 });
      expect(builds.count).toBe(0);
      // The projection was not retained: the next frozen read re-decodes.
      // プロジェクションは保持されなかった: 次の凍結読み取りで再デコードする。
      expect(projectionReads.count).toBe(1);
      await readAfter(reader, oldState, { limit: 1 });
      expect(projectionReads.count).toBe(2);
    } finally {
      await authority.close();
    }
  });

  // 【補足】mtime が戻る追記の後でも、凍結プロジェクションの保持が最新インデックスを追い出さないことを検証する。
  it('does not let frozen projection retention evict the live index after an mtime-regressing append', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { file, authority, commit } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    let closed = false;
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
        physicalBytes + 1024,
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      const first = await reader.readPage(sessionId, { limit: 1 });
      const oldState = first.nextCursorState!;
      setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(256 * 1024 * 1024);
      // Append, then restore an older source timestamp (in-place sync):
      // the live snapshot's mtime is older than the frozen prefix's.
      //
      // 日本語
      // 追記した後、古い元タイムスタンプを復元する（インプレース同期）: 最新スナップショットの mtime が凍結先頭部分より古くなる。
      const frozen = await fs.stat(file);
      await commit('a2', 'u2', 'short appended reply');
      // Close the writer before restoring the timestamp: the lease seals
      // against the transcript state its own commits produced.
      //
      // 日本語
      // タイムスタンプを戻す前に writer を閉じる: リース（lease）は自身のコミットで生じたトランスクリプト状態に対して封印する。
      await authority.close();
      closed = true;
      await fs.utimes(file, frozen.atime, new Date(frozen.mtimeMs - 60000));
      await reader.readPage(sessionId, { limit: 1 });
      const liveTotal =
        getSessionTranscriptIndexCacheStatsForTest().byteSize - physicalBytes;
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      setSessionTranscriptIndexCacheMaxBytesForTest(physicalBytes + liveTotal);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
      const builds = countBuilds(file);
      projectionReads.count = 0;
      await readAfter(reader, oldState, { limit: 1 });
      // Length, not mtime order: the longer live index is protected even
      // though its mtime is older than the frozen snapshot's.
      //
      // 日本語
      // mtime の順序ではなく長さで判断: 長い最新インデックスは、mtime が凍結スナップショットより古くても保護される。
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes + liveTotal,
      );
      await reader.readPage(sessionId, { limit: 1 });
      expect(builds.count).toBe(0);
      expect(projectionReads.count).toBe(1);
    } finally {
      if (!closed) await authority.close();
    }
  });

  // 【補足】新しい inode に置き換えられた最新インデックスを、凍結プロジェクションの保持が追い出さないことを検証する。
  it('does not let a frozen projection retention evict a replaced live index at a new inode', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { file, authority, commit } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: 'short reply' },
      { uuid: 'u2', parent: 'a1', text: bigText },
    ]);
    let closed = false;
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
        physicalBytes + 1024,
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      const first = await reader.readPage(sessionId, { limit: 1 });
      const oldState = first.nextCursorState!;
      setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(256 * 1024 * 1024);
      // Pause the frozen projection decode; while it is suspended, grow
      // the transcript and replace it at a new inode, then cache the live
      // snapshot. The decode's accounting must not treat the frozen
      // identity as the current file state.
      //
      // 日本語
      // 凍結プロジェクションのデコードを一時停止し、その間にトランスクリプトを伸ばして新しい inode に置き換え、
      // 最新スナップショットをキャッシュする。デコード側の計上は、凍結時の同一性を現在のファイル状態とみなしてはならない。
      let releaseDecode: (() => void) | undefined;
      const decodeBlocked = new Promise<void>((resolve) => {
        releaseDecode = resolve;
      });
      projectionReads.pause = decodeBlocked;
      projectionReads.count = 0;
      const frozenRead = readAfter(reader, oldState, { limit: 1 });
      await vi.waitFor(() => expect(projectionReads.count).toBe(1));
      await commit('a2', 'u2', 'short appended reply');
      // Close the writer before the replacement: the lease seals against
      // the transcript state its own commits produced.
      //
      // 日本語
      // 置き換えの前に writer を閉じる: リースは自身のコミットで生じたトランスクリプト状態に対して封印する。
      await authority.close();
      closed = true;
      const raw = await fs.readFile(file, 'utf8');
      const temp = `${file}.replacement`;
      await fs.writeFile(temp, raw, 'utf8');
      await fs.rename(temp, file);
      await reader.readPage(sessionId, { limit: 1 });
      const liveTotal =
        getSessionTranscriptIndexCacheStatsForTest().byteSize - physicalBytes;
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      setSessionTranscriptIndexCacheMaxBytesForTest(physicalBytes + liveTotal);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
      const builds = countBuilds(file);
      releaseDecode!();
      await frozenRead;
      // The live index at the new inode survives the refused retention.
      // 新しい inode の最新インデックスは、拒否された保持処理の後も生き残る。
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes + liveTotal,
      );
      await reader.readPage(sessionId, { limit: 1 });
      expect(builds.count).toBe(0);
    } finally {
      if (!closed) await authority.close();
    }
  });

  // 【補足】より短い置き換え版の最新インデックスも、凍結プロジェクションの保持で追い出されないことを検証する。
  it('does not let frozen projection retention evict a shorter replacement live index', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    // The big body sits in the SECOND record: dropping the last record's
    // wrapper pair keeps it in the replacement, and the dropped record's
    // projection bytes are dwarfed by the replacement's physical index,
    // so the frozen growth stays in the shared class and the reclaim
    // branch examines the live entry.
    //
    // 日本語
    // 大きな本文は 2 番目のレコードにある: 最後のレコードのラッパー対を削っても置き換え版に残り、
    // 削られたレコードのプロジェクション分のバイトは置き換え版の物理インデックスに比べてごく小さい。
    // そのため凍結側の増分は shared 区分に留まり、回収分岐は最新エントリを調べることになる。
    const { file, authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: bigText },
      ...Array.from({ length: 18 }, (_, i) => ({
        uuid: `u${i + 2}`,
        parent: i ? `u${i + 1}` : 'a1',
        text: `filler ${i}`,
      })),
    ]);
    let closed = false;
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
        physicalBytes + 1024,
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      const first = await reader.readPage(sessionId, { limit: 1 });
      const oldState = first.nextCursorState!;
      setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(256 * 1024 * 1024);
      await authority.close();
      closed = true;
      // Pause the frozen projection decode; while it is suspended, replace
      // the transcript at a new inode with a SHORTER prefix and cache the
      // live snapshot. The foreign-identity entry is shorter than the
      // frozen snapshot, but it may be the live index: retention must
      // protect it, not reclaim it by length.
      //
      // 日本語
      // 凍結プロジェクションのデコードを一時停止し、その間にトランスクリプトを新しい inode の「より短い」先頭部分に
      // 置き換えて最新スナップショットをキャッシュする。同一性が異なるエントリは凍結スナップショットより短いが、
      // 最新インデックスかもしれない: 保持処理はそれを長さで回収せず、保護しなければならない。
      let releaseDecode: (() => void) | undefined;
      const decodeBlocked = new Promise<void>((resolve) => {
        releaseDecode = resolve;
      });
      projectionReads.pause = decodeBlocked;
      projectionReads.count = 0;
      const frozenRead = readAfter(reader, oldState, { limit: 1 });
      await vi.waitFor(() => expect(projectionReads.count).toBe(1));
      const raw = await fs.readFile(file, 'utf8');
      const lines = raw.trimEnd().split('\n');
      // Drop the last record's event+commit wrapper pair: a shorter,
      // still-valid managed log at a new inode.
      //
      // 日本語
      // 最後のレコードの event + commit のラッパー対を削る: 新しい inode の、より短いがまだ有効な Managed ログになる。
      const short = lines.slice(0, lines.length - 2).join('\n') + '\n';
      const temp = `${file}.replacement`;
      await fs.writeFile(temp, short, 'utf8');
      await fs.rename(temp, file);
      await reader.readPage(sessionId, { limit: 1 });
      const liveTotal =
        getSessionTranscriptIndexCacheStatsForTest().byteSize - physicalBytes;
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      setSessionTranscriptIndexCacheMaxBytesForTest(physicalBytes + liveTotal);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
      const builds = countBuilds(file);
      releaseDecode!();
      // The frozen page still serves from the cached old index; the
      // retention accounting ran against the replacement's live entry.
      //
      // 日本語
      // 凍結ページはキャッシュ済みの古いインデックスから引き続き返される。保持の計上は置き換え版の最新エントリに対して行われた。
      await frozenRead;
      // The shorter live index at the new inode survives the refusal.
      // 新しい inode の短い最新インデックスは、拒否の後も生き残る。
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes + liveTotal,
      );
      await reader.readPage(sessionId, { limit: 1 });
      expect(builds.count).toBe(0);
    } finally {
      if (!closed) await authority.close();
    }
  });

  // 【補足】インプレースの切り詰め後、凍結プロジェクションの保持が現在のインデックスを追い出さないことを検証する
  // （stat の一時的失敗を注入する場合/しない場合）。
  it.each([false, true])(
    'does not let frozen projection retention evict the current index after an in-place truncation (statFault=%s)',
    async (statFaultArm) => {
      const bigText = 'x'.repeat(256 * 1024);
      const { file, authority } = await openManagedFixture([
        { uuid: 'u1', parent: null, text: 'short prompt' },
        { uuid: 'a1', parent: 'u1', text: bigText },
        ...Array.from({ length: 18 }, (_, i) => ({
          uuid: `u${i + 2}`,
          parent: i ? `u${i + 1}` : 'a1',
          text: `filler ${i}`,
        })),
      ]);
      let closed = false;
      try {
        const reader = newReader();
        await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
        const physicalBytes =
          getSessionTranscriptIndexCacheStatsForTest().byteSize;
        setSessionTranscriptIndexCacheMaxBytesForTest(1);
        setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
          physicalBytes + 1024,
        );
        clearSessionTranscriptIndexCacheEntriesForTest();
        const first = await reader.readPage(sessionId, { limit: 1 });
        const oldState = first.nextCursorState!;
        setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
        setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
          256 * 1024 * 1024,
        );
        await authority.close();
        closed = true;
        let releaseDecode: (() => void) | undefined;
        const decodeBlocked = new Promise<void>((resolve) => {
          releaseDecode = resolve;
        });
        projectionReads.pause = decodeBlocked;
        projectionReads.count = 0;
        const frozenRead = readAfter(reader, oldState, { limit: 1 });
        await vi.waitFor(() => expect(projectionReads.count).toBe(1));
        // Truncate the last record's wrapper pair IN PLACE (same inode):
        // the current full index is shorter than the frozen snapshot at
        // the same identity — the live index, not a historical prefix.
        //
        // 日本語
        // 最後のレコードのラッパー対をインプレース（同じ inode）で切り詰める: 現在の完全なインデックスは同じ同一性の
        // 凍結スナップショットより短い。これは過去の先頭部分ではなく最新インデックスである。
        const raw = await fs.readFile(file, 'utf8');
        const lines = raw.trimEnd().split('\n');
        const kept = lines.slice(0, lines.length - 2).join('\n') + '\n';
        await fs.truncate(file, Buffer.byteLength(kept));
        await reader.readPage(sessionId, { limit: 1 });
        const liveTotal =
          getSessionTranscriptIndexCacheStatsForTest().byteSize - physicalBytes;
        expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
        setSessionTranscriptIndexCacheMaxBytesForTest(
          physicalBytes + liveTotal,
        );
        setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
        const builds = countBuilds(file);
        if (statFaultArm) {
          // The next stat is the frozen reclaim context's: a transient
          // failure must refuse retention, not reclaim blind.
          //
          // 日本語
          // 次の stat は凍結側の回収コンテキストのもの: 一時的な失敗では保持を拒否すべきで、確認なしに回収してはならない。
          statFault.failNextWith = 'EIO';
        }
        releaseDecode!();
        await frozenRead;
        // The current index survives the refused retention.
        // 現在のインデックスは、拒否された保持処理の後も生き残る。
        expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
        expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
          physicalBytes + liveTotal,
        );
        await reader.readPage(sessionId, { limit: 1 });
        expect(builds.count).toBe(0);
        // The frozen cursor now lies beyond the truncated file: the door
        // guard rejects it (the first frozen read passed its guard before
        // the truncation, which is why its retention accounting ran).
        //
        // 日本語
        // 凍結カーソルは切り詰め後のファイル末尾を越えているので、入口のガードがそれを拒否する
        // （最初の凍結読み取りは切り詰め前にガードを通過したので、その保持の計上が実行された）。
        await expect(
          readAfter(reader, oldState, { limit: 1 }),
        ).rejects.toMatchObject({
          name: 'SessionTranscriptSnapshotUnavailableError',
        });
      } finally {
        if (!closed) await authority.close();
      }
    },
  );

  // 【補足】本文の保持が拒否されても、復元時に customTitle と titleSource（タイトルとその出所）を保つこと（R12-1）。
  it('preserves customTitle and titleSource on restore when projection body retention is refused (R12-1)', async () => {
    const bigText = 'x'.repeat(256 * 1024);
    const { authority } = await openManagedFixture([
      { uuid: 'u1', parent: null, text: 'short prompt' },
      { uuid: 'a1', parent: 'u1', text: bigText },
    ]);
    try {
      const reader = newReader();
      await reader.readTurnHooksPage(sessionId, 'legacy-record:u1');
      const physicalBytes =
        getSessionTranscriptIndexCacheStatsForTest().byteSize;
      clearSessionTranscriptIndexCacheEntriesForTest();
      // Room for the physical index only: the decoded bodies do not fit
      // either class, so accountManagedProjection refuses body retention and
      // deletes the bodies from managedProjections.
      //
      // 日本語
      // 物理インデックス分の余地のみ: デコードした本文はどちらの区分にも収まらないので、accountManagedProjection は
      // 本文の保持を拒否し、managedProjections から本文を削除する。
      setSessionTranscriptIndexCacheMaxBytesForTest(physicalBytes + 1024);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
      projectionReads.titleInfo = {
        title: 'User-Named Session',
        source: 'manual',
      };
      projectionReads.count = 0;

      type Restored = NonNullable<
        Awaited<ReturnType<SessionTranscriptReader['readRestoreProjection']>>
      >;
      const spy = vi.spyOn(
        reader as unknown as {
          readManagedRestoreProjection: (
            ...args: unknown[]
          ) => Promise<Restored>;
        },
        'readManagedRestoreProjection',
      );
      const first = await reader.readRestoreProjection(sessionId, NONE);
      expect(first?.runtime.recording).toMatchObject({
        customTitle: 'User-Named Session',
        titleSource: 'manual',
      });
      // offerFreshIndexToCache admitted the physical index and refused the
      // oversized bodies.
      //
      // 日本語
      // offerFreshIndexToCache は物理インデックスを受け入れ、大きすぎる本文は拒否した。
      expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
        physicalBytes,
      );
      expect(projectionReads.count).toBe(1);
      const cachedIndex = spy.mock.calls[0]?.[1];
      expect(cachedIndex).toBeDefined();

      // Re-run against the cache-resident index instance (the exact R12-1
      // trace: readManagedRecords -> accountManagedProjection deletes from
      // managedProjections before readManagedRestoreProjection reads titleInfo).
      //
      // 日本語
      // キャッシュに常駐するインデックスのインスタンスに対して再実行する（R12-1 の再現手順そのもの:
      // readManagedRecords -> accountManagedProjection が、readManagedRestoreProjection が titleInfo を読む前に
      // managedProjections から削除してしまう）。
      const second = await (
        reader as unknown as {
          readManagedRestoreProjection: (
            sid: string,
            idx: unknown,
            opts: SelectiveSessionRestoreOptions,
            readOpts: Record<string, never>,
          ) => Promise<Restored>;
        }
      ).readManagedRestoreProjection(
        sessionId,
        cachedIndex,
        { replay: { kind: 'all', hideInheritedHistory: false } },
        {},
      );
      expect(second.runtime.recording).toMatchObject({
        customTitle: 'User-Named Session',
        titleSource: 'manual',
      });
      expect(second.replay?.records).toHaveLength(2);
      expect(projectionReads.count).toBe(2);
    } finally {
      await authority.close();
    }
  });

  // 【補足】保持しているプロジェクションのヒント情報も、キャッシュのバイト推定に含めることを検証する。
  it('accounts for retained projection hints in the cache byte estimate', async () => {
    const reader = newReader();
    const estimateFor = async (targetSessionId: string, suffix: string) => {
      const goalContext = {
        goalId: `goal-${suffix}`,
        revision: 1,
        turnId: `turn-${suffix}`,
      };
      const notice = record('notification', null, 'notice', targetSessionId);
      const result = record(
        'assistant',
        'notification',
        'result',
        targetSessionId,
      );
      await writeRecords(
        [
          {
            ...notice,
            subtype: 'notification',
            goalContext,
            systemPayload: {
              displayText: 'notice',
              backgroundTask: {
                taskId: `task-${suffix}`,
                status: 'completed',
                kind: 'agent',
              },
            },
          },
          { ...result, provenance: 'assistant_output', goalContext },
        ],
        targetSessionId,
      );
      await reader.readPage(targetSessionId);
      return getSessionTranscriptIndexCacheStatsForTest().byteSize;
    };
    const shortEstimate = await estimateFor(
      '710e8400-e29b-41d4-a716-446655440000',
      'short',
    );
    clearSessionTranscriptIndexCacheEntriesForTest();
    const longEstimate = await estimateFor(
      '720e8400-e29b-41d4-a716-446655440000',
      'x'.repeat(8 * 1024),
    );

    // Background task ids are retained per record and counted; the Goal
    // context is not (its evidence hint only pre-built the removed checkpoint
    // windows), so an 8 KB goal id and turn id must not grow the cache.
    //
    // 日本語
    // バックグラウンドタスク ID はレコードごとに保持され計上される。Goal のコンテキストは計上されない
    // （その evidence ヒントは削除済みのチェックポイント窓を事前構築するためだけのものだった）ので、
    // 8 KB の goal id と turn id でキャッシュが増えてはならない。
    const growth = longEstimate - shortEstimate;
    expect(growth).toBeGreaterThan(8 * 1024);
    expect(growth).toBeLessThan(40 * 1024);
  });

  // 【補足】追い出された保留中の構築が、より新しいキャッシュエントリを上書きしないことを検証する。
  it('does not let an evicted pending build overwrite a newer cache entry', async () => {
    const initial = jsonLine(record('u1', null, 'hello'));
    const filePath = await writeRawTranscript(initial);
    await pinMtime(filePath);

    let buildCount = 0;
    let releaseFirstBuild: (() => void) | undefined;
    const firstBuildBlocked = new Promise<void>((resolve) => {
      releaseFirstBuild = resolve;
    });
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath !== filePath || buildCount++ !== 0) return;
      await firstBuildBlocked;
    });

    const reader = newReader();
    const staleRead = reader.readPage(sessionId);
    await vi.waitFor(() => expect(buildCount).toBe(1));

    clearSessionTranscriptIndexCacheEntriesForTest();
    await renameU1InPlace(filePath, initial);
    const readsX1 = () =>
      expect(reader.readPage(sessionId)).resolves.toMatchObject({
        records: [expect.objectContaining({ uuid: 'x1' })],
      });
    await readsX1();

    releaseFirstBuild?.();
    await rejectsWith(staleRead, Unavailable);
    await readsX1();
  });

  // 【補足】新しい cold プロジェクションが、キャッシュ済みの保留中構築を置き換えないことを検証する。
  it('does not let a fresh cold projection replace a cached pending build', async () => {
    const filePath = await writeRecords(chain('hello', 'reply'));
    let buildCount = 0;
    let releaseCachedBuild: (() => void) | undefined;
    const cachedBuildBlocked = new Promise<void>((resolve) => {
      releaseCachedBuild = resolve;
    });
    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      if (builtPath !== filePath) return;
      buildCount++;
      if (buildCount === 1) await cachedBuildBlocked;
    });

    const reader = newReader();
    const cachedRead = reader.readPage(sessionId);
    await vi.waitFor(() => expect(buildCount).toBe(1));

    await expect(
      reader.readRestoreProjection(sessionId, NONE),
    ).resolves.toBeDefined();
    expect(buildCount).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
      entries: 1,
      byteSize: 0,
    });

    releaseCachedBuild?.();
    await expect(cachedRead).resolves.toMatchObject({
      records: [
        expect.objectContaining({ uuid: 'u1' }),
        expect.objectContaining({ uuid: 'a1' }),
      ],
    });
    expect(
      getSessionTranscriptIndexCacheStatsForTest().byteSize,
    ).toBeGreaterThan(0);
  });

  // 【補足】32 セッション分キャッシュした後は、最も長く使われていない（LRU）インデックスを追い出すことを検証する。
  it('evicts the least-recently-used index after 32 cached sessions', async () => {
    const reader = newReader();
    for (let index = 0; index < 33; index++) {
      const targetSessionId = `00000000-0000-0000-0000-${index
        .toString(16)
        .padStart(12, '0')}`;
      await writeRecords(
        [record(`u${index}`, null, `record ${index}`, targetSessionId)],
        targetSessionId,
      );
      await reader.readPage(targetSessionId);
    }
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(32);
  });

  // 【補足】パスのようなセッション ID（../ など）は、トランスクリプトパスを組み立てる前に拒否する（パストラバーサル対策）。
  it('rejects path-like session ids before building a transcript path', async () => {
    await expect(newReader().readPage('../escape')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】有効なセッション ID でもトランスクリプトファイルがなければ ENOENT を返すことを検証する。
  it('returns ENOENT for a valid session id without a transcript file', async () => {
    await expect(readPage()).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】別のセッションのレコードが選ばれた場合は拒否することを検証する。
  it('rejects selected records from a different session', async () => {
    await writeRecords([
      record('u1', null, 'local'),
      record('a1', 'u1', 'foreign', otherSessionId),
    ]);
    await rejectsWith(readPage(), Unavailable);
  });

  // 【補足】どの利用者も選ばない場合でも、死んだ枝にある他セッションのメタデータは拒否することを検証する。
  it('rejects foreign dead-branch metadata even when no consumer selects it', async () => {
    await writeRecords([
      ...chain('local', 'local reply'),
      sys(
        'metadata',
        'u1',
        'rewind',
        { truncatedCount: 1 },
        { sessionId: otherSessionId },
      ),
      record('u2', 'a1', 'next local prompt'),
      record('a2', 'u2', 'next local reply'),
    ]);
    await rejectsWith(coldProjection(), Unavailable);
  });

  // 【補足】改ざんされたカーソルのスナップショットは、キャッシュを引く前に拒否することを検証する。
  it('rejects tampered cursor snapshots before cache lookup', async () => {
    const { reader, state } = await firstPage('hello', 'reply', 'next');
    const tampered = forgeToken(encodeCursor(state), (decoded) => ({
      ...decoded,
      snapshotSize: 1,
    }));
    await rejectsWith(
      reader.readPage(sessionId, { cursor: tampered }),
      BadCursor,
    );
  });

  // Regression: an in-place rewrite that keeps the inode AND byte length must
  // not be masked by the index cache (cache key includes the file mtime).
  //
  // 日本語
  // 回帰テスト: inode とバイト長の両方を保つインプレース書き換えが、インデックスキャッシュに
  // 隠されてはならない（キャッシュキーにはファイルの mtime が含まれる）。
  it('reflects an in-place same-size rewrite once the mtime advances', async () => {
    const mk = (uuid: string, parentUuid: string | null): ChatRecord => ({
      uuid,
      parentUuid,
      sessionId,
      timestamp: T1,
      type: 'user',
      cwd: workspaceDir,
      version: '1.0.0',
      message: userText('hello world'),
    });
    const filePath = await writeRecords([
      mk('11111111', null),
      mk('22222222', '11111111'),
    ]);
    const reader = newReader();
    const readAll = async () =>
      uuids((await reader.readPage(sessionId, { limit: 100 })).records);
    expect(await readAll()).toEqual(['11111111', '22222222']);

    // Same inode, identical byte length (8-char uuids), new content + mtime.
    // 同じ inode、同じバイト長（8 文字の uuid）で、内容と mtime だけが新しい。
    await fs.writeFile(
      filePath,
      [mk('33333333', null), mk('44444444', '33333333')]
        .map((item) => jsonLine(item))
        .join(''),
      'utf8',
    );
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(filePath, later, later);
    expect(await readAll()).toEqual(['33333333', '44444444']);
  });

  // 【補足】ページ境界とターン開始の端のケース群。後方ページングでは、ページの先頭をユーザーターンの開始に揃える
  // （alignment）・ツール呼び出しと結果のペアを分断しない（pair extension）という 2 つの調整を行う。
  // どちらもページを際限なく膨らませないよう、件数・バイト数の上限付きで行われることを検証する。
  describe('boundary and turn-start edge cases', () => {
    // 【補足】limit がターン境界にぴったり一致する場合、ちょうどそこで切ることを検証する。
    it('makes exact turn-boundary cuts when limit aligns perfectly', async () => {
      await writeRecords(chain(...TWO_TURNS));
      const first = await readPage({ beforeRecordId: 'u2', limit: 2 });
      expectPage(first, ['u1', 'a1'], false);
      expect(first.nextCursorState).toBeUndefined();
    });

    // 【補足】beforeRecordId が assistant レコードでも、後方の境界を見つけられることを検証する。
    it('discovers backward boundary when beforeRecordId is an assistant record', async () => {
      await writeRecords(chain(...TWO_TURNS));
      const page = await readPage({ beforeRecordId: 'a2', limit: 2 });
      expect(uuids(page.records)).toEqual(['u2']);
      expect(page.direction).toBe('backward');
      expect(page.hasMore).toBe(true);
    });

    // 【補足】通常のユーザーターン開始がないレコード列でも後方へページングできることを検証する。
    it('pages backward through records without a normal user turn start', async () => {
      await writeRecords([
        record('a1', null, 'orphan assistant reply'),
        record('u1', 'a1', 'second prompt'),
        record('a2', 'u1', 'second answer'),
      ]);
      const page = await readPage({ beforeRecordId: 'u1', limit: 5 });
      expectPage(page, ['a1'], false);
    });

    // 【補足】1 つの長いターンの中では後方ページの大きさを制限しつつ、連続ページングで先頭まで到達できること。
    it('bounds backward pages inside a single long turn and still chains to the start', async () => {
      // One prompt then one long in-flight turn (the concurrent /review
      // shape): the only turn start is the file head, so alignment must NOT
      // expand every backward page to the whole transcript.
      //
      // 日本語
      // 1 つのプロンプトの後に、進行中の長い 1 ターンが続く（並行 /review の形）。ターン開始はファイル先頭にしかないので、
      // 境界揃えで後方ページを毎回トランスクリプト全体まで広げてはならない。
      await writeRecords(longTurn(300, (i) => `step ${i}`));
      const reader = newReader();
      const first = await reader.readPage(sessionId, { ...BACK, limit: 50 });

      // No turn boundary is reachable, so the page stays the requested
      // window (`limit` records, not `2 * limit`).
      //
      // 日本語
      // 到達できるターン境界がないので、ページは要求した範囲のまま（`2 * limit` ではなく `limit` 件）。
      expect(first.records.length).toBe(50);
      expect(first.records.at(-1)?.uuid).toBe('a300');
      expect(first.records.at(0)?.uuid).toBe('a251');
      expect(first.hasMore).toBe(true);

      const seen = await chainBackward(
        reader,
        first,
        { limit: 50 },
        20,
        (next) => expect(next.records.length).toBeLessThanOrEqual(100),
      );
      expect(seen.size).toBe(301);
      expect(seen.has('u1')).toBe(true);
    });

    // 【補足】1 つの長いターンで、ターン方向への拡張をバイト予算で制限することを検証する。
    it('bounds backward turn expansion under a byte budget in a single long turn', async () => {
      await writeRecords(longTurn(150, () => `x`.repeat(2000)));
      const page = await readPage({ ...BACK, limit: 50, maxBytes: 5000 });
      // Budget stops selection two records from the tail; alignment must
      // not drag the page headward once unreachable in the expansion budget.
      //
      // 日本語
      // 予算により末尾から 2 件の所で選択が止まる。拡張予算内で到達できない場合、境界揃えでページを先頭側へ引きずってはならない。
      expectPage(page, ['a149', 'a150'], true);
    });

    // 【補足】ターン境界揃えの拡張を、ハードなバイト上限で頭打ちにすることを検証する。
    it('caps turn-alignment expansion at the hard byte ceiling', async () => {
      // maxBytes exceeds half the (test-only) ceiling, so the expansion
      // budget is the ceiling, not 2 * maxBytes: the ~56 KB turn fits 64 KB
      // but not 48 KB, so alignment keeps the bounded selection. Dropping the
      // clamp (or ignoring the override) would admit the whole turn (fails u1).
      //
      // 日本語
      // maxBytes が（テスト用の）上限の半分を超えるので、拡張予算は 2 * maxBytes ではなく上限値になる:
      // 約 56 KB のターンは 64 KB には収まるが 48 KB には収まらないので、境界揃えは制限された選択を維持する。
      // 頭打ちを外す（または上書き値を無視する）と、ターン全体が採用されてしまう（u1 の検証が失敗する）。
      setSessionTranscriptExpandedPageBytesForTest(48 * 1024);
      const records = longTurn(20, () => 'x'.repeat(2560));
      await writeRecords(records);
      const maxBytes = 32 * 1024;
      const reader = newReader();
      const page = await reader.readPage(sessionId, {
        ...BACK,
        limit: 50,
        maxBytes,
      });

      expect(page.records.length).toBeLessThan(20);
      expect(page.records.at(-1)?.uuid).toBe('a20');
      expect(page.records.some((item) => item.uuid === 'u1')).toBe(false);
      expect(page.hasMore).toBe(true);
      expectSkipLogged('turn expansion', 'byte-budget');

      // Chaining still reaches the turn start: once the remaining turn fits
      // the expansion budget, alignment admits it whole.
      //
      // 日本語
      // 連続ページングでもターン開始には到達する: 残りのターンが拡張予算に収まれば、境界揃えでまとめて採用する。
      const seen = await chainBackward(
        reader,
        page,
        { limit: 50, maxBytes },
        40,
      );
      expect(seen.size).toBe(records.length);
      expect(seen.has('u1')).toBe(true);
    });

    // 【補足】連続した後方ページが、バイト予算の一定倍数内に収まることを検証する。
    it('keeps chained backward pages within a bounded multiple of the byte budget', async () => {
      // Expansion is capped at a bounded multiple of maxBytes, not at the
      // hard ceiling: with the nominal route budget a chained page must not
      // balloon straight to the ceiling (the clamp is tested above).
      //
      // 日本語
      // 拡張はハード上限ではなく、maxBytes の一定倍数で頭打ちになる: 通常のルート予算では、連続ページが
      // 一気に上限まで膨らんではならない（頭打ち自体は上のテストで検証済み）。
      await writeRecords(longTurn(60, () => 'x'.repeat(3 * 1024)));
      const maxBytes = 16 * 1024;
      const reader = newReader();
      let boundary: string | undefined;
      let pages = 0;
      do {
        const page = await reader.readPage(sessionId, {
          ...(boundary === undefined
            ? { direction: 'backward' as const }
            : { beforeRecordId: boundary }),
          limit: 50,
          maxBytes,
        });
        pages += 1;
        expect(page.records.length).toBeGreaterThan(0);
        // Selection respects maxBytes; alignment adds at most one budget.
        // 選択は maxBytes を守り、境界揃えで加わるのは最大でも予算 1 つ分。
        const pageBytes = jsonBytes(...page.records);
        expect(pageBytes).toBeLessThanOrEqual(2 * maxBytes + 4 * 1024);
        boundary = page.hasMore ? page.records.at(0)?.uuid : undefined;
        expect(pages).toBeLessThan(40);
      } while (boundary !== undefined);
    });

    /** A call whose results straddle one interjecting record. （1 つの割り込みレコードをはさんで結果が分かれている呼び出し） */
    const splitPair = (uuid: string, text: string, subtype: string) => [
      record('u1', null, 'prompt'),
      record('af0', 'u1', 'filler'),
      toolCallRecord('ac1', 'af0', 'call-1'),
      toolResultRecord('ar0', 'ac1', 'call-1'),
      sub(uuid, 'ar0', text, subtype),
      toolResultRecord('ar1', uuid, 'call-1'),
      record('af1', 'ar1', 'filler'),
    ];

    // 【補足】ターン途中の user レコード（通知・cron・ゴール）を通り過ぎて、結果を所有する呼び出しまで遡ることを検証する。
    it('walks past mid-turn user records to the owning call', async () => {
      // notification, cron and goal_runtime records persist mid-turn as
      // user-role records that start no turn and own no results, so pair
      // extension must pass through them like realtime records instead of
      // starting the page on an orphan result.
      //
      // 日本語
      // notification・cron・goal_runtime のレコードは、ターンを始めず結果も所有しない user ロールのレコードとして
      // ターン途中に永続化される。そのためペア拡張は realtime レコードと同様にそれらを通過しなければならず、
      // 孤立した結果（orphan result）からページを始めてはならない。
      const subtypes = ['notification', 'cron', 'goal_runtime'] as const;
      for (const [variant, subtype] of subtypes.entries()) {
        const targetSessionId = `550e8400-e29b-41d4-a716-44665544000${variant}`;
        const records = splitPair('usyn', 'interjection', subtype);
        // A distinct session per variant: rewriting one file in place can
        // keep the inode and byte length, which the index cache keys on.
        //
        // 日本語
        // バリエーションごとに別セッションを使う: 1 つのファイルをインプレースで書き換えると、インデックスキャッシュの
        // キーである inode とバイト長が変わらないことがあるため。
        await writeRecords(
          records.map((item) => ({ ...item, sessionId: targetSessionId })),
          targetSessionId,
        );

        const page = await newReader().readPage(targetSessionId, {
          ...BACK,
          limit: 3,
        });

        expect(uuids(page.records)).toEqual([
          'ac1',
          'ar0',
          'usyn',
          'ar1',
          'af1',
        ]);
        expect(page.records.at(0)?.type).not.toBe('tool_result');
      }
    });

    // 【補足】1 件の tool_result がバイト予算を超えても、それを所有する呼び出しまでページを広げることを検証する。
    it('extends to the owning call when one tool_result exceeds the byte budget', async () => {
      // A tool_result over 2 * maxBytes is force-taken (always-take-one
      // rule). Pair extension must budget only the records it adds, or that
      // result fails the check by construction and the page starts on an
      // orphan (replaying the successful call as failed "result missing").
      //
      // 日本語
      // 2 * maxBytes を超える tool_result は強制的に採用される（必ず 1 件は採るルール）。ペア拡張では自身が追加する
      // レコードだけを予算計上しなければならない。そうしないと、その結果は構造上チェックに失敗し、ページが孤立した結果から
      // 始まってしまう（成功した呼び出しが「結果なし」の失敗として再生される）。
      await writeRecords([
        record('u1', null, 'prompt'),
        toolCallRecord('ac1', 'u1', 'call-1'),
        toolResultRecord('ar1', 'ac1', 'call-1', 'x'.repeat(3 * 1024 * 1024)),
      ]);
      const page = await readPage({
        ...BACK,
        limit: 50,
        maxBytes: 1024 * 1024,
      });
      expect(uuids(page.records)).toEqual(['ac1', 'ar1']);
      expect(page.records.at(0)?.type).toBe('assistant');
      expect(page.hasMore).toBe(true);
    });

    // 【補足】所有する呼び出し自体が拡張予算を超えても、呼び出しと結果のペアを一緒に保つことを検証する。
    it('keeps the pair together when the owning call exceeds the expansion budget', async () => {
      // The owner can itself exceed the expansion budget (one write_file call
      // with a large body). Pair extension exempts the force-joined owner as
      // the selection loop exempts its forced first record, instead of
      // splitting the pair and replaying the call as failed ("result missing").
      //
      // 日本語
      // 所有する呼び出し自体が拡張予算を超えることがある（大きな本文を持つ write_file 呼び出しなど）。ペア拡張は、
      // 選択ループが強制採用した最初のレコードを免除するのと同様に、強制的に加えた所有者も免除する。
      // ペアを分断して呼び出しを失敗（"result missing"）として再生するよりよい。
      await writeRecords([
        record('u1', null, 'prompt'),
        toolCallRecord('ac1', 'u1', 'call-1', 'write_file', {
          content: 'x'.repeat(40 * 1024),
        }),
        toolResultRecord('ar1', 'ac1', 'call-1'),
      ]);
      const page = await readPage({ ...BACK, limit: 50, maxBytes: 16 * 1024 });
      expect(uuids(page.records)).toEqual(['ac1', 'ar1']);
      expect(page.records.at(0)?.type).toBe('assistant');
      expect(page.hasMore).toBe(true);
    });

    // 【補足】ツールのペアが分断されていなければ、後方ページを拡張しないことを検証する。
    it('does not expand a backward page when no tool pair is split', async () => {
      // With no orphaned tool_result in the selection, walking further down to
      // keep a call/result pair gains nothing (even though system records are
      // not page starts) and only inflates the page past `limit`.
      //
      // 日本語
      // 選択内に孤立した tool_result がなければ、呼び出しと結果のペアを保つためにさらに遡っても得るものはなく
      // （system レコードはページ開始にならないとしても）、ページを `limit` 以上に膨らませるだけである。
      await writeRecords([
        record('u0', null, 'prompt'),
        ...linear('a', 0, 9, 'u0', (i) => `step ${i}`),
        sys('sys1', 'a9', 'goal_state'),
        record('a10', 'sys1', 'step 10'),
        record('a11', 'a10', 'step 11'),
      ]);
      const page = await readPage({ ...BACK, limit: 3 });
      expectPage(page, ['sys1', 'a10', 'a11'], true);
    });

    // 【補足】ペアがない場合、アンカーとなった realtime レコードを越えて遡らないことを検証する。
    it('does not walk past an anchored realtime record without a pair', async () => {
      // Alignment may legitimately anchor a page on a realtime user record.
      // With no orphaned tool_result the pair walk must not refuse it and
      // drag the page back to an earlier assistant, burning the window.
      //
      // 日本語
      // 境界揃えによって realtime のユーザーレコードにページが固定されるのは正当である。孤立した tool_result がなければ、
      // ペアの探索がそれを拒否してより前の assistant までページを引き戻し、範囲を無駄にしてはならない。
      const records = linear('af', 0, 9, null, (i) => `filler ${i}`);
      for (let i = 0; i < 3; i++) {
        const parent = i ? `art${i - 1}` : 'af9';
        records.push(
          sub(`urt${i}`, parent, `user speech ${i}`, 'realtime_message'),
          sub(
            `art${i}`,
            `urt${i}`,
            `assistant speech ${i}`,
            'realtime_message',
          ),
        );
      }
      await writeRecords(records);
      const page = await readPage({ ...BACK, limit: 4 });
      expectPage(page, ['urt1', 'art1', 'urt2', 'art2'], true);
    });

    // 【補足】最初のターンより前の先頭部分（システムレコードの並び）を取り込む量を制限することを検証する。
    it('bounds the leading prefix absorbed before the first turn', async () => {
      // Sessions can persist a long run of system records ahead of the first
      // turn. Aligning to the first turn must not absorb an arbitrarily long
      // leading prefix: worst case a page holds 3 * limit records.
      //
      // 日本語
      // セッションは最初のターンより前に長いシステムレコードの並びを持つことがある。最初のターンへの境界揃えで、
      // 任意の長さの先頭部分を取り込んではならない: 最悪でも 1 ページは 3 * limit 件。
      const records = [
        ...Array.from({ length: 200 }, (_, i) =>
          sys(`sys${i}`, i === 0 ? null : `sys${i - 1}`, 'ui_telemetry'),
        ),
        record('u1', 'sys199', 'prompt'),
        ...linear('a', 1, 5, 'u1', (i) => `step ${i}`),
      ];
      await writeRecords(records);
      const reader = newReader();
      const first = await reader.readPage(sessionId, { ...BACK, limit: 10 });

      expect(uuids(first.records)).toEqual([
        'u1',
        'a1',
        'a2',
        'a3',
        'a4',
        'a5',
      ]);
      expect(first.hasMore).toBe(true);
      expectSkipLogged('turn expansion', 'record-budget');

      // Chaining still covers the whole leading prefix.
      // 連続ページングでは先頭部分全体も網羅される。
      const seen = await chainBackward(reader, first, { limit: 10 }, 40);
      expect(seen.size).toBe(records.length);
    });

    // 【補足】ツール呼び出しとその結果を同じ後方ページに保つことを、長いターン全体を連続ページングして検証する。
    it('keeps tool call/result pairs on the same backward page', async () => {
      // One long turn of tool calls and results; call 30 has two (parallel
      // batch), so page boundaries land mid-run on tool_result records.
      // Pages finalize independently, so a split pair would render the call
      // as failed on the older page and the result as an orphan on the newer.
      //
      // 日本語
      // ツール呼び出しと結果からなる 1 つの長いターン。呼び出し 30 は結果を 2 つ持つ（並列バッチ）ので、ページ境界は
      // tool_result の並びの途中に来る。ページは個別に確定するので、ペアが分断されると古いページでは呼び出しが失敗として、
      // 新しいページでは結果が孤立として表示されてしまう。
      const records: ChatRecord[] = [record('u1', null, 'prompt')];
      const resultsByCall = new Map<string, string[]>();
      let parent = 'u1';
      for (let i = 1; i <= 120; i++) {
        const callUuid = `ac${i}`;
        const callId = `call-${i}`;
        records.push(toolCallRecord(callUuid, parent, callId));
        const resultUuids: string[] = [];
        let resultParent = callUuid;
        for (let r = 0; r < (i === 30 ? 2 : 1); r++) {
          const resultUuid = i === 30 ? `ar30-${r}` : `ar${i}`;
          records.push(toolResultRecord(resultUuid, resultParent, callId));
          resultUuids.push(resultUuid);
          resultParent = resultUuid;
        }
        resultsByCall.set(callUuid, resultUuids);
        parent = resultUuids[resultUuids.length - 1]!;
      }
      await writeRecords(records);

      const reader = newReader();
      const pages: ChatRecord[][] = [];
      let page = await reader.readPage(sessionId, { ...BACK, limit: 50 });
      for (;;) {
        pages.push(page.records);
        expect(page.records.length).toBeGreaterThan(0);
        if (!page.hasMore) break;
        const boundary = page.records.at(0)?.uuid;
        expect(boundary).toBeDefined();
        page = await reader.readPage(sessionId, {
          beforeRecordId: boundary,
          limit: 50,
        });
        expect(pages.length).toBeLessThan(20);
      }

      let sawMidTurnCallStart = false;
      for (const pageRecords of pages) {
        // A page starting at a tool_result would replay it without its call.
        // tool_result から始まるページは、呼び出しなしでその結果を再生してしまう。
        expect(pageRecords.at(0)?.type).not.toBe('tool_result');
        const pageUuids = new Set(uuids(pageRecords));
        for (const item of pageRecords) {
          if (item.type === 'tool_result') {
            expect(item.parentUuid).not.toBeNull();
            expect(pageUuids.has(item.parentUuid!)).toBe(true);
          }
          const results = resultsByCall.get(item.uuid);
          if (results) {
            for (const resultUuid of results) {
              expect(pageUuids.has(resultUuid)).toBe(true);
            }
            if (pageRecords.at(0)?.uuid === item.uuid) {
              sawMidTurnCallStart = true;
            }
          }
        }
        // Symmetric end invariant: no page ends on a call whose results live
        // on the newer page (without a byte budget pair extension always
        // succeeds, so no accepted mid-pair edge exists).
        //
        // 日本語
        // 対になる末尾の不変条件: 結果が新しいページにある呼び出しでページが終わることはない
        // （バイト予算がなければペア拡張は常に成功するので、許容されるペア途中の境界は存在しない）。
        const lastResults = resultsByCall.get(pageRecords.at(-1)?.uuid ?? '');
        if (lastResults) {
          for (const resultUuid of lastResults) {
            expect(pageUuids.has(resultUuid)).toBe(true);
          }
        }
      }
      // The chain really exercised mid-turn page starts, not only
      // turn-aligned pages.
      //
      // 日本語
      // この連続ページングでは、ターン境界に揃ったページだけでなく、ターン途中から始まるページも実際に発生した。
      expect(sawMidTurnCallStart).toBe(true);

      const flat = pages.flat();
      expect(flat.length).toBe(records.length);
      expect(new Set(uuids(flat)).size).toBe(records.length);
      expect(flat.some((item) => item.uuid === 'u1')).toBe(true);
    });

    // 【補足】バイト制限された後方ページを、結果を所有するツール呼び出しまで拡張することを検証する。
    it('extends a byte-limited backward page to the owning tool call', async () => {
      const records: ChatRecord[] = [record('u1', null, 'prompt')];
      for (let i = 1; i <= 3; i++) {
        records.push(
          toolCallRecord(`ac${i}`, i === 1 ? 'u1' : `ar${i - 1}`, `call-${i}`),
          toolResultRecord(`ar${i}`, `ac${i}`, `call-${i}`),
        );
      }
      await writeRecords(records);
      // Budget admits only the trailing tool_result; the page must still
      // extend to the owning call rather than split the pair.
      //
      // 日本語
      // 予算は末尾の tool_result しか採れないが、ページはペアを分断せずに所有する呼び出しまで拡張しなければならない。
      const page = await readPage({
        ...BACK,
        limit: 2,
        maxBytes: jsonBytes(records.at(-1)),
      });
      expectPage(page, ['ac3', 'ar3'], true);
    });

    // 【補足】選択範囲より数レコード下にある所有呼び出しまでページを拡張することを検証する。
    it('extends the page to an owning call several records below the selection', async () => {
      // A result run long enough that the natural selection starts mid-run: the
      // page must extend through the run to the owning call. limit 3 lands the
      // natural start on ar2; the owner sits exactly three records below, at
      // the edge of the one-window pair-extension budget.
      //
      // 日本語
      // 結果の並びが長く、自然な選択が並びの途中から始まる: ページは並びを通って所有する呼び出しまで拡張する必要がある。
      // limit 3 では自然な開始位置が ar2 になり、所有者はちょうど 3 件下、つまりペア拡張予算 1 窓分の端にある。
      await writeRecords(callWithResults(5));
      const page = await readPage({ ...BACK, limit: 3 });
      expect(uuids(page.records)).toEqual([
        'ac1',
        'ar0',
        'ar1',
        'ar2',
        'ar3',
        'ar4',
      ]);
      expect(page.records.at(0)?.type).not.toBe('tool_result');
      expect(page.hasMore).toBe(true);
    });

    // 【補足】間に挟まった realtime レコードを通過して、所有する呼び出しまで遡ることを検証する。
    it('walks past interleaved realtime records to the owning call', async () => {
      // Realtime records persist at wall-clock time and can land between a
      // call and its results; owning none, pair extension must pass through.
      // limit 3 lands the natural start on the realtime record; the owner
      // sits three records below, at the one-window pair-extension edge.
      //
      // 日本語
      // realtime レコードは実時間で永続化されるので、呼び出しと結果の間に入ることがある。結果を所有しないので
      // ペア拡張は通過しなければならない。limit 3 では自然な開始位置が realtime レコードになり、
      // 所有者は 3 件下、ペア拡張 1 窓分の端にある。
      await writeRecords(
        splitPair('a-live', 'live interjection', 'realtime_message'),
      );
      const page = await readPage({ ...BACK, limit: 3 });
      expect(uuids(page.records)).toEqual([
        'ac1',
        'ar0',
        'a-live',
        'ar1',
        'af1',
      ]);
      expect(page.records.at(0)?.type).not.toBe('tool_result');
      expect(page.hasMore).toBe(true);
    });

    // 【補足】大きな結果の並列バッチでは、ペア拡張をバイト予算で頭打ちにすることを検証する。
    it('caps pair extension at the byte budget for a large result batch', async () => {
      // A long turn ending in a parallel batch of large results owned by one
      // call. The budget stops selection mid-batch; extending to the owner
      // would balloon the page toward the route's hard response cap, so the
      // bounded selection stands and chaining continues mid-batch.
      //
      // 日本語
      // 1 つの呼び出しが所有する大きな結果の並列バッチで終わる長いターン。予算によりバッチの途中で選択が止まる。
      // 所有者まで拡張するとページがルートのハードな応答上限近くまで膨らむので、制限された選択を維持し、
      // 連続ページングはバッチの途中から続ける。
      const records = [
        record('u1', null, 'prompt'),
        ...linear('af', 1, 150, 'u1', (i) => `step ${i}`),
        toolCallRecord('ac1', 'af150', 'call-1'),
        ...resultRun(50, 'ac1', 'x'.repeat(4000)),
      ];
      await writeRecords(records);
      const options = { limit: 100, maxBytes: 10000 };
      const reader = newReader();
      const page = await reader.readPage(sessionId, { ...BACK, ...options });

      // The budget admits two large results; the 49-record extension to the
      // owning call does not fit one extra budget, so the page stays at the
      // bounded (mid-batch) selection instead of 51 records.
      //
      // 日本語
      // 予算は大きな結果を 2 件採れる。所有する呼び出しまでの 49 件の拡張は追加予算 1 つ分に収まらないので、
      // ページは 51 件ではなく制限された（バッチ途中の）選択のままになる。
      expectPage(page, ['ar48', 'ar49'], true);
      expectSkipLogged('pair extension', 'byte-budget');

      // Under the same budget every chained page stays bounded, chaining
      // terminates, and the full record set is covered exactly once.
      //
      // 日本語
      // 同じ予算で、連続ページはすべて制限内に収まり、連続ページングは終了し、全レコードがちょうど 1 回ずつ網羅される。
      const seen = await chainBackward(reader, page, options, 40, (next) => {
        expect(next.records.length).toBeGreaterThan(0);
        expect(next.records.length).toBeLessThanOrEqual(200);
      });
      expect(seen.size).toBe(records.length);
      expect(seen.has('u1')).toBe(true);
    });

    // 【補足】長い tool_result の並びに対して、ペア拡張を頭打ちにすることを検証する。
    it('caps pair extension for a long tool_result run', async () => {
      // One call owning a long result run (a persisted parallel batch): the
      // walk toward the owner must stay bounded instead of absorbing the
      // run, and chaining must still reach the owner and the turn start.
      //
      // 日本語
      // 長い結果の並び（永続化された並列バッチ）を所有する 1 つの呼び出し: 所有者へ向かう探索は並びを取り込まず
      // 制限内に留まり、それでも連続ページングで所有者とターン開始に到達しなければならない。
      const records = callWithResults(400);
      await writeRecords(records);
      const reader = newReader();
      const first = await reader.readPage(sessionId, { ...BACK, limit: 50 });

      expect(first.records.length).toBeLessThanOrEqual(100);
      // The owner lies below the expansion budget, so the bounded selection
      // stands and the page starts mid-run on a tool_result record.
      //
      // 日本語
      // 所有者は拡張予算より下にあるので、制限された選択を維持し、ページは並びの途中の tool_result から始まる。
      expect(first.records.at(0)?.type).toBe('tool_result');
      expect(first.records.at(-1)?.uuid).toBe('ar399');
      expect(first.hasMore).toBe(true);
      expectSkipLogged('pair extension', 'record-budget');

      // Contract bound per page: requested window + one alignment window +
      // one pair-extension window (the page absorbing the owning call).
      //
      // 日本語
      // ページごとの契約上の上限: 要求された範囲 + 境界揃え 1 窓分 + ペア拡張 1 窓分（所有する呼び出しを取り込むページ）。
      const seen = await chainBackward(
        reader,
        first,
        { limit: 50 },
        20,
        (next) => expect(next.records.length).toBeLessThanOrEqual(150),
      );
      expect(seen.size).toBe(records.length);
      expect(seen.has('ac1')).toBe(true);
      expect(seen.has('u1')).toBe(true);
    });

    // 【補足】長い tool_result の並びに対して、バイト制限されたページが制限内に留まることを検証する。
    it('keeps a byte-limited page bounded against a long tool_result run', async () => {
      await writeRecords(callWithResults(400));
      const page = await readPage({ ...BACK, limit: 50, maxBytes: 5000 });
      // The budget admits only a few records; pair extension must not drag
      // the page back through the 400-record run toward the owning call.
      //
      // 日本語
      // 予算は数件しか採れない。ペア拡張は 400 件の並びを通って所有する呼び出しまでページを引きずってはならない。
      expect(page.records.length).toBeGreaterThan(0);
      expect(page.records.length).toBeLessThanOrEqual(100);
      expect(page.records.at(0)?.type).toBe('tool_result');
      expect(page.records.at(-1)?.uuid).toBe('ar399');
      expect(page.hasMore).toBe(true);
    });
  });

  // 【補足】ターンナビゲーション（readTurnIndexPage）の検証群。UI のターン一覧（各ターンへのジャンプ）用インデックスで、
  // スナップショット（snapshot トークン）を使うと追記後も安定したページを返す。
  // atRecordId + snapshot で特定ターンにアンカーしたページ読み取り（anchorPage）も検証する。
  describe('turn navigation', () => {
    // 【補足】ターン結果（turn_result）システムレコード。どのプロンプト（promptId）のターンが完了したかを表す。
    const turnResult = (uuid: string, parentUuid: string, promptId: string) =>
      sys(uuid, parentUuid, 'turn_result', {
        promptId,
        state: 'completed',
        endedAt: RECORD_BASE_MS,
      });

    /** A tool call (a1), a scheduled turn (uc1) inside it, and the result. （ツール呼び出し（a1）、その中のスケジュール実行ターン（uc1）、そして結果） */
    const scheduledInsideCall = (callParent: string) => [
      toolCallRecord('a1', callParent, 'call-1'),
      sub('uc1', 'a1', 'model schedule payload', 'cron', {
        displayText: 'Scheduled review',
      }),
      toolResultRecord('r1', 'uc1', 'call-1'),
    ];

    /** Writes `records` and reads the page anchored at `atRecordId`. （`records` を書き込み、`atRecordId` にアンカーしたページを読む） */
    async function anchorPage(
      records: ChatRecord[],
      atRecordId: string,
      options: SessionTranscriptReadPageOptions,
    ) {
      await writeRecords(records);
      const reader = newReader();
      const index = await reader.readTurnIndexPage(sessionId);
      const page = await reader.readPage(sessionId, {
        atRecordId,
        snapshot: index.snapshot,
        ...options,
      });
      return { reader, page };
    }

    // 【補足】ターン結果が記録される前でも、受け付け済みプロンプトの識別子（daemonPromptId）を公開することを検証する。
    it('exposes the admitted prompt identity before a turn result is recorded', async () => {
      await writeRecords([
        {
          ...record('u1', null, 'same prompt'),
          daemonPromptId: 'active-prompt',
        },
      ]);
      const page = await turnIndex({ limit: 10 });
      expect(page.turns).toHaveLength(1);
      expect(page.turns[0]).toMatchObject({
        turnId: 'u1',
        promptId: 'active-prompt',
      });
    });

    // 【補足】疎な（一部だけの）安定ページを構築し、公開用プレビューだけを投影する（制御用テキストや内部情報を出さない）こと。
    it('builds stable sparse pages and projects only public previews', async () => {
      const attachmentToken = '@attachment:///file-1';
      await writeRecords([
        {
          ...record('u1', null, 'model-facing prompt'),
          systemPayload: {
            displayText: `Visible prompt\n\n${attachmentToken}`,
            hookContext: 'private hook context',
            attachmentReferences: [
              { type: 'resource', attachmentId: 'file-1' },
            ],
          },
        } as ChatRecord,
        sub('ur1', 'u1', 'spoken update', 'realtime_message'),
        sub('art1', 'ur1', 'realtime reply', 'realtime_message'),
        {
          ...record('a1', 'art1', ''),
          message: {
            role: 'model',
            parts: [
              null,
              { text: 'private reasoning', thought: true },
              fnCall('run_shell_command', { command: 'secret' }, 'call-1'),
              { text: 'Public answer' },
            ],
          },
        } as unknown as ChatRecord,
        turnResult('tr1', 'a1', 'prompt-1'),
        sub('ug1', 'tr1', 'private goal runtime', 'goal_runtime'),
        sub('um1', 'ug1', 'steering message', 'mid_turn_user_message'),
        sub('un1', 'um1', 'background notice', 'notification'),
        sub('uc1', 'un1', 'model schedule payload', 'cron', {
          displayText: 'Scheduled review',
        }),
        record('a2', 'uc1', 'Scheduled result'),
        turnResult('tr2', 'a2', 'prompt-2'),
        { ...record('u2', 'tr2', ''), message: content('user') },
        {
          ...record('u3', 'u2', ''),
          message: content('user', {
            inlineData: { mimeType: 'image/png', data: 'AA==' },
          }),
        },
      ]);

      const reader = newReader();
      const tail = await reader.readTurnIndexPage(sessionId, { limit: 2 });

      expect(tail.totalTurns).toBe(4);
      expect(tail.start).toBe(2);
      expect(tail.turns).toEqual([
        expect.objectContaining({
          ordinal: 2,
          turnId: 'uc1',
          kind: 'scheduled',
          promptId: 'prompt-2',
          label: 'Scheduled review',
          detail: 'Scheduled result',
        }),
        expect.objectContaining({
          ordinal: 3,
          turnId: 'u3',
          kind: 'prompt',
          label: 'Prompt',
        }),
      ]);

      const head = await reader.readTurnIndexPage(sessionId, {
        snapshot: tail.snapshot,
        start: 0,
        limit: 2,
      });
      expect(head.turns).toEqual([
        expect.objectContaining({
          ordinal: 0,
          turnId: 'u1',
          kind: 'prompt',
          promptId: 'prompt-1',
          label: 'Visible prompt',
          detail: 'Public answer',
        }),
        expect.objectContaining({
          ordinal: 1,
          turnId: 'ur1',
          kind: 'realtime',
          label: 'spoken update',
          detail: 'realtime reply',
        }),
      ]);
      expect(JSON.stringify(head.turns)).not.toContain('secret');
      expect(JSON.stringify(head.turns)).not.toContain('private');
      expect(JSON.stringify(head.turns)).not.toContain(attachmentToken);
      expect(head.turns[1]).not.toHaveProperty('promptId');
    });

    // 【補足】追記やキャッシュなしの再構築の後も、スナップショットが安定していることを検証する。
    it('keeps snapshots stable after append and a cold-cache rebuild', async () => {
      const filePath = await writeRecords(
        chain('first', 'answer one', 'second', 'answer two'),
      );
      const reader = newReader();
      const { snapshot } = await reader.readTurnIndexPage(sessionId);
      await appendRecords(filePath, record('u3', 'a2', 'third'));
      resetSessionTranscriptIndexCacheForTest();

      const frozen = await reader.readTurnIndexPage(sessionId, {
        snapshot,
        start: 0,
      });
      const latest = await reader.readTurnIndexPage(sessionId);
      expect(frozen.totalTurns).toBe(2);
      expect(latest.totalTurns).toBe(3);

      const anchored = await reader.readPage(sessionId, {
        atRecordId: 'u2',
        snapshot,
        limit: 2,
      });
      expect(uuids(anchored.records)).toEqual(['u2', 'a2']);
      expect(anchored.targetRecordId).toBe('u2');
      expect(anchored.hasOlder).toBe(true);
      expect(anchored.hasMore).toBe(false);

      await expect(
        reader.readPage(sessionId, { atRecordId: 'a1', snapshot }),
      ).rejects.toMatchObject({
        name: 'InvalidSessionTranscriptTurnAnchorError',
      });
      await rejectsWith(
        reader.readPage(sessionId, { atRecordId: 'u1' }),
        BadCursor,
      );
    });

    // 【補足】凍結スナップショット内で、アンカーしたページから前方へ続けて読めることを検証する。
    it('continues forward from an anchored page inside the frozen snapshot', async () => {
      const { reader, page: anchored } = await anchorPage(
        chain(
          'first',
          'answer one',
          'second',
          'answer two',
          'third',
          'answer three',
        ),
        'u2',
        { limit: 2 },
      );
      expectPage(anchored, ['u2', 'a2'], true);
      expect(anchored.nextCursorState).toBeDefined();

      const continued = await readAfter(reader, anchored.nextCursorState!, {
        limit: 2,
      });
      expectPage(continued, ['u3', 'a3'], false);
    });

    // 【補足】矛盾するスナップショット付きトランスクリプトアンカーを拒否することを検証する。
    it('rejects conflicting snapshot-bound transcript anchors', async () => {
      await writeRecords(chain('first', 'answer one', 'second'));
      const reader = newReader();
      const { snapshot } = await reader.readTurnIndexPage(sessionId);
      const first = await reader.readPage(sessionId, { limit: 1 });
      const cursor = encodeCursor(first.nextCursorState!);
      const read = (options: SessionTranscriptReadPageOptions) =>
        rejectsWith(reader.readPage(sessionId, options), BadCursor);

      await read({ cursor, atRecordId: 'u2', snapshot });
      await read({ atRecordId: 'u2', beforeRecordId: 'u1', snapshot });
      await read({ snapshot });
    });

    // 【補足】別セッション向けに発行されたスナップショットは拒否する。
    it('rejects snapshots minted for another session', async () => {
      await writeRecords(chain('first', 'answer one'));
      const reader = newReader();
      const { snapshot } = await reader.readTurnIndexPage(sessionId);
      const otherId = '550e8400-e29b-41d4-a716-446655440001';
      await writeRecords(
        [
          record('other-u1', null, 'other first'),
          record('other-a1', 'other-u1', 'other answer'),
        ],
        otherId,
      );

      await rejectsWith(
        reader.readTurnIndexPage(otherId, { snapshot, start: 0 }),
        BadCursor,
      );
      await rejectsWith(
        reader.readPage(otherId, { atRecordId: 'other-u1', snapshot }),
        BadCursor,
      );
    });

    // 【補足】アンカーしたスケジュール実行ターンを、安全な再生境界まで拡張することを検証する。
    it('expands an anchored scheduled turn to a safe replay boundary', async () => {
      const { page: anchored } = await anchorPage(
        [record('u1', null, 'first prompt'), ...scheduledInsideCall('u1')],
        'uc1',
        { limit: 2 },
      );
      expect(uuids(anchored.records)).toEqual(['a1', 'uc1', 'r1']);
      expect(anchored.targetRecordId).toBe('uc1');
      expect(anchored.hasOlder).toBe(true);
    });

    // 【補足】安全な拡張が予算を超える場合、アンカーしたページを制限内に収めることを検証する。
    it('keeps an anchored page bounded when safe expansion exceeds its budget', async () => {
      setSessionTranscriptExpandedPageBytesForTest(1);
      const { page: anchored } = await anchorPage(
        [record('u1', null, 'first prompt'), ...scheduledInsideCall('u1')],
        'uc1',
        { limit: 2, maxBytes: 1024 },
      );
      expect(uuids(anchored.records)).toEqual(['uc1', 'r1']);
      expect(anchored.targetRecordId).toBe('uc1');
      expect(anchored.hasOlder).toBe(true);
    });

    // 【補足】境界の拡張がファイル先頭に達したら、より古いレコードはない（hasMore: false）と報告する。
    it('reports no older records when boundary expansion reaches file head', async () => {
      const { page: anchored } = await anchorPage(
        scheduledInsideCall('u0'),
        'uc1',
        { limit: 1 },
      );
      expect(uuids(anchored.records)).toEqual(['a1', 'uc1']);
      expect(anchored.hasOlder).toBe(false);
    });

    // 【補足】空の凍結スナップショットをサポートし、改ざんは拒否することを検証する。
    it('supports an empty frozen snapshot and rejects tampering', async () => {
      await writeRawTranscript('');
      const reader = newReader();
      const page = await reader.readTurnIndexPage(sessionId);
      const readIndex = (options: { snapshot?: string; start?: number }) =>
        rejectsWith(reader.readTurnIndexPage(sessionId, options), BadCursor);

      expect(page).toMatchObject({ totalTurns: 0, start: 0, turns: [] });
      const tampered = `${page.snapshot[0] === 'A' ? 'B' : 'A'}${page.snapshot.slice(1)}`;
      await readIndex({ snapshot: tampered });
      const forged = forgeToken(page.snapshot, (decoded) => ({
        ...decoded,
        snapshotSize: (decoded['snapshotSize'] as number) + 1,
      }));
      await readIndex({ snapshot: forged });
      await readIndex({ start: 0 });
      await readIndex({ snapshot: page.snapshot, start: 1 });
    });

    // 【補足】葉（leaf）が置き換えられた後は、凍結されたターンインデックスのスナップショットを拒否する。
    it('rejects a frozen turn-index snapshot after its leaf is replaced', async () => {
      const filePath = await writeRecords(chain('first', 'answer one'));
      const reader = newReader();
      const { snapshot } = await reader.readTurnIndexPage(sessionId);
      const original = await fs.readFile(filePath, 'utf8');
      await fs.writeFile(
        filePath,
        original.replace('"uuid":"a1"', '"uuid":"a2"'),
        'utf8',
      );
      resetSessionTranscriptIndexCacheForTest();
      await rejectsWith(
        reader.readTurnIndexPage(sessionId, { snapshot, start: 0 }),
        Unavailable,
      );
    });

    // 【補足】ナビゲーションのラベルと詳細は、Unicode コードポイント単位で切り詰める（サロゲートペアを壊さない）。
    it('caps navigation labels and details by Unicode code points', async () => {
      await writeRecords(chain('🧭'.repeat(200), '🧩'.repeat(300)));
      const turn = (await turnIndex()).turns[0]!;
      expect(Array.from(turn.label)).toHaveLength(160);
      expect(turn.label.endsWith('…')).toBe(true);
      expect(Array.from(turn.detail ?? '')).toHaveLength(240);
      expect(turn.detail?.endsWith('…')).toBe(true);
    });

    // 【補足】断片化された制御専用の user レコードをナビゲーション項目にしないことを検証する。
    it('does not turn a fragmented control-only user record into navigation', async () => {
      await writeRecords([
        { ...record('u1', null, ''), message: content('user') },
        {
          ...record('u1', null, ''),
          message: userText(controlContext('private')),
        },
        record('u2', 'u1', 'visible prompt'),
      ]);
      const page = await turnIndex();
      expect(page.totalTurns).toBe(1);
      expect(page.turns).toEqual([
        expect.objectContaining({ turnId: 'u2', label: 'visible prompt' }),
      ]);
    });

    // 【補足】混在した表示ラベルから、制御コンテキストの部分を除くことを検証する。
    it('omits control-context parts from a mixed visible label', async () => {
      await writeRecords([
        {
          ...record('u1', null, ''),
          message: content(
            'user',
            { text: controlContext('private context') },
            { text: 'visible prompt' },
          ),
        },
      ]);
      const page = await turnIndex();
      expect(page.turns).toEqual([
        expect.objectContaining({ turnId: 'u1', label: 'visible prompt' }),
      ]);
      expect(JSON.stringify(page.turns)).not.toContain('private context');
    });

    // 【補足】制御専用の表示テキストをナビゲーションに使わないことを検証する。
    it('does not use control-only display text as navigation', async () => {
      const context = controlContext('private context');
      await writeRecords([
        {
          ...record('u1', null, context),
          systemPayload: { displayText: context },
        },
        sub('u2', 'u1', context, 'cron', { displayText: context }),
      ] as ChatRecord[]);
      expect((await turnIndex()).turns).toEqual([]);
    });

    // 【補足】表示メタデータを持たない生成済み添付トークン（@attachment:///...）を省くことを検証する。
    it('omits generated attachment tokens without display metadata', async () => {
      const token = '@attachment:///file-1';
      await writeRecords([
        {
          ...record('u1', null, token),
          systemPayload: {
            attachmentReferences: [
              {
                type: 'resource',
                attachmentId: 'file-1',
                mimeType: 'text/plain',
                size: 10,
              },
            ],
          },
        } as ChatRecord,
      ]);
      const page = await turnIndex();
      expect(page.turns).toEqual([
        expect.objectContaining({ turnId: 'u1', label: 'Prompt' }),
      ]);
      expect(JSON.stringify(page.turns)).not.toContain(token);
    });
  });

  // 【補足】#17889 で導入された性能改善の検証群:
  // - プロンプト時刻サイドカー（<sessionId>.prompt-time.json）: 最後のユーザー発話時刻をディスクに保存し、
  //   再起動後もフルスキャンなしで返す（sidecar_exact）。追記分だけ読む（sidecar_tail）。
  // - 軽量スキャン（lightweight_scan）: 完全なインデックスを作らずに時刻だけを求める走査。
  // - 並行数ゲート（セマフォ）: プロセス全体で同時に走る cold 構築の数を制限する。
  // - 中断（AbortSignal）: 待機者がいなくなった走査を早期に止める。
  // - 増分インデックス: 追記時にインデックスを先頭から作り直さず、続きだけ拡張する。
  // サイドカーの再利用条件（サイズ・prefixSha256・prefixUuidBloom など）が崩れたら必ず安全なスキャンへ戻ることが要点。
  describe('prompt-time sidecar, lightweight scan, concurrency gate, abort, and incremental index (#17889)', () => {
    // 【補足】cold なプロンプト時刻読み取りでは完全なインデックス構築を 0 回に抑え（軽量スキャン）、
    // 再起動（メモリキャッシュ消去）後はサイドカーで即答（sidecar_exact）することを検証する。
    it('uses lightweight scan (zero full index builds) on cold prompt read and hits sidecar_exact after restart', async () => {
      const u1 = record('u1', null, 'hello');
      const a1 = record('a1', u1.uuid, 'reply');
      const file = await writeRecords([u1, a1]);
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );

      const indexBuilds: TranscriptIndexBuildModeEvent[] = [];
      const promptScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => indexBuilds.push(e));
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        promptScans.push(e),
      );

      const reader = newReader();
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(u1.timestamp);
      expect(indexBuilds).toEqual([]);
      expect(promptScans).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
      await expect(fs.stat(sidecarPath)).resolves.toBeDefined();

      // Simulate daemon restart by clearing all in-memory caches while keeping disk sidecar.
      // デーモンの再起動を模擬するため、ディスク上のサイドカーは残したままメモリ上のキャッシュをすべて消す。
      resetSessionTranscriptIndexCacheForTest();
      const postRestartBuilds: TranscriptIndexBuildModeEvent[] = [];
      const postRestartScans: PromptTimeScanModeEvent[] = [];
      let hookCalls = 0;
      setSessionTranscriptIndexBuildModeHookForTest((e) =>
        postRestartBuilds.push(e),
      );
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        postRestartScans.push(e),
      );
      setSessionTranscriptIndexBuildCompleteHookForTest(() => {
        hookCalls += 1;
      });

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );
      expect(postRestartBuilds).toEqual([]);
      expect(hookCalls).toBe(0);
      expect(postRestartScans).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'sidecar_exact',
        }),
      ]);
    });

    // 【補足】線形な追記では永続サイドカーのオフセットから末尾だけを読み（tail-extend）、巻き戻しや壊れたサイドカーでは
    // 安全に軽量スキャンへ戻ることを、様々な改ざん・重複 UUID のケースで検証する。
    it('tail-extends from the persisted sidecar offset on linear appends and falls back cleanly on rewind or corrupt sidecar', async () => {
      const u1 = record('u1', null, 'first question');
      const a1 = record('a1', u1.uuid, 'first answer');
      const file = await writeRecords([u1, a1]);
      const prefixSize1 = (await fs.stat(file)).size;

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );

      // Append an assistant turn and clear memory caches -> must scan ONLY from prefixSize1.
      // assistant ターンを追記してメモリキャッシュを消す -> prefixSize1 から先だけを走査しなければならない。
      const a2 = record('a2', a1.uuid, 'follow-up assistant note');
      await appendRecords(file, a2);
      const prefixSize2 = (await fs.stat(file)).size;
      resetSessionTranscriptIndexCacheForTest();
      const scans1: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans1.push(e));

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );
      expect(scans1).toEqual([
        {
          filePath: file,
          mode: 'sidecar_tail',
          startOffset: prefixSize1,
          snapshotSize: prefixSize2,
        },
      ]);

      // Append a new user prompt and clear memory caches -> must tail-extend from prefixSize2 and return u2.
      // 新しいユーザープロンプトを追記してメモリキャッシュを消す -> prefixSize2 から末尾拡張し、u2 を返さなければならない。
      const u2 = record('u2', a2.uuid, 'second question');
      await appendRecords(file, u2);
      const prefixSize3 = (await fs.stat(file)).size;
      resetSessionTranscriptIndexCacheForTest();
      const scans2: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans2.push(e));

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u2.timestamp,
      );
      expect(scans2).toEqual([
        {
          filePath: file,
          mode: 'sidecar_tail',
          startOffset: prefixSize2,
          snapshotSize: prefixSize3,
        },
      ]);

      // Append a non-linear rewind jumping back to a1 (dropping u2 from active chain) -> must fall back to lightweight_scan and return u1.
      // a1 へ戻る非線形な巻き戻し（u2 がアクティブな鎖から外れる）を追記 -> 軽量スキャンに戻り u1 を返さなければならない。
      const r1: ChatRecord = {
        ...record('r1', a1.uuid, 'rewound'),
        type: 'system',
        subtype: 'rewind',
      };
      await appendRecords(file, r1);
      resetSessionTranscriptIndexCacheForTest();
      const scans3: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans3.push(e));

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );
      expect(scans3).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // Corrupt sidecar must fail closed to lightweight_scan.
      // 壊れたサイドカーは安全側に失敗し、軽量スキャンに戻らなければならない。
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );
      await fs.writeFile(sidecarPath, '{corrupt', 'utf8');
      resetSessionTranscriptIndexCacheForTest();
      const scans4: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans4.push(e));

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );
      expect(scans4).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // In-place rewrite with different prefix + extra newline on the same inode must fail prefixSha256 check and fall back to lightweight_scan.
      // 同じ inode で先頭部分を変え改行を 1 つ足すインプレース書き換えは、prefixSha256 の検査に失敗して軽量スキャンへ戻らなければならない。
      const prevSize = (await fs.stat(file)).size;
      const rewritten = {
        ...record('u-rewritten', null, 'rewritten prompt'),
        timestamp: '2026-09-01T00:00:00.000Z',
      };
      const rewrittenLine = `${JSON.stringify(rewritten)}\n`;
      // Pad with spaces before the newline at prevSize - 1 so byte prevSize - 1 is STILL '\n', then append another blank line.
      // prevSize - 1 の改行の前に空白を詰めて、prevSize - 1 バイト目が依然 '\n' であるようにし、さらに空行を 1 つ追記する。
      const paddedPrefix =
        rewrittenLine.length < prevSize
          ? `${rewrittenLine}${' '.repeat(prevSize - rewrittenLine.length - 1)}\n`
          : rewrittenLine;
      await fs.writeFile(file, `${paddedPrefix}\n`, 'utf8');
      resetSessionTranscriptIndexCacheForTest();
      const scans5: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans5.push(e));

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        rewritten.timestamp,
      );
      expect(scans5).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // Duplicate UUID aliasing an earlier non-leaf prefix record (dupdemo / adv-c5)
      // must be caught by prefixUuidBloom and fall back to lightweight_scan,
      // returning the first-wins original timestamp rather than the duplicate's.
      //
      // 日本語
      // より前の（葉でない）先頭部分レコードと同じ UUID を持つ重複（dupdemo / adv-c5）は prefixUuidBloom
      // （Bloom フィルター: 「含まれるかもしれない」を高速判定する確率的データ構造）で検出され、軽量スキャンへ戻り、
      // 重複側ではなく「先勝ち」の元のタイムスタンプを返さなければならない。
      const p1 = {
        ...record('dup-u1', null, 'original prompt'),
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      const p2 = {
        ...record('dup-a1', p1.uuid, 'assistant reply'),
        type: 'assistant' as const,
        timestamp: '2026-01-01T00:00:01.000Z',
      };
      const pNonConv: ChatRecord = {
        ...record('dup-meta', p2.uuid, ''),
        type: 'system',
        subtype: 'generated_ui_state',
        message: undefined,
        timestamp: '2026-01-01T00:00:02.000Z',
      };
      await writeRecords([p1, p2, pNonConv]);
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        p1.timestamp,
      );

      const p3 = {
        ...record('dup-u2', p2.uuid, 'intermediate prompt'),
        timestamp: '2026-01-01T00:00:03.000Z',
      };
      const dupOfPrefix = {
        ...record(p1.uuid, p3.uuid, 'forged duplicate of prefix u1'),
        timestamp: '2026-01-01T00:00:10.000Z',
      };
      await appendRecords(file, p3, dupOfPrefix);
      resetSessionTranscriptIndexCacheForTest();
      const scansPrefixDup: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansPrefixDup.push(e),
      );
      const withSidecar = await newReader().getLastUserPromptAt(sessionId);
      expect(withSidecar).toBe(p1.timestamp);
      expect(scansPrefixDup).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);
      // Explicitly verify parity against a cold read with the sidecar deleted.
      // サイドカーを削除した cold 読み取りと結果が一致することも明示的に確認する。
      await fs.rm(sidecarPath, { force: true });
      resetSessionTranscriptIndexCacheForTest();
      const withoutSidecar = await newReader().getLastUserPromptAt(sessionId);
      expect(withSidecar).toBe(withoutSidecar);

      // Duplicate UUID aliasing an earlier non-conversation prefix record must also fall back.
      // より前の会話以外の先頭部分レコードと同じ UUID を持つ重複も、軽量スキャンに戻らなければならない。
      await writeRecords([p1, p2, pNonConv]);
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        p1.timestamp,
      );
      const dupOfNonConv = {
        ...record(pNonConv.uuid, p2.uuid, 'forged duplicate of non-conv'),
        timestamp: '2026-01-01T00:00:20.000Z',
      };
      await appendRecords(file, dupOfNonConv);
      resetSessionTranscriptIndexCacheForTest();
      const scansNonConvDup: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansNonConvDup.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBeUndefined();
      expect(scansNonConvDup).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // Within-tail duplicate UUID (two records in the appended tail sharing a uuid)
      // must also be rejected by the Bloom guard and fall back to lightweight_scan.
      //
      // 日本語
      // 末尾の中での重複 UUID（追記された末尾にある 2 つのレコードが同じ uuid）も Bloom ガードで拒否され、軽量スキャンへ戻らなければならない。
      await writeRecords([p1, p2]);
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        p1.timestamp,
      );
      const tailFirst = {
        ...record('dup-tail', p2.uuid, 'first tail prompt'),
        timestamp: '2026-01-01T00:01:00.000Z',
      };
      const tailSecond = {
        ...record('dup-tail', tailFirst.uuid, 'duplicate tail prompt'),
        timestamp: '2026-01-01T00:02:00.000Z',
      };
      await appendRecords(file, tailFirst, tailSecond);
      resetSessionTranscriptIndexCacheForTest();
      const scansTailDup: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansTailDup.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        tailFirst.timestamp,
      );
      expect(scansTailDup).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // A sidecar without prefixUuidBloom (e.g. from an older writer or saturated filter)
      // must fall back to lightweight_scan on append and heal prefixUuidBloom.
      //
      // 日本語
      // prefixUuidBloom を持たないサイドカー（古い書き込み側や飽和したフィルターによるもの）は、追記時に軽量スキャンへ戻り、
      // prefixUuidBloom を修復しなければならない。
      await writeRecords([p1, p2]);
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        p1.timestamp,
      );
      const rawSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
      delete rawSidecar.prefixUuidBloom;
      await fs.writeFile(sidecarPath, JSON.stringify(rawSidecar), 'utf8');
      const p4 = {
        ...record(
          'u-after-missing-bloom',
          p2.uuid,
          'prompt after legacy sidecar',
        ),
        timestamp: '2026-01-01T00:03:00.000Z',
      };
      await appendRecords(file, p4);
      resetSessionTranscriptIndexCacheForTest();
      const scansNoBloom: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansNoBloom.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        p4.timestamp,
      );
      expect(scansNoBloom).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);
      const healedSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
      expect(healedSidecar.prefixUuidBloom).toBeDefined();
    });

    // 【補足】allowSidecarWrite が false のとき、または他ワークスペースのトランスクリプトでは、サイドカーを決して書かないこと。
    it('never writes a prompt-time sidecar when allowSidecarWrite is false or transcript belongs to a foreign workspace', async () => {
      const u1 = record('u1', null, 'hello');
      const file = await writeRecords([u1]);
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );

      expect(
        await newReader().getLastUserPromptAt(sessionId, 'active', {
          allowSidecarWrite: false,
        }),
      ).toBe(u1.timestamp);
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      resetSessionTranscriptIndexCacheForTest();
      const foreign = { ...record('u2', null, 'foreign'), cwd: '/other/repo' };
      await writeRecords([foreign]);
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        foreign.timestamp,
      );
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // 【補足】唯一の待機者が中断（abort）したら進行中の cold スキャンを早期に止め、複数の共有者がいる場合は
    // 1 人の中断が他の共有者に影響しないことを検証する。
    it('aborts an in-flight cold prompt scan early when the sole waiter aborts, and isolates concurrent sharers', async () => {
      const records = longTurn(20, () => 'payload '.repeat(64));
      await writeRecords(records);

      // Case 1: sole waiter aborts on the first cooperative yield.
      // ケース 1: 唯一の待機者が、最初の協調的な yield の時点で中断する。
      const soleAbort = new AbortController();
      let soleYields = 0;
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        soleYields += 1;
        if (soleYields === 1) {
          soleAbort.abort(new DOMException('client gone', 'AbortError'));
        }
      });

      await expect(
        newReader().getLastUserPromptAt(sessionId, 'active', {
          signal: soleAbort.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(soleYields).toBe(1);

      // A subsequent read recovers cleanly after the aborted slot is cleaned up.
      // 中断されたスロットの後始末が済んだ後、続く読み取りは正常に回復する。
      setSessionTranscriptCooperativeReadBudgetForTest(2 * 1024 * 1024, 10_000);
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        records[0]!.timestamp,
      );

      // Case 2: two concurrent waiters share one cold scan; aborting waiter A keeps the scan alive for waiter B.
      // ケース 2: 2 つの並行待機者が 1 つの cold スキャンを共有する。待機者 A が中断しても、B のためにスキャンは続く。
      resetSessionTranscriptIndexCacheForTest();
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(newReader().getSessionFilePath(sessionId)),
        sessionId,
      );
      await fs.rm(sidecarPath, { force: true });

      const waiterA = new AbortController();
      const waiterB = new AbortController();
      let sharedYields = 0;
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        sharedYields += 1;
        if (sharedYields === 1) {
          waiterA.abort(new DOMException('waiter A cancelled', 'AbortError'));
        }
      });

      const reader = newReader();
      const [resA, resB] = await Promise.allSettled([
        reader.getLastUserPromptAt(sessionId, 'active', {
          signal: waiterA.signal,
        }),
        reader.getLastUserPromptAt(sessionId, 'active', {
          signal: waiterB.signal,
        }),
      ]);
      expect(resA.status).toBe('rejected');
      expect(resB).toEqual({
        status: 'fulfilled',
        value: records[0]!.timestamp,
      });
    });

    // 【補足】ワークスペースをまたいだプロセス全体の同時 cold 構築数を制限し（セマフォ）、
    // 中断されたキュー待ちの待機者はすぐに取り除くことを検証する。
    it('bounds process-wide concurrent cold builds across workspaces and drops aborted queued waiters immediately', async () => {
      setSessionTranscriptMaxConcurrentBuildsForTest(2);

      const sessions: Array<{
        workspace: string;
        sid: string;
        timestamp: string;
      }> = [];
      for (let i = 0; i < 6; i += 1) {
        const ws = path.join(runtimeDir, `ws-gate-${i}`);
        const sid = `11111111-1111-4111-8111-11111111110${i}`;
        const r = new SessionTranscriptReader(ws);
        const filePath = r.getSessionFilePath(sid);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const rec1 = {
          ...record(`u-${i}-1`, null, `prompt ${i}`),
          sessionId: sid,
          cwd: ws,
        };
        const rec2 = {
          ...record(`a-${i}-1`, rec1.uuid, `reply ${i}`),
          sessionId: sid,
          cwd: ws,
        };
        await fs.writeFile(
          filePath,
          `${JSON.stringify(rec1)}\n${JSON.stringify(rec2)}\n`,
          'utf8',
        );
        sessions.push({ workspace: ws, sid, timestamp: rec1.timestamp });
      }

      const scannedFiles = new Set<string>();
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => {
        scannedFiles.add(e.filePath);
      });

      let maxActive = 0;
      let maxQueued = 0;
      let queuedBeforeAbort = -1;
      let queuedImmediatelyAfterAbort = -1;
      let activeImmediatelyAfterAbort = -1;
      let activeAtQueuedReject = -1;
      let queuedAtQueuedReject = -1;
      const queuedAbort = new AbortController();
      let abortedQueued = false;
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        const stats = getSessionTranscriptBuildSemaphoreStatsForTest();
        maxActive = Math.max(maxActive, stats.active);
        maxQueued = Math.max(maxQueued, stats.queued);
        if (!abortedQueued && stats.active === 2 && stats.queued >= 3) {
          abortedQueued = true;
          queuedBeforeAbort = stats.queued;
          queuedAbort.abort(new DOMException('queued abort', 'AbortError'));
          const afterAbort = getSessionTranscriptBuildSemaphoreStatsForTest();
          activeImmediatelyAfterAbort = afterAbort.active;
          queuedImmediatelyAfterAbort = afterAbort.queued;
        }
      });

      const promises = sessions.map((s, idx) => {
        const p = new SessionTranscriptReader(s.workspace).getLastUserPromptAt(
          s.sid,
          'active',
          idx === 5 ? { signal: queuedAbort.signal } : {},
        );
        return idx === 5
          ? p.catch((err) => {
              const stats = getSessionTranscriptBuildSemaphoreStatsForTest();
              activeAtQueuedReject = stats.active;
              queuedAtQueuedReject = stats.queued;
              throw err;
            })
          : p;
      });
      const results = await Promise.allSettled(promises);

      expect(abortedQueued).toBe(true);
      expect(maxActive).toBeLessThanOrEqual(2);
      expect(maxActive).toBe(2);
      expect(maxQueued).toBeGreaterThanOrEqual(1);
      // Aborting queued waiter #5 must synchronously remove it from the
      // semaphore queue (dropping queued by 1 while active stays at 2),
      // killing any mutation that omits TranscriptBuildSemaphore's abort handler.
      //
      // 日本語
      // キューで待っている 5 番目の待機者を中断したら、セマフォのキューから同期的に取り除かれなければならない
      // （active は 2 のまま queued が 1 減る）。これにより TranscriptBuildSemaphore の abort ハンドラーを
      // 省いた変異（mutation）を確実に検出できる。
      expect(activeImmediatelyAfterAbort).toBe(2);
      expect(queuedImmediatelyAfterAbort).toBe(queuedBeforeAbort - 1);
      expect(activeAtQueuedReject).toBe(2);
      expect(queuedAtQueuedReject).toBeGreaterThanOrEqual(1);
      expect(getSessionTranscriptBuildSemaphoreStatsForTest()).toEqual({
        active: 0,
        queued: 0,
      });
      for (let i = 0; i < 5; i += 1) {
        expect(results[i]).toEqual({
          status: 'fulfilled',
          value: sessions[i]!.timestamp,
        });
      }
      expect(results[5]!.status).toBe('rejected');
      expect(
        scannedFiles.has(
          new SessionTranscriptReader(
            sessions[5]!.workspace,
          ).getSessionFilePath(sessions[5]!.sid),
        ),
      ).toBe(false);
    });

    // 【補足】追記時にキャッシュ済み TranscriptIndex を増分拡張し、その結果がフル再構築と一致すること、
    // 凍結した基底カーソルを壊さないこと、巻き戻しや断片も正しく扱うことを検証する。
    it('extends cached TranscriptIndex incrementally on append with full-rebuild parity, preserving frozen base cursors and handling rewinds + fragments', async () => {
      const u1 = record('u1', null, 'turn one');
      const a1 = record('a1', u1.uuid, 'answer one');
      const u2 = record('u2', a1.uuid, 'turn two');
      const a2 = record('a2', u2.uuid, 'answer two');
      const cp1 = {
        ...record('cp1', a2.uuid, ''),
        type: 'system' as const,
        subtype: 'branch_checkpoint',
        message: undefined,
        systemPayload: {
          v: 1,
          startExclusiveRecordUuid: a1.uuid,
          assistantRecordUuid: a2.uuid,
        },
      } as ChatRecord;
      const file = await writeRecords([u1, a1, u2, a2, cp1]);
      const size1 = (await fs.stat(file)).size;

      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      const reader = newReader();
      const page1 = await reader.readPage(sessionId, { limit: 2 });
      expect(buildEvents).toEqual([
        {
          filePath: file,
          mode: 'full',
          startOffset: 0,
          snapshotSize: size1,
        },
      ]);
      const frozenTurnIndex1 = await reader.readTurnIndexPage(sessionId);
      expect(frozenTurnIndex1.turns.map((t) => t.turnId)).toEqual(['u1', 'u2']);

      // 1. Linear append with a new turn + branch checkpoint -> must extend incrementally from size1.
      // 1. 新しいターン + ブランチチェックポイントの線形な追記 -> size1 から増分拡張しなければならない。
      const u3 = record('u3', cp1.uuid, 'turn three');
      const a3 = record('a3', u3.uuid, 'answer three');
      await appendRecords(file, u3, a3);
      const size2 = (await fs.stat(file)).size;

      const page2 = await reader.readPage(sessionId, { limit: 10 });
      expect(buildEvents.at(-1)).toEqual({
        filePath: file,
        mode: 'incremental',
        startOffset: size1,
        snapshotSize: size2,
      });

      // Frozen cursor from S1 must still page S1 cleanly without bleeding into S2 (baseIndex was never mutated).
      // S1 の凍結カーソルは、S2 の内容を混ぜずに S1 をきれいにページングできなければならない（baseIndex は変更されていない）。
      const frozenNext = await readAfter(reader, page1.nextCursorState!, {
        limit: 10,
      });
      expect(frozenNext.records.map((r) => r.uuid)).toEqual([
        'u2',
        'a2',
        'cp1',
      ]);

      // 2. Append a rewind branching back to a1 (dropping u2/u3) + a new turn u4 + a fragment of u1.
      // 2. a1 へ分岐し直す巻き戻し（u2/u3 が外れる）+ 新しいターン u4 + u1 の断片を追記する。
      const u1Frag = {
        ...record('u1', null, ' extra fragment'),
        timestamp: '2026-01-01T00:05:00.000Z',
      };
      const r1: ChatRecord = {
        ...record('r1', a1.uuid, ''),
        type: 'system',
        subtype: 'rewind',
        message: undefined,
      };
      const u4 = record('u4', r1.uuid, 'turn four after rewind');
      const a4 = record('a4', u4.uuid, 'answer four');
      await appendRecords(file, u1Frag, r1, u4, a4);
      const size3 = (await fs.stat(file)).size;

      const incPage3 = await reader.readPage(sessionId, { limit: 10 });
      const incTurns3 = await reader.readTurnIndexPage(sessionId);
      expect(buildEvents.at(-1)).toEqual({
        filePath: file,
        mode: 'incremental',
        startOffset: size2,
        snapshotSize: size3,
      });
      // Stale navigationOrdinal for rewound turn u2 must be cleared in the incremental index.
      // 巻き戻された u2 の古い navigationOrdinal は、増分インデックスで消されなければならない。
      await expect(
        reader.readPage(sessionId, {
          snapshot: incTurns3.snapshot,
          atRecordId: 'u2',
          limit: 2,
        }),
      ).rejects.toBeInstanceOf(InvalidSessionTranscriptTurnAnchorError);
      // Frozen S1 snapshot must still recognize u2 (proving S1 baseIndex was untouched).
      // 凍結した S1 スナップショットは依然 u2 を認識できなければならない（S1 の baseIndex が無変更である証明）。
      const frozenStillHasU2 = await reader.readPage(sessionId, {
        snapshot: frozenTurnIndex1.snapshot,
        atRecordId: 'u2',
        limit: 2,
      });
      expect(frozenStillHasU2.records.map((r) => r.uuid)).toContain('u2');

      // Compare incremental result against a fresh cold full rebuild field-for-field.
      // 増分の結果を、新たな cold フル再構築とフィールド単位で比較する。
      clearSessionTranscriptIndexCacheEntriesForTest();
      const fullPage3 = await reader.readPage(sessionId, { limit: 10 });
      const fullTurns3 = await reader.readTurnIndexPage(sessionId);
      expect(buildEvents.at(-1)).toEqual({
        filePath: file,
        mode: 'full',
        startOffset: 0,
        snapshotSize: size3,
      });
      expect(incPage3.records).toEqual(fullPage3.records);
      expect(incPage3.branchPointsByAssistantUuid).toEqual(
        fullPage3.branchPointsByAssistantUuid,
      );
      expect(incTurns3.turns).toEqual(fullTurns3.turns);
      expect(page2.records.map((r) => r.uuid)).toEqual([
        'u1',
        'a1',
        'u2',
        'a2',
        'cp1',
        'u3',
        'a3',
      ]);
    });

    // 【補足】同じ inode で先頭部分がより長く書き換えられた場合、増分拡張をやめてフル構築に戻ることを検証する。
    it('falls back from incremental extension to full build when prefix bytes are rewritten in place longer on the same inode', async () => {
      const u1 = record('u1', null, 'original turn');
      const file = await writeRecords([u1]);
      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      const reader = newReader();
      await reader.readPage(sessionId, { limit: 10 });
      expect(buildEvents.at(-1)?.mode).toBe('full');

      // Overwrite the SAME file in place (same inode) with different content that is strictly longer.
      // 同じファイルを（同じ inode のまま）インプレースで、厳密により長い別内容に上書きする。
      const uNew1 = record('u-new-1', null, 'rewritten turn one');
      const uNew2 = record('u-new-2', uNew1.uuid, 'rewritten turn two');
      await fs.writeFile(
        file,
        `${JSON.stringify(uNew1)}\n${JSON.stringify(uNew2)}\n`,
        'utf8',
      );

      const page = await reader.readPage(sessionId, { limit: 10 });
      expect(buildEvents.at(-1)?.mode).toBe('full');
      expect(buildEvents.at(-1)?.startOffset).toBe(0);
      expect(page.records.map((r) => r.uuid)).toEqual(['u-new-1', 'u-new-2']);
    });

    // 【補足】ChatRecordingService による書き込み・巻き戻し・アーカイブ・アーカイブ解除・削除を通して、
    // プロンプト時刻サイドカーが正しく維持・移動・削除されることを検証する。
    it('maintains prompt-time sidecar through ChatRecordingService write, rewind, archive, unarchive, and removal', async () => {
      const config = {
        storage: new Storage(workspaceDir),
        getTargetDir: () => workspaceDir,
        getSessionId: () => sessionId,
        getProjectRoot: () => workspaceDir,
        getCliVersion: () => 'test',
        getModel: () => 'test',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getResumedSessionData: () => undefined,
      } as unknown as Config;
      const recorder = new ChatRecordingService(config, undefined, false);
      recorder.recordUserMessage([{ text: 'recorded prompt' }]);
      await recorder.flush();

      const activeFile = newReader().getSessionFilePath(sessionId, 'active');
      const activeSidecar = sessionPromptTimeSidecarPath(
        path.dirname(activeFile),
        sessionId,
      );
      await expect(fs.stat(activeSidecar)).resolves.toBeDefined();

      // Cold reader immediately hits sidecar_exact without scanning JSONL.
      // cold なリーダーは JSONL を走査せず、すぐに sidecar_exact でヒットする。
      resetSessionTranscriptIndexCacheForTest();
      const scans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans.push(e));
      const ts = await newReader().getLastUserPromptAt(sessionId);
      expect(ts).toBeDefined();
      expect(scans).toEqual([
        expect.objectContaining({
          filePath: activeFile,
          mode: 'sidecar_exact',
        }),
      ]);

      // Rewind removes the sidecar so readers recompute from the active branch.
      // 巻き戻しでサイドカーが削除されるので、リーダーはアクティブなブランチから再計算する。
      recorder.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'answer' }],
      });
      await recorder.flush();
      recorder.rewindRecording(1, { truncatedCount: 1 });
      await recorder.flush();
      await expect(fs.stat(activeSidecar)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Recording another prompt writes a fresh sidecar.
      // 別のプロンプトを記録すると、新しいサイドカーが書かれる。
      recorder.recordUserMessage([{ text: 'after rewind prompt' }]);
      await recorder.flush();
      await expect(fs.stat(activeSidecar)).resolves.toBeDefined();
      resetSessionTranscriptIndexCacheForTest();
      const postRewindTs = await newReader().getLastUserPromptAt(sessionId);
      expect(postRewindTs).toBeDefined();

      // Archive moves the sidecar into archive/ so archived reads also hit sidecar_exact.
      // アーカイブするとサイドカーも archive/ へ移動するので、アーカイブ側の読み取りも sidecar_exact でヒットする。
      const service = svc();
      expect((await service.archiveSessions([sessionId])).errors).toEqual([]);
      const archivedFile = newReader().getSessionFilePath(
        sessionId,
        'archived',
      );
      const archivedSidecar = sessionPromptTimeSidecarPath(
        path.dirname(archivedFile),
        sessionId,
      );
      await expect(fs.stat(activeSidecar)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fs.stat(archivedSidecar)).resolves.toBeDefined();

      resetSessionTranscriptIndexCacheForTest();
      const archivedScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        archivedScans.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId, 'archived')).toBe(
        postRewindTs,
      );
      expect(archivedScans).toEqual([
        expect.objectContaining({
          filePath: archivedFile,
          mode: 'sidecar_exact',
        }),
      ]);

      // Unarchive moves the sidecar back to active/, and removeSessions cleans it up.
      // アーカイブ解除でサイドカーは active/ に戻り、removeSessions で片付けられる。
      expect((await service.unarchiveSessions([sessionId])).errors).toEqual([]);
      await expect(fs.stat(activeSidecar)).resolves.toBeDefined();
      await expect(fs.stat(archivedSidecar)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await service.removeSessions([sessionId])).errors).toEqual([]);
      await expect(fs.stat(activeSidecar)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // 【補足】キュー待ちの readPage / readTurnIndexPage の待機者を、実行中の構築が終わる前に即座にキャンセルでき、
    // 共有されたページ構築ではキャンセルが他の共有者に波及しないことを検証する。
    it('cancels queued readPage and readTurnIndexPage waiters immediately before the active build completes and isolates shared page builds', async () => {
      setSessionTranscriptMaxConcurrentBuildsForTest(1);

      const makeWs = async (idx: number, count: number) => {
        const ws = path.join(runtimeDir, `ws-page-abort-${idx}`);
        const sid = `22222222-2222-4222-8222-22222222220${idx}`;
        const reader = new SessionTranscriptReader(ws);
        const filePath = reader.getSessionFilePath(sid);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const recs = longTurn(count, () => `payload-${idx} `.repeat(48)).map(
          (r) => ({ ...r, sessionId: sid, cwd: ws }),
        );
        await fs.writeFile(
          filePath,
          `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`,
          'utf8',
        );
        return { ws, sid, reader, filePath, recs };
      };

      const s1 = await makeWs(1, 20);
      const s2 = await makeWs(2, 6);
      const s3 = await makeWs(3, 6);

      const builtFiles: string[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) =>
        builtFiles.push(e.filePath),
      );

      let firstCompleted = false;
      let queuedPageRejectedWhileFirstRunning = false;
      let queuedTurnRejectedWhileFirstRunning = false;
      let activeAtQueuedPageReject = -1;
      let activeAtQueuedTurnReject = -1;
      const queuedPageAbort = new AbortController();
      const queuedTurnAbort = new AbortController();
      let abortedQueued = false;

      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        const stats = getSessionTranscriptBuildSemaphoreStatsForTest();
        if (!abortedQueued && stats.active === 1 && stats.queued === 2) {
          abortedQueued = true;
          queuedPageAbort.abort(new DOMException('page aborted', 'AbortError'));
          queuedTurnAbort.abort(new DOMException('turn aborted', 'AbortError'));
        }
      });

      const p1 = s1.reader.readPage(s1.sid, { limit: 5 }).then((res) => {
        firstCompleted = true;
        return res;
      });
      const p2 = s2.reader
        .readPage(s2.sid, { limit: 5, signal: queuedPageAbort.signal })
        .catch((err) => {
          queuedPageRejectedWhileFirstRunning = !firstCompleted;
          activeAtQueuedPageReject =
            getSessionTranscriptBuildSemaphoreStatsForTest().active;
          throw err;
        });
      const p3 = s3.reader
        .readTurnIndexPage(s3.sid, {
          limit: 5,
          signal: queuedTurnAbort.signal,
        })
        .catch((err) => {
          queuedTurnRejectedWhileFirstRunning = !firstCompleted;
          activeAtQueuedTurnReject =
            getSessionTranscriptBuildSemaphoreStatsForTest().active;
          throw err;
        });

      const [r1, r2, r3] = await Promise.allSettled([p1, p2, p3]);
      expect(abortedQueued).toBe(true);
      expect(r1.status).toBe('fulfilled');
      expect(r2.status).toBe('rejected');
      expect(r3.status).toBe('rejected');
      expect(queuedPageRejectedWhileFirstRunning).toBe(true);
      expect(queuedTurnRejectedWhileFirstRunning).toBe(true);
      // Both queued waiters must reject while slot #1 is STILL held (active === 1),
      // not merely inside drain() after slot #1 releases (active === 0).
      //
      // 日本語
      // キュー待ちの 2 つの待機者は、スロット 1 がまだ保持されている間（active === 1）に reject されなければならない。
      // スロット 1 が解放された後の drain() の中（active === 0）で初めて reject されるのでは不十分。
      expect(activeAtQueuedPageReject).toBe(1);
      expect(activeAtQueuedTurnReject).toBe(1);
      expect(builtFiles).toEqual([s1.filePath]);
      expect(getSessionTranscriptBuildSemaphoreStatsForTest()).toEqual({
        active: 0,
        queued: 0,
      });

      // In-flight sole abort stops readPage early and cleans cache; two sharers isolate cancellation.
      // 実行中の唯一の待機者が中断すると readPage は早期に止まりキャッシュも片付く。2 つの共有者ではキャンセルが互いに隔離される。
      resetSessionTranscriptIndexCacheForTest();
      const soleAbort = new AbortController();
      let soleYields = 0;
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        soleYields += 1;
        if (soleYields === 1) {
          soleAbort.abort(new DOMException('sole page gone', 'AbortError'));
        }
      });
      await expect(
        s1.reader.readPage(s1.sid, { limit: 5, signal: soleAbort.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(soleYields).toBe(1);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

      const waiterA = new AbortController();
      const waiterB = new AbortController();
      let sharedYields = 0;
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
        sharedYields += 1;
        if (sharedYields === 1) {
          waiterA.abort(new DOMException('sharer A gone', 'AbortError'));
        }
      });
      const [resA, resB] = await Promise.allSettled([
        s1.reader.readPage(s1.sid, { limit: 5, signal: waiterA.signal }),
        s1.reader.readPage(s1.sid, { limit: 5, signal: waiterB.signal }),
      ]);
      expect(resA.status).toBe('rejected');
      expect(resB.status).toBe('fulfilled');
      if (resB.status === 'fulfilled') {
        expect(resB.value.records.length).toBe(5);
      }
    });

    // 【補足】末尾 64 バイトを保ったままの同じ長さの先頭部分書き換えを、増分の密インデックス経路と
    // プロンプト時刻の末尾経路の両方で検出することを検証する（末尾だけの比較では見逃すケース）。
    it('detects equal-length in-place prefix rewrites that preserve the last 64 bytes on both incremental dense-index and prompt-time tail paths', async () => {
      // 1. Dense-index path: rewrite u1 -> u9 equal-length while keeping the
      // last 64 bytes of a1 identical, then append a2. Latest readPage &
      // readTurnIndexPage (no cursor/snapshot) must fall back to full build
      // and return [u9, a1, a2] / [u9] rather than throwing Unavailable.
      //
      // 日本語
      // 1. 密インデックスの経路: a1 の末尾 64 バイトを同一に保ったまま u1 -> u9 に同じ長さで書き換え、a2 を追記する。
      // 最新の readPage と readTurnIndexPage（カーソル/スナップショットなし）はフル構築に戻り、
      // Unavailable を投げるのではなく [u9, a1, a2] / [u9] を返さなければならない。
      const u1 = {
        ...record('u1', null, 'first prompt'),
        timestamp: '2026-01-01T00:00:01.000Z',
      };
      const a1 = {
        ...record('a1', u1.uuid, `assistant response tail ${'x'.repeat(120)}`),
        type: 'assistant' as const,
        timestamp: '2026-01-01T00:00:02.000Z',
      };
      const file = await writeRecords([u1, a1]);
      const originalRaw = await fs.readFile(file, 'utf8');

      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      const reader = newReader();
      const firstPage = await reader.readPage(sessionId, { limit: 10 });
      expect(firstPage.records.map((r) => r.uuid)).toEqual(['u1', 'a1']);
      expect(buildEvents.at(-1)?.mode).toBe('full');

      const u9 = { ...u1, uuid: 'u9' };
      const a1Rewritten = { ...a1, parentUuid: 'u9' };
      const a2 = {
        ...record('a2', a1.uuid, 'appended assistant turn'),
        type: 'assistant' as const,
        timestamp: '2026-01-01T00:00:03.000Z',
      };
      const rewrittenPrefix = `${JSON.stringify(u9)}\n${JSON.stringify(a1Rewritten)}\n`;
      // Confirm the equal-length rewrite preserved the exact last 64 bytes of the old prefix.
      // 同じ長さの書き換えで、古い先頭部分の末尾 64 バイトが正確に保たれていることを確認する。
      expect(rewrittenPrefix.length).toBe(originalRaw.length);
      expect(rewrittenPrefix.slice(-64)).toBe(originalRaw.slice(-64));
      await fs.writeFile(
        file,
        `${rewrittenPrefix}${JSON.stringify(a2)}\n`,
        'utf8',
      );

      const latestPage = await reader.readPage(sessionId, { limit: 10 });
      const latestTurns = await reader.readTurnIndexPage(sessionId);
      expect(buildEvents.at(-1)?.mode).toBe('full');
      expect(buildEvents.at(-1)?.startOffset).toBe(0);
      expect(latestPage.records.map((r) => r.uuid)).toEqual(['u9', 'a1', 'a2']);
      expect(latestTurns.turns.map((t) => t.turnId)).toEqual(['u9']);

      // 2. Prompt-time sidecar path: edit early user timestamp equal-length
      // (00:00:01Z -> 00:00:09Z) preserving the last 64 bytes of a1, then
      // append a2. Must fall back to lightweight_scan and return 00:00:09Z.
      //
      // 日本語
      // 2. プロンプト時刻サイドカーの経路: 先頭付近のユーザータイムスタンプを同じ長さで編集し（00:00:01Z -> 00:00:09Z）、
      // a1 の末尾 64 バイトを保ったまま a2 を追記する。軽量スキャンに戻り 00:00:09Z を返さなければならない。
      resetSessionTranscriptIndexCacheForTest();
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );
      await fs.rm(sidecarPath, { force: true });
      await writeRecords([u1, a1]);
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        '2026-01-01T00:00:01.000Z',
      );
      const u1Edited = { ...u1, timestamp: '2026-01-01T00:00:09.000Z' };
      const editedPrefix = `${JSON.stringify(u1Edited)}\n${JSON.stringify(a1)}\n`;
      expect(editedPrefix.length).toBe(originalRaw.length);
      expect(editedPrefix.slice(-64)).toBe(originalRaw.slice(-64));
      await fs.writeFile(
        file,
        `${editedPrefix}${JSON.stringify(a2)}\n`,
        'utf8',
      );

      resetSessionTranscriptIndexCacheForTest();
      const scans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans.push(e));
      const withSidecar = await newReader().getLastUserPromptAt(sessionId);
      expect(withSidecar).toBe('2026-01-01T00:00:09.000Z');
      expect(scans).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      await fs.rm(sidecarPath, { force: true });
      resetSessionTranscriptIndexCacheForTest();
      const coldWithoutSidecar =
        await newReader().getLastUserPromptAt(sessionId);
      expect(withSidecar).toBe(coldWithoutSidecar);
    });

    // 【補足】追記された最初のレコードで線形拡張が無効になったら、末尾読み取りの ReadStream を即座に閉じること
    // （残りの数 MiB を無駄に読まない）を検証する。
    it('closes the tail ReadStream immediately when the first appended record invalidates linear extension', async () => {
      const u1 = {
        ...record('u1', null, 'initial prompt'),
        timestamp: '2026-01-01T00:00:01.000Z',
      };
      const a1 = {
        ...record('a1', u1.uuid, 'initial answer'),
        type: 'assistant' as const,
        timestamp: '2026-01-01T00:00:02.000Z',
      };
      const file = await writeRecords([u1, a1]);
      const prefixSize = (await fs.stat(file)).size;

      // Warm sidecar at the small prefix.
      // 小さな先頭部分の時点でサイドカーを温めておく。
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );

      // Append a rewind as the VERY FIRST record after the prefix, followed by
      // ~3 MiB of assistant records.
      //
      // 日本語
      // 先頭部分の直後の「最初の」レコードとして巻き戻しを追記し、その後に約 3 MiB の assistant レコードを続ける。
      const rewindRec: ChatRecord = {
        ...record('r1', u1.uuid, ''),
        type: 'system',
        subtype: 'rewind',
        message: undefined,
      };
      const tailRecords: ChatRecord[] = [rewindRec];
      let prevUuid = rewindRec.uuid;
      const bigBody = 'z'.repeat(8 * 1024);
      for (let i = 0; i < 384; i += 1) {
        const aRec: ChatRecord = {
          ...record(`a-bulk-${i}`, prevUuid, bigBody),
          type: 'assistant',
        };
        tailRecords.push(aRec);
        prevUuid = aRec.uuid;
      }
      await appendRecords(file, ...tailRecords);
      const totalSize = (await fs.stat(file)).size;
      expect(totalSize - prefixSize).toBeGreaterThan(2 * 1024 * 1024);

      resetSessionTranscriptIndexCacheForTest();
      const streamEvents: TranscriptReadStreamBytesEvent[] = [];
      const scanEvents: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptReadStreamBytesHookForTest((e) =>
        streamEvents.push(e),
      );
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scanEvents.push(e),
      );

      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );
      expect(scanEvents).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      const tailStream = streamEvents.find(
        (e) => e.filePath === file && e.startOffset === prefixSize,
      );
      const fullStream = streamEvents.find(
        (e) => e.filePath === file && e.startOffset === 0,
      );
      expect(tailStream).toBeDefined();
      expect(fullStream).toBeDefined();
      // Tail stream must stop within at most 2 chunks (~128 KiB), NOT read the ~3 MiB tail to EOF.
      // 末尾ストリームは最大 2 チャンク（約 128 KiB）以内で止まらなければならず、約 3 MiB の末尾を EOF まで読んではならない。
      expect(tailStream!.bytesRead).toBeLessThanOrEqual(128 * 1024);
      expect(fullStream!.bytesRead).toBe(totalSize);
    });

    // 【補足】プロジェクトが所有する worktree（git worktree）のセッションではサイドカーを永続化・再利用し、
    // 他リポジトリの worktree は拒否し、allowSidecarWrite=false を守ることを検証する。
    it('persists and reuses prompt-time sidecar for project-owned worktree sessions while rejecting foreign worktrees and honoring allowSidecarWrite=false', async () => {
      const worktreeCwd = path.join(
        workspaceDir,
        '.qwen',
        'worktrees',
        'task-wt',
      );
      await fs.mkdir(worktreeCwd, { recursive: true });
      const wtPrompt = {
        ...record('u-wt', null, 'worktree prompt'),
        cwd: worktreeCwd,
        timestamp: '2026-02-01T10:00:00.000Z',
      };
      const file = await writeRecords([wtPrompt]);
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );

      // 1. allowSidecarWrite=false must never write a sidecar even for an owned worktree.
      // 1. allowSidecarWrite=false なら、所有する worktree であってもサイドカーを書いてはならない。
      expect(
        await svc().getLastUserPromptAt(sessionId, 'active', {
          allowSidecarWrite: false,
        }),
      ).toBe(wtPrompt.timestamp);
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // 2. Direct reader without validateFirstRecord keeps strict cwd === workspaceCwd.
      // 2. validateFirstRecord なしの直接リーダーは、cwd === workspaceCwd の厳密な一致を維持する。
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        wtPrompt.timestamp,
      );
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // 3. Trusted SessionService cold read validates project ownership via validateFirstRecord,
      // writes sidecar, and hits sidecar_exact after restart.
      //
      // 日本語
      // 3. 信頼された SessionService の cold 読み取りは validateFirstRecord でプロジェクト所有を検証し、
      // サイドカーを書き、再起動後は sidecar_exact でヒットする。
      resetSessionTranscriptIndexCacheForTest();
      const scans1: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans1.push(e));
      expect(await svc().getLastUserPromptAt(sessionId)).toBe(
        wtPrompt.timestamp,
      );
      expect(scans1).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);
      await expect(fs.stat(sidecarPath)).resolves.toBeDefined();

      resetSessionTranscriptIndexCacheForTest();
      const scans2: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans2.push(e));
      expect(await svc().getLastUserPromptAt(sessionId)).toBe(
        wtPrompt.timestamp,
      );
      expect(scans2).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'sidecar_exact',
        }),
      ]);

      // 4. Foreign-repo worktree must be rejected and never persist a sidecar.
      // 4. 他リポジトリの worktree は拒否され、サイドカーを決して永続化してはならない。
      await fs.rm(sidecarPath, { force: true });
      resetSessionTranscriptIndexCacheForTest();
      const foreignWorktreeCwd = path.join(
        runtimeDir,
        'other-repo',
        '.qwen',
        'worktrees',
        'task-wt',
      );
      await fs.mkdir(foreignWorktreeCwd, { recursive: true });
      await writeRecords([{ ...wtPrompt, cwd: foreignWorktreeCwd }]);
      expect(await svc().getLastUserPromptAt(sessionId)).toBeUndefined();
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // 【補足】サイドカーの永続化に失敗しても、ChatRecordingService（会話の記録）は正常に動き続けることを検証する。
    it('keeps ChatRecordingService healthy when prompt-time sidecar persistence fails', async () => {
      const activeFile = newReader().getSessionFilePath(sessionId, 'active');
      const activeSidecar = sessionPromptTimeSidecarPath(
        path.dirname(activeFile),
        sessionId,
      );
      // Place a non-empty directory at the sidecar path so atomic rename fails.
      // アトミックな rename が失敗するよう、サイドカーのパスに空でないディレクトリを置く。
      await fs.mkdir(activeSidecar, { recursive: true });
      await fs.writeFile(path.join(activeSidecar, 'blocker'), 'x', 'utf8');

      const config = {
        storage: new Storage(workspaceDir),
        getTargetDir: () => workspaceDir,
        getSessionId: () => sessionId,
        getProjectRoot: () => workspaceDir,
        getCliVersion: () => 'test',
        getModel: () => 'test',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getResumedSessionData: () => undefined,
      } as unknown as Config;
      const recorder = new ChatRecordingService(config, undefined, false);
      recorder.recordUserMessage([
        { text: 'first prompt despite sidecar error' },
      ]);
      await recorder.flush();
      recorder.recordUserMessage([
        { text: 'second prompt must still persist' },
      ]);
      await recorder.flush();

      const lines = (await fs.readFile(activeFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(lines.filter((r) => r.type === 'user')).toHaveLength(2);
    });

    // 【補足】2048 件超のセッションを再開しても検証済みサイドカーの Bloom と prefixSha256 を引き継ぎ、
    // Bloom が飽和したら拡張し、巻き戻しでも Bloom を保つことを検証する（R1-1 と R1-6 はレビュー指摘の番号）。
    it('carries forward verified sidecar bloom + prefixSha256 across resumed >2048-record sessions, resizes on saturation, and preserves bloom across rewind (R1-1 & R1-6)', async () => {
      // Build a >2048-record persisted transcript and self-heal its sidecar.
      // 2048 件超の永続化トランスクリプトを作り、そのサイドカーを自己修復させる。
      const initialRecords: ChatRecord[] = [];
      let prev: string | null = null;
      for (let i = 0; i < 2100; i += 1) {
        const rec: ChatRecord = {
          ...record(
            i === 0 ? 'u-init-0' : `a-init-${i}`,
            prev,
            i === 0 ? 'initial prompt' : `reply ${i}`,
          ),
          type: i === 0 ? 'user' : 'assistant',
          timestamp: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        };
        initialRecords.push(rec);
        prev = rec.uuid;
      }
      const file = await writeRecords(initialRecords);
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        initialRecords[0]!.timestamp,
      );
      const healed = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
      expect(healed.prefixUuidBloom?.count).toBe(2100);
      expect(healed.prefixSha256).toHaveLength(64);

      // Resume the >2048-record session through ChatRecordingService and write a new prompt.
      // 2048 件超のセッションを ChatRecordingService で再開し、新しいプロンプトを書く。
      const resumedConfig = {
        storage: new Storage(workspaceDir),
        getTargetDir: () => workspaceDir,
        getSessionId: () => sessionId,
        getProjectRoot: () => workspaceDir,
        getCliVersion: () => 'test',
        getModel: () => 'test',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getResumedSessionData: () => ({
          conversation: {
            sessionId,
            projectHash: 'test',
            startTime: initialRecords[0]!.timestamp,
            lastUpdated: initialRecords.at(-1)!.timestamp,
            messages: initialRecords,
          },
          filePath: file,
          lastRecordUuid: prev,
        }),
      } as unknown as Config;
      const resumedRecorder = new ChatRecordingService(
        resumedConfig,
        undefined,
        false,
      );
      resumedRecorder.recordUserMessage([{ text: 'resumed prompt #2101' }]);
      await resumedRecorder.flush();

      const readLastRecordedUserTimestamp = async (
        transcriptPath: string,
      ): Promise<string> => {
        const lines = (await fs.readFile(transcriptPath, 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as ChatRecord);
        const lastUser = [...lines]
          .reverse()
          .find((rec) => rec.type === 'user');
        expect(lastUser?.timestamp).toBeDefined();
        return lastUser!.timestamp;
      };
      const resumedPromptTs = await readLastRecordedUserTimestamp(file);
      const afterResumeSidecar = JSON.parse(
        await fs.readFile(sidecarPath, 'utf8'),
      );
      expect(afterResumeSidecar.lastUserPromptAt).toBe(resumedPromptTs);
      expect(afterResumeSidecar.prefixUuidBloom?.count).toBe(2101);
      expect(afterResumeSidecar.prefixSha256).toHaveLength(64);
      const sizeAfterPrompt = (await fs.stat(file)).size;

      // Append an assistant record and clear memory -> MUST hit sidecar_tail at sizeAfterPrompt (not lightweight_scan@0).
      // assistant レコードを追記してメモリを消す -> sizeAfterPrompt で sidecar_tail にヒットしなければならない（lightweight_scan@0 ではなく）。
      resumedRecorder.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'resumed answer' }],
      });
      await resumedRecorder.flush();
      resetSessionTranscriptIndexCacheForTest();
      const tailScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        tailScans.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        resumedPromptTs,
      );
      expect(tailScans).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'sidecar_tail',
          startOffset: sizeAfterPrompt,
        }),
      ]);

      // R1-6: Rewind followed by a new prompt keeps the bloom + hash alive so the next append still uses sidecar_tail.
      // R1-6: 巻き戻しの後に新しいプロンプトを書いても Bloom とハッシュが維持されるので、次の追記も sidecar_tail を使う。
      resumedRecorder.rewindRecording(1, { truncatedCount: 1 });
      await resumedRecorder.flush();
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      resumedRecorder.recordUserMessage([{ text: 'post-rewind prompt' }]);
      await resumedRecorder.flush();
      const postRewindPromptTs = await readLastRecordedUserTimestamp(file);
      const postRewindSidecar = JSON.parse(
        await fs.readFile(sidecarPath, 'utf8'),
      );
      expect(postRewindSidecar.lastUserPromptAt).toBe(postRewindPromptTs);
      expect(postRewindSidecar.prefixUuidBloom).toBeDefined();
      expect(postRewindSidecar.prefixSha256).toHaveLength(64);
      const sizePostRewindPrompt = (await fs.stat(file)).size;

      resumedRecorder.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'post-rewind answer' }],
      });
      await resumedRecorder.flush();
      resetSessionTranscriptIndexCacheForTest();
      const postRewindScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        postRewindScans.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        postRewindPromptTs,
      );
      expect(postRewindScans).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'sidecar_tail',
          startOffset: sizePostRewindPrompt,
        }),
      ]);

      // N1 / M8: Saturated 256 B Bloom (count >= buffer.length) on a 300-record
      // resumed session must resize (256 B -> 1024 B, count 301) and keep sidecar_tail.
      //
      // 日本語
      // N1 / M8: 300 件の再開セッションで飽和した 256 B の Bloom（count >= buffer.length）は拡張され
      // （256 B -> 1024 B、count 301）、sidecar_tail を維持しなければならない。
      const satSid = '770e8400-e29b-41d4-a716-446655440001';
      const satFile = newReader().getSessionFilePath(satSid);
      await fs.mkdir(path.dirname(satFile), { recursive: true });
      const satRecords: ChatRecord[] = [];
      let satPrev: string | null = null;
      for (let i = 0; i < 300; i += 1) {
        const rec: ChatRecord = {
          ...record(
            i === 0 ? 'u-sat-0' : `a-sat-${i}`,
            satPrev,
            i === 0 ? 'sat prompt' : `sat reply ${i}`,
          ),
          sessionId: satSid,
          type: i === 0 ? 'user' : 'assistant',
        };
        satRecords.push(rec);
        satPrev = rec.uuid;
      }
      await fs.writeFile(
        satFile,
        `${satRecords.map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      const satSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(satFile),
        satSid,
      );
      expect(await newReader().getLastUserPromptAt(satSid)).toBe(
        satRecords[0]!.timestamp,
      );
      // Craft an exact-identity sidecar whose 256 B Bloom is already saturated (count = 300 >= 256).
      // 256 B の Bloom がすでに飽和している（count = 300 >= 256）、同一性が完全一致するサイドカーを作る。
      const satSidecarRaw = JSON.parse(
        await fs.readFile(satSidecarPath, 'utf8'),
      );
      satSidecarRaw.prefixUuidBloom = {
        bits: Buffer.alloc(256, 0xff).toString('base64'),
        hashes: 7,
        count: 300,
      };
      await fs.writeFile(satSidecarPath, JSON.stringify(satSidecarRaw), 'utf8');

      const satRecorder = new ChatRecordingService(
        {
          storage: new Storage(workspaceDir),
          getTargetDir: () => workspaceDir,
          getSessionId: () => satSid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => ({
            conversation: {
              sessionId: satSid,
              projectHash: 'test',
              startTime: satRecords[0]!.timestamp,
              lastUpdated: satRecords.at(-1)!.timestamp,
              messages: satRecords,
            },
            filePath: satFile,
            lastRecordUuid: satPrev,
          }),
        } as unknown as Config,
        undefined,
        false,
      );
      satRecorder.recordUserMessage([
        { text: 'prompt triggering bloom resize' },
      ]);
      await satRecorder.flush();
      const satPromptTs = await readLastRecordedUserTimestamp(satFile);
      const resizedSidecar = JSON.parse(
        await fs.readFile(satSidecarPath, 'utf8'),
      );
      expect(resizedSidecar.lastUserPromptAt).toBe(satPromptTs);
      expect(resizedSidecar.prefixUuidBloom).toBeDefined();
      expect(
        Buffer.from(resizedSidecar.prefixUuidBloom.bits, 'base64').length,
      ).toBe(1024);
      expect(resizedSidecar.prefixUuidBloom.count).toBe(301);
      const satSizeAfterPrompt = (await fs.stat(satFile)).size;

      satRecorder.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'after resize reply' }],
      });
      await satRecorder.flush();
      resetSessionTranscriptIndexCacheForTest();
      const satTailScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        satTailScans.push(e),
      );
      expect(await newReader().getLastUserPromptAt(satSid)).toBe(satPromptTs);
      expect(satTailScans).toEqual([
        expect.objectContaining({
          filePath: satFile,
          mode: 'sidecar_tail',
          startOffset: satSizeAfterPrompt,
        }),
      ]);

      // N3 / M11: Writer-side adoption must refuse a same-identity/size/mtime
      // sidecar whose prefixSha256 does not match the actual file bytes.
      //
      // 日本語
      // N3 / M11: 書き込み側の取り込み（adoption）は、同一性・サイズ・mtime が同じでも、prefixSha256 が
      // 実際のファイル内容と一致しないサイドカーを拒否しなければならない。
      const badHashSid = '770e8400-e29b-41d4-a716-446655440002';
      const badHashFile = newReader().getSessionFilePath(badHashSid);
      const bhU1 = {
        ...record('u-bh-1', null, 'bh prompt'),
        sessionId: badHashSid,
      };
      const bhA1 = {
        ...record('a-bh-1', bhU1.uuid, 'bh reply'),
        sessionId: badHashSid,
        type: 'assistant' as const,
      };
      await fs.writeFile(
        badHashFile,
        `${JSON.stringify(bhU1)}\n${JSON.stringify(bhA1)}\n`,
        'utf8',
      );
      const bhSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(badHashFile),
        badHashSid,
      );
      expect(await newReader().getLastUserPromptAt(badHashSid)).toBe(
        bhU1.timestamp,
      );
      const bhSidecarRaw = JSON.parse(await fs.readFile(bhSidecarPath, 'utf8'));
      const mismatchedHash =
        bhSidecarRaw.prefixSha256 === '0'.repeat(64)
          ? '1'.repeat(64)
          : '0'.repeat(64);
      bhSidecarRaw.prefixSha256 = mismatchedHash;
      await fs.writeFile(bhSidecarPath, JSON.stringify(bhSidecarRaw), 'utf8');

      const bhRecorder = new ChatRecordingService(
        {
          storage: new Storage(workspaceDir),
          getTargetDir: () => workspaceDir,
          getSessionId: () => badHashSid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => ({
            conversation: {
              sessionId: badHashSid,
              projectHash: 'test',
              startTime: bhU1.timestamp,
              lastUpdated: bhA1.timestamp,
              messages: [bhU1, bhA1],
            },
            filePath: badHashFile,
            lastRecordUuid: bhA1.uuid,
          }),
        } as unknown as Config,
        undefined,
        false,
      );
      bhRecorder.recordUserMessage([{ text: 'prompt after mismatched hash' }]);
      await bhRecorder.flush();
      const bhAfterSidecar = JSON.parse(
        await fs.readFile(bhSidecarPath, 'utf8'),
      );
      // Adoption was refused, so neither stale Bloom nor mismatched prefixSha256 was carried forward.
      // 取り込みは拒否されたので、古い Bloom も一致しない prefixSha256 も引き継がれていない。
      expect(bhAfterSidecar.prefixUuidBloom).toBeUndefined();
      expect(bhAfterSidecar.prefixSha256).toBeUndefined();
    });

    // 【補足】custom_title / session_source のメタデータによる再アンカー、会話以外の末尾レコード、末尾件数の上限、
    // prefixSha256 の欠落、他セッションの末尾レコードを、それぞれ正しく扱うことを検証する（R1-2, R1-11, R1-15）。
    it('handles custom_title and session_source metadata re-anchors, non-conversation tail records, tail cap, missing prefixSha256, and foreign tail records cleanly (R1-2, R1-11, R1-15)', async () => {
      const u1 = {
        ...record('u-meta-1', null, 'first question'),
        timestamp: '2026-01-01T00:00:01.000Z',
      };
      const a1 = {
        ...record('a-meta-1', u1.uuid, 'first answer'),
        type: 'assistant' as const,
        timestamp: '2026-01-01T00:00:02.000Z',
      };
      const file = await writeRecords([u1, a1]);
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u1.timestamp,
      );
      const size1 = (await fs.stat(file)).size;

      // R1-15 + R1-11: custom_title re-anchor, session_source re-anchor, and non-conversation
      // generated_ui_state chained in tail before next prompt must take sidecar_tail.
      //
      // 日本語
      // R1-15 + R1-11: 次のプロンプトの前に末尾へ連なる custom_title の再アンカー、session_source の再アンカー、
      // 会話以外の generated_ui_state は sidecar_tail を通らなければならない。
      const titleAnchor: ChatRecord = {
        ...record('sys-title-1', a1.uuid, ''),
        type: 'system',
        subtype: 'custom_title',
        message: undefined,
      };
      const sourceAnchor: ChatRecord = {
        ...record('sys-source-1', a1.uuid, ''),
        type: 'system',
        subtype: 'session_source',
        message: undefined,
      };
      const uiState: ChatRecord = {
        ...record('sys-ui-1', a1.uuid, ''),
        type: 'system',
        subtype: 'generated_ui_state',
        message: undefined,
      };
      const u2 = {
        ...record('u-meta-2', a1.uuid, 'second question'),
        timestamp: '2026-01-01T00:00:05.000Z',
      };
      await appendRecords(file, titleAnchor, sourceAnchor, uiState, u2);
      resetSessionTranscriptIndexCacheForTest();
      const scans1: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans1.push(e));
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u2.timestamp,
      );
      expect(scans1).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'sidecar_tail',
          startOffset: size1,
        }),
      ]);

      // N2 / M9: Cold scan of a transcript whose trailing record is a custom_title
      // re-anchor must walk sidecar.leafUuid back to the active conversation tail (a1)
      // so the next prompt anchored on a1 takes sidecar_tail (and does not point at
      // an abandoned branch leaf when a metadata re-anchor jumps back).
      //
      // 日本語
      // N2 / M9: 末尾レコードが custom_title の再アンカーであるトランスクリプトの cold スキャンでは、sidecar.leafUuid を
      // アクティブな会話の末尾（a1）まで戻さなければならない。そうすれば a1 にアンカーした次のプロンプトが sidecar_tail を
      // 通る（メタデータの再アンカーが戻り飛びしたとき、捨てられた枝の葉を指さない）。
      const wbSid = '770e8400-e29b-41d4-a716-446655440003';
      const wbFile = newReader().getSessionFilePath(wbSid);
      const wbU1 = {
        ...record('u-wb-1', null, 'wb prompt 1'),
        sessionId: wbSid,
        timestamp: '2026-01-01T00:00:01.000Z',
      };
      const wbA1 = {
        ...record('a-wb-1', wbU1.uuid, 'wb answer 1'),
        sessionId: wbSid,
        type: 'assistant' as const,
        timestamp: '2026-01-01T00:00:02.000Z',
      };
      const wbTailTitle: ChatRecord = {
        ...record('sys-title-tail', wbA1.uuid, ''),
        sessionId: wbSid,
        type: 'system',
        subtype: 'custom_title',
        message: undefined,
      };
      await fs.writeFile(
        wbFile,
        `${[wbU1, wbA1, wbTailTitle].map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      const wbSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(wbFile),
        wbSid,
      );
      expect(await newReader().getLastUserPromptAt(wbSid)).toBe(wbU1.timestamp);
      const wbSidecar = JSON.parse(await fs.readFile(wbSidecarPath, 'utf8'));
      expect(wbSidecar.leafUuid).toBe(wbA1.uuid);
      const wbSize1 = (await fs.stat(wbFile)).size;

      const wbU2 = {
        ...record('u-wb-2', wbA1.uuid, 'wb prompt 2'),
        sessionId: wbSid,
        timestamp: '2026-01-01T00:00:08.000Z',
      };
      await appendRecords(wbFile, wbU2);
      resetSessionTranscriptIndexCacheForTest();
      const wbScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => wbScans.push(e));
      expect(await newReader().getLastUserPromptAt(wbSid)).toBe(wbU2.timestamp);
      expect(wbScans).toEqual([
        expect.objectContaining({
          filePath: wbFile,
          mode: 'sidecar_tail',
          startOffset: wbSize1,
        }),
      ]);

      // R1-2: sidecar missing prefixSha256 (even with valid prefixUuidBloom) must fail closed to lightweight_scan.
      // R1-2: prefixSha256 がないサイドカーは（prefixUuidBloom が有効でも）安全側に失敗して軽量スキャンに戻らなければならない。
      const rawSidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'));
      delete rawSidecar.prefixSha256;
      await fs.writeFile(sidecarPath, JSON.stringify(rawSidecar), 'utf8');
      const a2 = {
        ...record('a-meta-2', u2.uuid, 'second answer'),
        type: 'assistant' as const,
      };
      await appendRecords(file, a2);
      resetSessionTranscriptIndexCacheForTest();
      const scansNoSha: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansNoSha.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u2.timestamp,
      );
      expect(scansNoSha).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // R1-11: exceeding MAX_PROMPT_TAIL_EXTENSION_RECORDS falls back to lightweight_scan@0.
      // R1-11: MAX_PROMPT_TAIL_EXTENSION_RECORDS を超えると lightweight_scan@0 に戻る。
      setSessionTranscriptMaxPromptTailRecordsForTest(1);
      const a3 = {
        ...record('a-meta-3', a2.uuid, 'reply 3'),
        type: 'assistant' as const,
      };
      const u3 = {
        ...record('u-meta-3', a3.uuid, 'third question'),
        timestamp: '2026-01-01T00:00:09.000Z',
      };
      await appendRecords(file, a3, u3);
      resetSessionTranscriptIndexCacheForTest();
      setSessionTranscriptMaxPromptTailRecordsForTest(1);
      const scansCap: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansCap.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sessionId)).toBe(
        u3.timestamp,
      );
      expect(scansCap).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // R1-11: foreign sessionId record appended in tail must throw Unavailable and never emit sidecar_tail.
      // R1-11: 末尾に追記された他セッションの sessionId を持つレコードは Unavailable を投げ、決して sidecar_tail を出さない。
      const foreignTail = {
        ...record('a-foreign', u3.uuid, 'foreign'),
        type: 'assistant' as const,
        sessionId: '99999999-9999-4999-8999-999999999999',
      };
      await appendRecords(file, foreignTail);
      resetSessionTranscriptIndexCacheForTest();
      const scansForeign: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansForeign.push(e),
      );
      await expect(
        newReader().getLastUserPromptAt(sessionId),
      ).rejects.toBeInstanceOf(SessionTranscriptSnapshotUnavailableError);
      expect(scansForeign).toEqual([]);
    });

    // 【補足】index_cache ヒット、managed_scan と AbortSignal、setLastUserPromptAt(undefined) でのサイドカー保持、
    // 数値の functionCall.id、増分構築での実行エンジン（executionEngine）の一致など、レビュー指摘の個別ケースをまとめて検証する。
    it('covers index_cache hit, managed_scan + AbortSignal, setLastUserPromptAt(undefined) sidecar preservation, numeric functionCall.id, and incremental execution-engine parity (R1-5, R1-14, R1-16, R1-19, R1-21)', async () => {
      // R1-5 + R1-21: numeric functionCall.id in assistant message must not produce NaN in
      // estimateBranchPointRecordBytes, and incremental build preserves executionEngine.
      //
      // 日本語
      // R1-5 + R1-21: assistant メッセージ内の数値の functionCall.id で estimateBranchPointRecordBytes が NaN を
      // 生じてはならず、増分構築は executionEngine を保持する。
      const ownerRec: ChatRecord = {
        ...record('eng-1', null, ''),
        type: 'system',
        subtype: 'session_execution_engine',
        message: undefined,
        systemPayload: { engine: 'managed', version: 1 },
      };
      const u1 = {
        ...record('u-num-1', ownerRec.uuid, 'ask tool'),
        timestamp: '2026-01-01T00:00:01.000Z',
      };
      const aWithNumId = {
        ...record('a-num-1', u1.uuid, ''),
        type: 'assistant' as const,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 123 as unknown as string, name: 'read' } },
          ],
        },
      } as ChatRecord;
      const file = await writeRecords([ownerRec, u1, aWithNumId]);
      const reader = newReader();
      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      await reader.readPage(sessionId, { limit: 10 });
      expect(buildEvents.at(-1)?.mode).toBe('full');
      const restore1 = await reader.readRestoreProjection(sessionId, NONE);
      expect(restore1?.executionEngine).toMatchObject({
        status: 'verified',
        engine: 'managed',
      });

      // R1-16: warm dense index hit -> getLastUserPromptAt reports mode='index_cache'.
      // R1-16: 温まった密インデックスにヒット -> getLastUserPromptAt は mode='index_cache' を報告する。
      const scansCache: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansCache.push(e),
      );
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(u1.timestamp);
      expect(scansCache).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'index_cache',
        }),
      ]);

      // R1-19: setLastUserPromptAt(id, undefined) clears memory only and keeps healthy sidecar on disk -> sidecar_exact.
      // R1-19: setLastUserPromptAt(id, undefined) はメモリだけを消し、ディスク上の健全なサイドカーは残す -> sidecar_exact。
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(file),
        sessionId,
      );
      await expect(fs.stat(sidecarPath)).resolves.toBeDefined();
      await reader.setLastUserPromptAt(sessionId, undefined);
      await expect(fs.stat(sidecarPath)).resolves.toBeDefined();
      clearSessionTranscriptIndexCacheEntriesForTest();
      const scansExact: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansExact.push(e),
      );
      expect(await reader.getLastUserPromptAt(sessionId)).toBe(u1.timestamp);
      expect(scansExact).toEqual([
        expect.objectContaining({
          filePath: file,
          mode: 'sidecar_exact',
        }),
      ]);

      // R1-5 + R1-21: append to numeric-id + managed-engine file -> MUST extend incrementally and preserve engine='managed'.
      // R1-5 + R1-21: 数値 ID + managed エンジンのファイルに追記 -> 増分拡張し、engine='managed' を保持しなければならない。
      await reader.readPage(sessionId, { limit: 10 });
      const a2 = {
        ...record('a-num-2', aWithNumId.uuid, 'done'),
        type: 'assistant' as const,
      };
      await appendRecords(file, a2);
      await reader.readPage(sessionId, { limit: 10 });
      expect(buildEvents.at(-1)?.mode).toBe('incremental');
      const restore2 = await reader.readRestoreProjection(sessionId, NONE);
      expect(restore2?.executionEngine).toMatchObject({
        status: 'verified',
        engine: 'managed',
      });

      // R1-14 + R1-16: Managed session hits mode='managed_scan', persists sidecar.managed=true, and respects AbortSignal.
      // R1-14 + R1-16: Managed セッションは mode='managed_scan' でヒットし、sidecar.managed=true を永続化し、AbortSignal を守る。
      const managedSid = '660e8400-e29b-41d4-a716-446655440099';
      const managedFile = newReader().getSessionFilePath(managedSid);
      await fs.mkdir(path.dirname(managedFile), { recursive: true });
      await fs.writeFile(managedFile, '', 'utf8');
      const sessionKey = localManagedSessionKey(workspaceDir, managedSid);
      const store = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: runtimeDir,
        sessionKey,
      });
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: runtimeDir,
        sessionId: managedSid,
        transcriptPath: managedFile,
      });
      const reference = {
        resourceId: 'test-ref',
        kind: 'test',
        schemaVersion: 1,
        byteLength: 4,
        digest: 'e'.repeat(64),
      };
      const authority = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: workspaceDir,
        version: 'test',
        resources: store,
        create: {
          definitionRef: reference,
          rootSnapshotRef: reference,
          createdBy: 'daemon',
        },
      });
      const projection = new ManagedSessionMessageProjection(authority, store);
      const managedPrompt = {
        ...record('m-u1', null, 'managed prompt'),
        sessionId: managedSid,
        timestamp: '2026-03-01T12:00:00.000Z',
      };
      try {
        await projection.commit(
          {
            operation: 'commitMessage',
            commandId: managedPrompt.uuid,
            sessionKey,
            contentDigest: 'e'.repeat(64),
          },
          { record: managedPrompt },
          { class: 'trusted_entry' },
        );
      } finally {
        await authority.close();
      }
      resetSessionTranscriptIndexCacheForTest();
      const managedScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        managedScans.push(e),
      );
      expect(await newReader().getLastUserPromptAt(managedSid)).toBe(
        managedPrompt.timestamp,
      );
      expect(managedScans).toEqual([
        expect.objectContaining({
          filePath: managedFile,
          mode: 'managed_scan',
          startOffset: 0,
        }),
      ]);
      const managedSidecar = JSON.parse(
        await fs.readFile(
          sessionPromptTimeSidecarPath(path.dirname(managedFile), managedSid),
          'utf8',
        ),
      );
      expect(managedSidecar.managed).toBe(true);

      // R1-14: pre-aborted AbortSignal rejects Managed readPage & readTurnHooksPage cleanly.
      // R1-14: 事前に中断済みの AbortSignal で、Managed の readPage と readTurnHooksPage をきれいに reject する。
      const aborted = new AbortController();
      aborted.abort(new DOMException('client gone', 'AbortError'));
      await expect(
        newReader().readPage(managedSid, { limit: 5, signal: aborted.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(
        newReader().readTurnHooksPage(managedSid, 'm-u1', {
          signal: aborted.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      // R2-10: readManagedPromptTime forwards maxBodyBytes = getMaxAllReplayBytes()
      // and rejects when a Managed body exceeds the lowered all-replay budget.
      //
      // 日本語
      // R2-10: readManagedPromptTime は maxBodyBytes = getMaxAllReplayBytes() を渡し、Managed の本文が
      // 引き下げた全再生予算を超えると reject する。
      expect(projectionReads.lastMaxBodyBytes).toBe(
        SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES,
      );
      await fs.rm(
        sessionPromptTimeSidecarPath(path.dirname(managedFile), managedSid),
        { force: true },
      );
      resetSessionTranscriptIndexCacheForTest();
      setSessionTranscriptMaxAllReplayBytesForTest(64);
      projectionReads.lastMaxBodyBytes = undefined;
      await expect(
        newReader().getLastUserPromptAt(managedSid),
      ).resolves.toBeUndefined();
      expect(projectionReads.lastMaxBodyBytes).toBe(64);
    });

    // 【補足】連鎖（chained）型と兄弟（sibling）型の custom_title / session_source 再アンカーを、
    // 走査・index_cache・sidecar_tail のどの経路でも同じように扱うことを検証する（R1-15）。
    it('unifies chained and sibling custom_title/session_source re-anchors across scan, index_cache, and sidecar_tail (R1-15)', async () => {
      // Case A: Chained trailing custom_title (ChatRecordingService.recordCustomTitle
      // writes parentUuid = a1, updateActiveTail = true; subsequent u2 chains onto title).
      //
      // 日本語
      // ケース A: 連鎖した末尾の custom_title（ChatRecordingService.recordCustomTitle は parentUuid = a1、
      // updateActiveTail = true で書く。続く u2 はタイトルに連なる）。
      const sidA = '880e8400-e29b-41d4-a716-446655440001';
      const u1 = {
        ...record('u-chain-1', null, 'first chained question'),
        sessionId: sidA,
        timestamp: '2026-04-01T00:00:01.000Z',
      };
      const a1 = {
        ...record('a-chain-1', u1.uuid, 'first answer'),
        sessionId: sidA,
        type: 'assistant' as const,
        timestamp: '2026-04-01T00:00:02.000Z',
      };
      const chainedTitle: ChatRecord = {
        ...record('meta-chain-title', a1.uuid, ''),
        sessionId: sidA,
        type: 'system',
        subtype: 'custom_title',
        message: undefined,
        systemPayload: {
          customTitle: 'Chained Title',
          titleSource: 'manual',
        },
        timestamp: '2026-04-01T00:00:03.000Z',
      };
      const fileA = await writeRecords([u1, a1, chainedTitle], sidA);
      const sizeA1 = (await fs.stat(fileA)).size;
      const sidecarA = sessionPromptTimeSidecarPath(path.dirname(fileA), sidA);

      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sidA)).toBe(u1.timestamp);
      const savedA = JSON.parse(await fs.readFile(sidecarA, 'utf8'));
      expect(savedA.leafUuid).toBe(a1.uuid);
      expect(savedA.anchorLeafUuid).toBe(chainedTitle.uuid);

      // Next user prompt chained onto chainedTitle.uuid MUST extend via sidecar_tail
      // and clear anchorLeafUuid once a regular conversation record lands.
      //
      // 日本語
      // chainedTitle.uuid に連なる次のユーザープロンプトは sidecar_tail で拡張し、通常の会話レコードが来た時点で
      // anchorLeafUuid を消さなければならない。
      const u2 = {
        ...record('u-chain-2', chainedTitle.uuid, 'second chained question'),
        sessionId: sidA,
        timestamp: '2026-04-01T00:00:04.000Z',
      };
      await appendRecords(fileA, u2);
      resetSessionTranscriptIndexCacheForTest();
      const scansA: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scansA.push(e));
      expect(await newReader().getLastUserPromptAt(sidA)).toBe(u2.timestamp);
      expect(scansA).toEqual([
        expect.objectContaining({
          filePath: fileA,
          mode: 'sidecar_tail',
          startOffset: sizeA1,
        }),
      ]);
      const savedA2 = JSON.parse(await fs.readFile(sidecarA, 'utf8'));
      expect(savedA2.leafUuid).toBe(u2.uuid);
      expect(savedA2.anchorLeafUuid).toBeUndefined();

      // Case A2: Sibling trailing custom_title (32 KiB re-anchor: updateActiveTail=false,
      // subsequent conversation record parents directly on a1.uuid, NOT title.uuid).
      //
      // 日本語
      // ケース A2: 兄弟型の末尾 custom_title（32 KiB の再アンカー: updateActiveTail=false。続く会話レコードは
      // title.uuid ではなく a1.uuid を直接の親にする）。
      const sidA2 = '880e8400-e29b-41d4-a716-446655440002';
      const sU1 = { ...u1, sessionId: sidA2, uuid: 'u-sib-1' };
      const sA1 = {
        ...a1,
        sessionId: sidA2,
        uuid: 'a-sib-1',
        parentUuid: sU1.uuid,
      };
      const sibTitle: ChatRecord = {
        ...chainedTitle,
        sessionId: sidA2,
        uuid: 'meta-sib-title',
        parentUuid: sA1.uuid,
      };
      const fileA2 = await writeRecords([sU1, sA1, sibTitle], sidA2);
      const sizeA2 = (await fs.stat(fileA2)).size;
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(sidA2)).toBe(sU1.timestamp);

      const sU2 = {
        ...record('u-sib-2', sA1.uuid, 'sibling follow-up'),
        sessionId: sidA2,
        timestamp: '2026-04-01T00:00:05.000Z',
      };
      await appendRecords(fileA2, sU2);
      resetSessionTranscriptIndexCacheForTest();
      const scansA2: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scansA2.push(e));
      expect(await newReader().getLastUserPromptAt(sidA2)).toBe(sU2.timestamp);
      expect(scansA2).toEqual([
        expect.objectContaining({
          filePath: fileA2,
          mode: 'sidecar_tail',
          startOffset: sizeA2,
        }),
      ]);

      // Case B: index_cache warm path produces identical leafUuid + anchorLeafUuid
      // and supports subsequent chained AND sibling tail extensions.
      //
      // 日本語
      // ケース B: index_cache の温まった経路でも同一の leafUuid + anchorLeafUuid を生成し、続く連鎖型・兄弟型の
      // 末尾拡張の両方をサポートする。
      const sidB = '880e8400-e29b-41d4-a716-446655440003';
      const bU1 = { ...u1, sessionId: sidB, uuid: 'u-ic-1' };
      const bA1 = {
        ...a1,
        sessionId: sidB,
        uuid: 'a-ic-1',
        parentUuid: bU1.uuid,
      };
      const bTitle: ChatRecord = {
        ...chainedTitle,
        sessionId: sidB,
        uuid: 'meta-ic-title',
        parentUuid: bA1.uuid,
      };
      const fileB = await writeRecords([bU1, bA1, bTitle], sidB);
      const sizeB1 = (await fs.stat(fileB)).size;
      const sidecarB = sessionPromptTimeSidecarPath(path.dirname(fileB), sidB);
      resetSessionTranscriptIndexCacheForTest();
      const readerB = newReader();
      await readerB.readPage(sidB, { limit: 10 });
      const scansBWarm: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansBWarm.push(e),
      );
      expect(await readerB.getLastUserPromptAt(sidB)).toBe(bU1.timestamp);
      expect(scansBWarm).toEqual([
        expect.objectContaining({ filePath: fileB, mode: 'index_cache' }),
      ]);
      const savedB = JSON.parse(await fs.readFile(sidecarB, 'utf8'));
      expect(savedB.leafUuid).toBe(bA1.uuid);
      expect(savedB.anchorLeafUuid).toBe(bTitle.uuid);

      // Append chained session_source on bTitle, then conversation record on that source -> single sidecar_tail!
      // bTitle に連なる session_source を追記し、さらにその source に会話レコードを追記 -> sidecar_tail 1 回で済む。
      const bSource: ChatRecord = {
        ...record('meta-ic-source', bTitle.uuid, ''),
        sessionId: sidB,
        type: 'system',
        subtype: 'session_source',
        message: undefined,
        systemPayload: { sourceType: 'cli' },
        timestamp: '2026-04-01T00:00:06.000Z',
      };
      const bU2 = {
        ...record('u-ic-2', bSource.uuid, 'after chained source'),
        sessionId: sidB,
        timestamp: '2026-04-01T00:00:07.000Z',
      };
      await appendRecords(fileB, bSource, bU2);
      resetSessionTranscriptIndexCacheForTest();
      const scansBTail: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansBTail.push(e),
      );
      expect(await newReader().getLastUserPromptAt(sidB)).toBe(bU2.timestamp);
      expect(scansBTail).toEqual([
        expect.objectContaining({
          filePath: fileB,
          mode: 'sidecar_tail',
          startOffset: sizeB1,
        }),
      ]);
    });

    // 【補足】信頼されない読み取りの後、温まった/キャッシュ済みの信頼された読み取りで、再走査なしに
    // .prompt-time.json を修復（書き出し）することを検証する（R2-11）。
    it('heals .prompt-time.json on warm/cached trusted hit after an untrusted read without rescanning (R2-11)', async () => {
      const sid = '880e8400-e29b-41d4-a716-446655440011';
      const u1 = {
        ...record('u-heal-1', null, 'probe D prompt'),
        sessionId: sid,
        timestamp: '2026-04-02T00:00:01.000Z',
      };
      const file = await writeRecords([u1], sid);
      const sidecarPath = sessionPromptTimeSidecarPath(path.dirname(file), sid);

      // 1. Untrusted cold read scans once and writes NO sidecar.
      // 1. 信頼されない cold 読み取りは 1 回走査し、サイドカーは書かない。
      resetSessionTranscriptIndexCacheForTest();
      const scans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans.push(e));
      expect(
        await newReader().getLastUserPromptAt(sid, 'active', {
          allowSidecarWrite: false,
        }),
      ).toBe(u1.timestamp);
      expect(scans).toHaveLength(1);
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // 2. Trusted warm hit (preferCache: true) heals sidecar with 0 new scans.
      // 2. 信頼された温まったヒット（preferCache: true）は、新たな走査 0 回でサイドカーを修復する。
      expect(
        await newReader().getLastUserPromptAt(sid, 'active', {
          preferCache: true,
          allowSidecarWrite: true,
        }),
      ).toBe(u1.timestamp);
      expect(scans).toHaveLength(1);
      await expect(fs.stat(sidecarPath)).resolves.toBeDefined();

      // 3. Repeat for cached (preferCache: false) path.
      // 3. キャッシュ済み（preferCache: false）の経路でも同様に繰り返す。
      await fs.rm(sidecarPath, { force: true });
      resetSessionTranscriptIndexCacheForTest();
      scans.length = 0;
      setSessionTranscriptPromptTimeScanModeHookForTest((e) => scans.push(e));
      expect(
        await newReader().getLastUserPromptAt(sid, 'active', {
          allowSidecarWrite: false,
        }),
      ).toBe(u1.timestamp);
      expect(scans).toHaveLength(1);
      await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(
        await newReader().getLastUserPromptAt(sid, 'active', {
          preferCache: false,
          allowSidecarWrite: true,
        }),
      ).toBe(u1.timestamp);
      expect(scans).toHaveLength(1);
      await expect(fs.stat(sidecarPath)).resolves.toBeDefined();
    });

    // 【補足】oversized 区分の TranscriptIndex も、追記時に増分拡張されることを検証する（R2-8）。
    it('extends oversized-class TranscriptIndex incrementally on append (R2-8)', async () => {
      // Force the primary shared cache budget to 1 byte so the transcript index
      // is admitted into the oversized cache class instead of the shared class.
      //
      // 日本語
      // 主要な shared キャッシュ予算を 1 バイトにし、トランスクリプトのインデックスが shared ではなく oversized 区分に入るようにする。
      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      const u1 = record('u-ov-1', null, 'oversized turn one');
      const a1 = {
        ...record('a-ov-1', u1.uuid, 'oversized reply one'),
        type: 'assistant' as const,
      };
      const file = await writeRecords([u1, a1]);
      const size1 = (await fs.stat(file)).size;

      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      const reader = newReader();
      await reader.readPage(sessionId, { limit: 10 });
      expect(buildEvents).toEqual([
        {
          filePath: file,
          mode: 'full',
          startOffset: 0,
          snapshotSize: size1,
        },
      ]);
      const statsBefore = getSessionTranscriptIndexCacheStatsForTest();
      expect(statsBefore.entries).toBe(1);
      expect(statsBefore.byteSize).toBeGreaterThan(1);

      const u2 = record('u-ov-2', a1.uuid, 'oversized turn two');
      const a2 = {
        ...record('a-ov-2', u2.uuid, 'oversized reply two'),
        type: 'assistant' as const,
      };
      await appendRecords(file, u2, a2);
      const size2 = (await fs.stat(file)).size;

      const page2 = await reader.readPage(sessionId, { limit: 10 });
      expect(page2.records.map((r) => r.uuid)).toEqual([
        'u-ov-1',
        'a-ov-1',
        'u-ov-2',
        'a-ov-2',
      ]);
      expect(buildEvents.at(-1)).toEqual({
        filePath: file,
        mode: 'incremental',
        startOffset: size1,
        snapshotSize: size2,
      });
      const statsAfter = getSessionTranscriptIndexCacheStatsForTest();
      // Both the frozen S1 snapshot and the incrementally extended S2 snapshot
      // stay retained inside the oversized cache class budget.
      //
      // 日本語
      // 凍結した S1 スナップショットと、増分拡張された S2 スナップショットの両方が oversized 区分の予算内に保持される。
      expect(statsAfter.entries).toBe(2);
      expect(statsAfter.byteSize).toBeGreaterThan(statsBefore.byteSize);
    });

    // 【補足】書き込みリース必須モード（writerLeaseRequired=true）でもサイドカーを書き、大きなターンは非同期にハッシュし、
    // リーダーが修復した検証済みサイドカーを保持することを検証する（R2-4, R2-5, R2-6）。
    it('writes prompt-time sidecar in lease mode (writerLeaseRequired=true), hashes large turns asynchronously, and preserves verified reader-healed sidecars (R2-4, R2-5, R2-6)', async () => {
      // R2-4 + R2-5: Real SessionWriterLease + writerLeaseRequired=true with
      // config.storage undefined, writing a >512 KiB user prompt hashed asynchronously.
      //
      // 日本語
      // R2-4 + R2-5: 本物の SessionWriterLease + writerLeaseRequired=true、config.storage は undefined で、
      // 512 KiB 超のユーザープロンプトを非同期ハッシュしつつ書き込む。
      const leaseSid = '880e8400-e29b-41d4-a716-446655440024';
      const service = new SessionService(workspaceDir, {
        runtimeBaseDir: runtimeDir,
      });
      const lease = await service.acquireSessionWriterLease(leaseSid, {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      });
      const leaseFile = newReader().getSessionFilePath(leaseSid);
      const leaseSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(leaseFile),
        leaseSid,
      );
      try {
        const leaseConfig = {
          storage: undefined,
          getTargetDir: () => workspaceDir,
          getSessionId: () => leaseSid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => undefined,
          isSessionWriterLeaseEnabled: () => true,
        } as unknown as Config;
        const recorder = new ChatRecordingService(leaseConfig, undefined, true);
        recorder.activate(lease);
        recorder.recordUserMessage([
          { text: `large-turn:${'L'.repeat(600_000)}` },
        ]);
        await recorder.flush();

        const rawBytes = await fs.readFile(leaseFile);
        const expectedSha = createHash('sha256').update(rawBytes).digest('hex');
        const sidecar = JSON.parse(await fs.readFile(leaseSidecarPath, 'utf8'));
        expect(sidecar.prefixSha256).toBe(expectedSha);
        expect(sidecar.prefixUuidBloom?.count).toBe(1);
        const sizeAfterPrompt = rawBytes.length;

        recorder.recordAssistantTurn({
          model: 'test',
          message: [{ text: 'lease reply' }],
        });
        await recorder.flush();
        const writtenPromptTs = (
          JSON.parse(
            (await fs.readFile(leaseFile, 'utf8')).trim().split('\n')[0]!,
          ) as ChatRecord
        ).timestamp;
        resetSessionTranscriptIndexCacheForTest();
        const scansLease: PromptTimeScanModeEvent[] = [];
        setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
          scansLease.push(e),
        );
        expect(await newReader().getLastUserPromptAt(leaseSid)).toBe(
          writtenPromptTs,
        );
        expect(scansLease).toEqual([
          expect.objectContaining({
            filePath: leaseFile,
            mode: 'sidecar_tail',
            startOffset: sizeAfterPrompt,
          }),
        ]);
      } finally {
        await lease.release();
      }

      // R2-6 (ARM B): Preserve a verified reader-healed sidecar at S0 when
      // the writer has no prefix state and later appends a prompt at S2 > S0.
      //
      // 日本語
      // R2-6（ARM B）: 書き込み側がプレフィックス状態を持たず、後で S2 > S0 にプロンプトを追記する場合でも、
      // リーダーが S0 で修復した検証済みサイドカーを保持する。
      const r26Sid = '880e8400-e29b-41d4-a716-446655440026';
      const r26U1 = {
        ...record('u-r26-1', null, 'initial prompt'),
        sessionId: r26Sid,
        timestamp: '2026-04-03T00:00:01.000Z',
      };
      const r26A1 = {
        ...record('a-r26-1', r26U1.uuid, 'initial reply'),
        sessionId: r26Sid,
        type: 'assistant' as const,
        timestamp: '2026-04-03T00:00:02.000Z',
      };
      const r26File = await writeRecords([r26U1, r26A1], r26Sid);
      const r26Size0 = (await fs.stat(r26File)).size;
      const r26SidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(r26File),
        r26Sid,
      );
      // Reader heals verified sidecar at S0.
      // リーダーが S0 で検証済みサイドカーを修復する。
      resetSessionTranscriptIndexCacheForTest();
      expect(await newReader().getLastUserPromptAt(r26Sid)).toBe(
        r26U1.timestamp,
      );
      const healedAtS0 = JSON.parse(await fs.readFile(r26SidecarPath, 'utf8'));
      expect(healedAtS0.snapshotSize).toBe(r26Size0);
      expect(healedAtS0.prefixSha256).toHaveLength(64);
      expect(healedAtS0.prefixUuidBloom).toBeDefined();

      // Assistant output grows file to S1 > S0 without updating sidecar, so
      // when a resumed writer writes u2, adoptSidecarPrefixStateAsync sees
      // stats.size (S1) !== sidecar.snapshotSize (S0) and leaves prefix state empty.
      //
      // 日本語
      // assistant の出力でサイドカーを更新せずにファイルが S1 > S0 に伸びる。そのため再開した書き込み側が u2 を書くとき、
      // adoptSidecarPrefixStateAsync は stats.size（S1）!== sidecar.snapshotSize（S0）を見て、プレフィックス状態を空のままにする。
      const r26A2 = {
        ...record('a-r26-2', r26A1.uuid, 'mid-turn reply'),
        sessionId: r26Sid,
        type: 'assistant' as const,
        timestamp: '2026-04-03T00:00:03.000Z',
      };
      await appendRecords(r26File, r26A2);
      const r26Recorder = new ChatRecordingService(
        {
          storage: new Storage(workspaceDir),
          getTargetDir: () => workspaceDir,
          getSessionId: () => r26Sid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => ({
            conversation: {
              sessionId: r26Sid,
              projectHash: 'test',
              startTime: r26U1.timestamp,
              lastUpdated: r26A2.timestamp,
              messages: [r26U1, r26A1, r26A2],
            },
            filePath: r26File,
            lastRecordUuid: r26A2.uuid,
          }),
        } as unknown as Config,
        undefined,
        false,
      );
      r26Recorder.recordUserMessage([{ text: 'second prompt after S0 heal' }]);
      await r26Recorder.flush();

      // Writer catches up from verified S0 sidecar to S2 (with full prefixSha256
      // + prefixUuidBloom) so immediate restart hits O(1) sidecar_exact and the
      // next assistant append hits sidecar_tail@S2 (never degrading to byte 0).
      //
      // 日本語
      // 書き込み側は検証済みの S0 サイドカーから S2 まで追いつく（完全な prefixSha256 + prefixUuidBloom 付き）。
      // そのため直後の再起動は O(1) の sidecar_exact でヒットし、次の assistant 追記は sidecar_tail@S2 になる（バイト 0 に退化しない）。
      const r26RawS2 = await fs.readFile(r26File);
      const r26Size2 = r26RawS2.length;
      const r26ExpectedShaS2 = createHash('sha256')
        .update(r26RawS2)
        .digest('hex');
      const caughtUpSidecar = JSON.parse(
        await fs.readFile(r26SidecarPath, 'utf8'),
      );
      const r26Lines = r26RawS2
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      const r26U2Ts = r26Lines.at(-1)!.timestamp;
      expect(caughtUpSidecar.snapshotSize).toBe(r26Size2);
      expect(caughtUpSidecar.lastUserPromptAt).toBe(r26U2Ts);
      expect(caughtUpSidecar.prefixSha256).toBe(r26ExpectedShaS2);
      expect(caughtUpSidecar.prefixUuidBloom?.count).toBe(4);

      resetSessionTranscriptIndexCacheForTest();
      const scansR26Exact: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansR26Exact.push(e),
      );
      expect(await newReader().getLastUserPromptAt(r26Sid)).toBe(r26U2Ts);
      expect(scansR26Exact).toEqual([
        expect.objectContaining({
          filePath: r26File,
          mode: 'sidecar_exact',
          startOffset: r26Size2,
        }),
      ]);

      r26Recorder.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'reply after catch-up' }],
      });
      await r26Recorder.flush();
      resetSessionTranscriptIndexCacheForTest();
      const scansR26Tail: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        scansR26Tail.push(e),
      );
      expect(await newReader().getLastUserPromptAt(r26Sid)).toBe(r26U2Ts);
      expect(scansR26Tail).toEqual([
        expect.objectContaining({
          filePath: r26File,
          mode: 'sidecar_tail',
          startOffset: r26Size2,
        }),
      ]);

      // Forged sidecar with mismatched prefixSha256 at S0 < stats.size must NOT
      // be adopted or preserved when a fresh writer without prefix state writes.
      //
      // 日本語
      // prefixSha256 が一致しない S0 < stats.size の偽造サイドカーは、プレフィックス状態を持たない新しい書き込み側が
      // 書くとき、取り込みも保持もされてはならない。
      const forged = { ...healedAtS0, prefixSha256: 'f'.repeat(64) };
      await fs.writeFile(r26SidecarPath, JSON.stringify(forged), 'utf8');
      const r26LinesBeforeForged = (await fs.readFile(r26File, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      const r26LastBeforeForged = r26LinesBeforeForged.at(-1)!;
      const r26FreshRecorder = new ChatRecordingService(
        {
          storage: new Storage(workspaceDir),
          getTargetDir: () => workspaceDir,
          getSessionId: () => r26Sid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => ({
            conversation: {
              sessionId: r26Sid,
              projectHash: 'test',
              startTime: r26U1.timestamp,
              lastUpdated: r26LastBeforeForged.timestamp,
              messages: r26LinesBeforeForged,
            },
            filePath: r26File,
            lastRecordUuid: r26LastBeforeForged.uuid,
          }),
        } as unknown as Config,
        undefined,
        false,
      );
      r26FreshRecorder.recordUserMessage([
        { text: 'third prompt overwrites forged' },
      ]);
      await r26FreshRecorder.flush();
      const afterForgedSidecar = JSON.parse(
        await fs.readFile(r26SidecarPath, 'utf8'),
      );
      expect(afterForgedSidecar.prefixSha256).toBeUndefined();
      expect(afterForgedSidecar.snapshotSize).toBe(
        (await fs.stat(r26File)).size,
      );
    });

    // 【補足】旧来の記録器（recorder）が交互に書き込んだことを検出し、prefixUuidBloom が外部から書かれた UUID を
    // 取りこぼさないことを検証する。複数プロセスが同じセッションに書く状況の再現。
    it('detects interleaved legacy recorder writes so prefixUuidBloom never omits out-of-band UUIDs', async () => {
      // Exact reproduction: recorder A writes u1, recorder B resumes from u1
      // and writes assistant bx, recorder A writes u2, then a tail fragment
      // reuses bx's UUID under u2. A must not emit a Bloom missing bx.
      //
      // 日本語
      // 厳密な再現手順: 記録器 A が u1 を書き、記録器 B が u1 から再開して assistant bx を書き、A が u2 を書き、
      // その後 u2 の下で bx の UUID を再利用する末尾の断片が来る。A は bx が欠けた Bloom を出してはならない。
      const interleaveSid = '880e8400-e29b-41d4-a716-446655440031';
      const interleaveFile = newReader().getSessionFilePath(interleaveSid);
      const interleaveSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(interleaveFile),
        interleaveSid,
      );
      const makeLegacyConfig = (
        resumed?: ReturnType<Config['getResumedSessionData']>,
      ) =>
        ({
          storage: new Storage(workspaceDir),
          getTargetDir: () => workspaceDir,
          getSessionId: () => interleaveSid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => resumed,
          isSessionWriterLeaseEnabled: () => false,
        }) as unknown as Config;

      // 1. Recorder A writes u1.
      // 1. 記録器 A が u1 を書く。
      const recorderA = new ChatRecordingService(
        makeLegacyConfig(),
        undefined,
        false,
      );
      recorderA.recordUserMessage([{ text: 'interleaved prompt u1' }]);
      await recorderA.flush();

      const afterU1Records = (await fs.readFile(interleaveFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(afterU1Records).toHaveLength(1);
      const u1Rec = afterU1Records[0]!;

      // 2. Recorder B resumes from u1 and writes assistant bx.
      // 2. 記録器 B が u1 から再開し、assistant bx を書く。
      const recorderB = new ChatRecordingService(
        makeLegacyConfig({
          conversation: {
            sessionId: interleaveSid,
            projectHash: 'test',
            startTime: u1Rec.timestamp,
            lastUpdated: u1Rec.timestamp,
            messages: [u1Rec],
          },
          filePath: interleaveFile,
          lastCompletedUuid: u1Rec.uuid,
        }),
        undefined,
        false,
      );
      recorderB.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'assistant bx from recorder B' }],
      });
      await recorderB.flush();

      const afterBxRecords = (await fs.readFile(interleaveFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(afterBxRecords).toHaveLength(2);
      const bxRec = afterBxRecords[1]!;

      // 3. Recorder A writes u2. Its sidecar MUST include bx in prefixUuidBloom
      // (caught up from verified S1 sidecar) AND match full prefix SHA-256.
      //
      // 日本語
      // 3. 記録器 A が u2 を書く。そのサイドカーは prefixUuidBloom に bx を含み（検証済み S1 サイドカーから追いつく）、
      // かつ完全なプレフィックスの SHA-256 と一致しなければならない。
      recorderA.recordUserMessage([{ text: 'interleaved prompt u2' }]);
      await recorderA.flush();

      const afterU2Raw = await fs.readFile(interleaveFile);
      const afterU2Records = afterU2Raw
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(afterU2Records).toHaveLength(3);
      const u2Rec = afterU2Records[2]!;

      const sidecarAfterU2 = JSON.parse(
        await fs.readFile(interleaveSidecarPath, 'utf8'),
      );
      expect(sidecarAfterU2.prefixSha256).toBe(
        createHash('sha256').update(afterU2Raw).digest('hex'),
      );
      expect(sidecarAfterU2.prefixUuidBloom).toBeDefined();
      expect(sidecarAfterU2.prefixUuidBloom.count).toBe(3);
      const decodedAfterU2 = decodePromptUuidBloom(
        sidecarAfterU2.prefixUuidBloom,
      );
      expect(decodedAfterU2).toBeDefined();
      expect(promptUuidBloomMayContain(decodedAfterU2!, u1Rec.uuid)).toBe(true);
      expect(promptUuidBloomMayContain(decodedAfterU2!, bxRec.uuid)).toBe(true);
      expect(promptUuidBloomMayContain(decodedAfterU2!, u2Rec.uuid)).toBe(true);

      // 4. Append a tail user fragment parented on u2 reusing bx's UUID.
      // With sidecar AND without sidecar must both return u1's timestamp
      // (because bx already existed earlier as an assistant record on the
      // active chain, so the duplicate UUID forces lightweight_scan fallback).
      //
      // 日本語
      // 4. u2 を親とし bx の UUID を再利用する末尾のユーザー断片を追記する。サイドカーあり/なしのどちらでも
      // u1 のタイムスタンプを返さなければならない（bx はアクティブな鎖上に assistant レコードとしてすでに存在したので、
      // 重複 UUID により軽量スキャンへのフォールバックが強制される）。
      const dupBxFragment: ChatRecord = {
        ...record(bxRec.uuid, u2Rec.uuid, 'reused bx uuid fragment'),
        sessionId: interleaveSid,
        timestamp: '2026-06-01T12:00:00.000Z',
      };
      await appendRecords(interleaveFile, dupBxFragment);

      resetSessionTranscriptIndexCacheForTest();
      const withSidecarScans: PromptTimeScanModeEvent[] = [];
      setSessionTranscriptPromptTimeScanModeHookForTest((e) =>
        withSidecarScans.push(e),
      );
      const resultWithSidecar =
        await newReader().getLastUserPromptAt(interleaveSid);

      await fs.rm(interleaveSidecarPath, { force: true });
      resetSessionTranscriptIndexCacheForTest();
      const resultWithoutSidecar =
        await newReader().getLastUserPromptAt(interleaveSid);

      expect(resultWithSidecar).toBe(resultWithoutSidecar);
      expect(resultWithSidecar).toBe(u1Rec.timestamp);
      expect(withSidecarScans).toEqual([
        expect.objectContaining({
          filePath: interleaveFile,
          mode: 'lightweight_scan',
          startOffset: 0,
        }),
      ]);

      // 5. No-prior-sidecar interleaved case: A writes assistant a0 (no sidecar),
      // B writes bx, A writes u2 -> A detects size mismatch and drops its
      // incomplete Bloom rather than emitting a Bloom missing bx.
      //
      // 日本語
      // 5. 事前のサイドカーがない交互書き込みのケース: A が assistant a0 を書き（サイドカーなし）、B が bx を書き、A が u2 を書く
      // -> A はサイズの不一致を検出し、bx が欠けた Bloom を出すのではなく、不完全な Bloom を捨てる。
      const noSidecarSid = '880e8400-e29b-41d4-a716-446655440032';
      const noSidecarFile = newReader().getSessionFilePath(noSidecarSid);
      const noSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(noSidecarFile),
        noSidecarSid,
      );
      const makeNoSidecarConfig = (
        resumed?: ReturnType<Config['getResumedSessionData']>,
      ) =>
        ({
          storage: new Storage(workspaceDir),
          getTargetDir: () => workspaceDir,
          getSessionId: () => noSidecarSid,
          getProjectRoot: () => workspaceDir,
          getCliVersion: () => 'test',
          getModel: () => 'test',
          getAuthType: () => undefined,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getResumedSessionData: () => resumed,
          isSessionWriterLeaseEnabled: () => false,
        }) as unknown as Config;

      const recA2 = new ChatRecordingService(
        makeNoSidecarConfig(),
        undefined,
        false,
      );
      recA2.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'initial assistant without sidecar' }],
      });
      await recA2.flush();
      const a0Rec = JSON.parse(
        (await fs.readFile(noSidecarFile, 'utf8')).trim(),
      ) as ChatRecord;
      await expect(fs.stat(noSidecarPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const recB2 = new ChatRecordingService(
        makeNoSidecarConfig({
          conversation: {
            sessionId: noSidecarSid,
            projectHash: 'test',
            startTime: a0Rec.timestamp,
            lastUpdated: a0Rec.timestamp,
            messages: [a0Rec],
          },
          filePath: noSidecarFile,
          lastCompletedUuid: a0Rec.uuid,
        }),
        undefined,
        false,
      );
      recB2.recordAssistantTurn({
        model: 'test',
        message: [{ text: 'interleaved bx without prior sidecar' }],
      });
      await recB2.flush();

      recA2.recordUserMessage([{ text: 'prompt after untracked interleave' }]);
      await recA2.flush();
      const noPriorSidecar = JSON.parse(
        await fs.readFile(noSidecarPath, 'utf8'),
      );
      expect(noPriorSidecar.prefixUuidBloom).toBeUndefined();
      expect(noPriorSidecar.prefixSha256).toBeUndefined();
    });

    // 【補足】Managed の全再生の本文予算（maxBodyBytes）が、cold 走査・物理インデックスのみのキャッシュヒット・
    // プロジェクション済みキャッシュヒットのすべての経路で一貫して適用されることを検証する。
    it('enforces Managed all-replay body budget uniformly across cold scan, physical-index-only cache hit, and cached-projection hit', async () => {
      const managedBudgetSid = '880e8400-e29b-41d4-a716-446655440033';
      const managedFile = newReader().getSessionFilePath(managedBudgetSid);
      const managedSidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(managedFile),
        managedBudgetSid,
      );
      await fs.mkdir(path.dirname(managedFile), { recursive: true });
      await fs.writeFile(managedFile, '', 'utf8');
      const sessionKey = localManagedSessionKey(workspaceDir, managedBudgetSid);
      const store = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: runtimeDir,
        sessionKey,
      });
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: runtimeDir,
        sessionId: managedBudgetSid,
        transcriptPath: managedFile,
      });
      const reference = {
        resourceId: 'budget-ref',
        kind: 'test',
        schemaVersion: 1,
        byteLength: 4,
        digest: 'c'.repeat(64),
      };
      const authority = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: workspaceDir,
        version: 'test',
        resources: store,
        create: {
          definitionRef: reference,
          rootSnapshotRef: reference,
          createdBy: 'daemon',
        },
      });
      const proj = new ManagedSessionMessageProjection(authority, store);
      const m1 = {
        ...record('mb-u1', null, `body-1:${'A'.repeat(4000)}`),
        sessionId: managedBudgetSid,
        timestamp: '2026-04-10T00:00:01.000Z',
      };
      const m2 = {
        ...record('mb-a1', m1.uuid, `body-2:${'B'.repeat(4000)}`),
        sessionId: managedBudgetSid,
        type: 'assistant' as const,
        timestamp: '2026-04-10T00:00:02.000Z',
      };
      const m3 = {
        ...record('mb-u2', m2.uuid, `body-3:${'C'.repeat(4000)}`),
        sessionId: managedBudgetSid,
        timestamp: '2026-04-10T00:00:03.000Z',
      };
      try {
        for (const rec of [m1, m2, m3]) {
          await proj.commit(
            {
              operation: 'commitMessage',
              commandId: rec.uuid,
              sessionKey,
              contentDigest: 'c'.repeat(64),
            },
            { record: rec },
            { class: 'trusted_entry' },
          );
        }
      } finally {
        await authority.close();
      }

      const bodyReadSpy = vi.spyOn(
        LocalManagedSessionResourceStore.prototype,
        'read',
      );
      try {
        // Case 1: Cold path under 64 B budget -> stops after body #1, returns
        // undefined, writes NO sidecar.
        //
        // 日本語
        // ケース 1: 64 B 予算での cold 経路 -> 本文 1 件目の後で停止し、undefined を返し、サイドカーは書かない。
        resetSessionTranscriptIndexCacheForTest();
        setSessionTranscriptMaxAllReplayBytesForTest(64);
        projectionReads.count = 0;
        projectionReads.lastMaxBodyBytes = undefined;
        bodyReadSpy.mockClear();
        expect(
          await newReader().getLastUserPromptAt(managedBudgetSid),
        ).toBeUndefined();
        expect(projectionReads.lastMaxBodyBytes).toBe(64);
        expect(bodyReadSpy).toHaveBeenCalledTimes(1);
        await expect(fs.stat(managedSidecarPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });

        // Case 2: Physical index ONLY warmed via readTurnHooksPage (0 body reads),
        // then getLastUserPromptAt hits index_cache -> MUST pass maxBodyBytes=64,
        // stop after body #1 (NOT read all 3), return undefined, and write NO sidecar.
        //
        // 日本語
        // ケース 2: readTurnHooksPage で物理インデックス「だけ」を温めた（本文読み取り 0 回）後、getLastUserPromptAt が
        // index_cache にヒット -> maxBodyBytes=64 を渡し、本文 1 件目の後で停止し（3 件すべては読まない）、
        // undefined を返し、サイドカーは書かない。
        resetSessionTranscriptIndexCacheForTest();
        setSessionTranscriptMaxAllReplayBytesForTest(64);
        projectionReads.count = 0;
        projectionReads.lastMaxBodyBytes = undefined;
        bodyReadSpy.mockClear();
        const hooksPage = await newReader().readTurnHooksPage(
          managedBudgetSid,
          'mb-u1',
        );
        expect(hooksPage?.coverage).toBe('unsupported');
        expect(projectionReads.count).toBe(0);
        expect(bodyReadSpy).toHaveBeenCalledTimes(0);
        expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);

        expect(
          await newReader().getLastUserPromptAt(managedBudgetSid),
        ).toBeUndefined();
        expect(projectionReads.count).toBe(1);
        expect(projectionReads.lastMaxBodyBytes).toBe(64);
        expect(bodyReadSpy).toHaveBeenCalledTimes(1);
        await expect(fs.stat(managedSidecarPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });

        // Case 3: Physical index AND projection bodies BOTH warmed via readPage
        // (which decodes all 3 bodies without maxBodyBytes into managedProjections),
        // then getLastUserPromptAt runs under 64 B budget -> MUST still enforce
        // the 64 B budget against the cached projection with 0 extra reads,
        // return undefined, write NO sidecar, and leave readPage healthy.
        //
        // 日本語
        // ケース 3: readPage で物理インデックスとプロジェクション本文の「両方」を温めた（readPage は maxBodyBytes なしで
        // 3 件すべての本文を managedProjections にデコードする）後、getLastUserPromptAt を 64 B 予算で実行 ->
        // キャッシュ済みプロジェクションに対しても追加読み取り 0 回で 64 B 予算を適用し、undefined を返し、
        // サイドカーは書かず、readPage は健全なままでなければならない。
        resetSessionTranscriptIndexCacheForTest();
        setSessionTranscriptMaxAllReplayBytesForTest(64);
        projectionReads.count = 0;
        projectionReads.lastMaxBodyBytes = undefined;
        bodyReadSpy.mockClear();
        const warmPage = await newReader().readPage(managedBudgetSid, {
          limit: 10,
        });
        expect(warmPage.records.map((r) => r.uuid)).toEqual([
          'mb-u1',
          'mb-a1',
          'mb-u2',
        ]);
        expect(projectionReads.count).toBe(1);
        expect(bodyReadSpy).toHaveBeenCalledTimes(3);

        bodyReadSpy.mockClear();
        expect(
          await newReader().getLastUserPromptAt(managedBudgetSid),
        ).toBeUndefined();
        expect(projectionReads.count).toBe(1);
        expect(bodyReadSpy).toHaveBeenCalledTimes(0);
        await expect(fs.stat(managedSidecarPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        const afterOverBudgetPage = await newReader().readPage(
          managedBudgetSid,
          {
            limit: 10,
          },
        );
        expect(afterOverBudgetPage.records.map((r) => r.uuid)).toEqual([
          'mb-u1',
          'mb-a1',
          'mb-u2',
        ]);
        expect(projectionReads.count).toBe(1);
        expect(bodyReadSpy).toHaveBeenCalledTimes(0);

        // Case 4: In-budget (default 100 MiB) -> index_cache + cached projection
        // returns m3.timestamp and writes managed sidecar cleanly.
        //
        // 日本語
        // ケース 4: 予算内（既定 100 MiB）-> index_cache + キャッシュ済みプロジェクションで m3.timestamp を返し、
        // managed サイドカーを問題なく書く。
        resetSessionTranscriptIndexCacheForTest();
        const inBudgetPage = await newReader().readPage(managedBudgetSid, {
          limit: 10,
        });
        expect(inBudgetPage.records).toHaveLength(3);
        expect(await newReader().getLastUserPromptAt(managedBudgetSid)).toBe(
          m3.timestamp,
        );
        const savedManagedSidecar = JSON.parse(
          await fs.readFile(managedSidecarPath, 'utf8'),
        );
        expect(savedManagedSidecar.managed).toBe(true);
        expect(savedManagedSidecar.lastUserPromptAt).toBe(m3.timestamp);
      } finally {
        bodyReadSpy.mockRestore();
      }
    });
  });
});

// 【補足】isReplayTurnStartType の単体テスト。再生時に「ターンの開始」とみなすレコード種別の判定関数。
describe('isReplayTurnStartType', () => {
  // 【補足】ターン途中（mid-turn）でない user レコードだけをターン開始として扱うことを検証する。
  it('treats only non-mid-turn user records as turn starts', () => {
    expect(isReplayTurnStartType('user', undefined)).toBe(true);
    expect(isReplayTurnStartType('user', 'slash_command')).toBe(true);
    expect(isReplayTurnStartType('user', 'realtime_message')).toBe(true);
    expect(isReplayTurnStartType('user', 'mid_turn_user_message')).toBe(false);
    expect(isReplayTurnStartType('user', 'notification')).toBe(false);
    expect(isReplayTurnStartType('user', 'cron')).toBe(false);
    expect(isReplayTurnStartType('user', 'goal_runtime')).toBe(false);
    expect(isReplayTurnStartType('assistant', undefined)).toBe(false);
    expect(isReplayTurnStartType(undefined, undefined)).toBe(false);
  });
});
