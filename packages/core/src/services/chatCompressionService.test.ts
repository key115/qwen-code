/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: chatCompressionService.ts（会話履歴の圧縮サービス）のユニットテスト。
// 圧縮（compaction）とは、会話履歴がコンテキストウィンドウ（モデルが一度に読めるトークン数）を
// 圧迫したときに、古い履歴を LLM で要約して置き換える処理のこと。ここでは主に次を検証する:
// - しきい値判定（computeThresholds / cheap-gate）と連続失敗によるサーキットブレーカー
// - PreCompact / PostCompact フックの発火と、フックから渡される追加指示の扱い
// - 要約サイドクエリ（runSideQuery）のリクエスト形（キャッシュ共有経路 / cold 経路）と出力トークン予算
// - 要約の検証（空・切り詰め・膨張の拒否）と、圧縮後履歴の組み立て（保持する末尾ターン等）
// - コンテキスト長超過エラー時の縮小リトライ（issue #7960 / #9455 など）
// LLM 呼び出しはすべてモック（vi.spyOn / vi.fn）で置き換えており、実際のネットワーク通信は行わない。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChatCompressionService,
  firePostCompact,
  COMPACT_MAX_OUTPUT_TOKENS,
  COMPACTION_BUDGET_SAFETY_MARGIN,
  computeCompactionOutputBudget,
  computeThresholds,
  isBelowCompactionWarn,
  MAX_CONSECUTIVE_FAILURES,
  MAX_HOOK_INSTRUCTIONS_CHARS,
  MIN_COMPACTION_OUTPUT_TOKENS,
  PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP,
} from './chatCompressionService.js';
import type { CompressOptions } from './chatCompressionService.js';
import type { Content, Part } from '@google/genai';
import { CompressionStatus, isCompressionFailureStatus } from '../core/turn.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { LlmChat } from '../core/llm-chat.js';
import type { ChatRecordingService } from './chatRecordingService.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type {
  BaseLlmClient,
  GenerateTextOptions,
} from '../core/baseLlmClient.js';
import { AuthType } from '../core/contentGenerator.js';
import {
  DefaultHookOutput,
  PreCompactTrigger,
  PostCompactTrigger,
} from '../hooks/types.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import * as postCompactModule from './postCompactAttachments.js';
import { buildCompactionTranscriptHint } from './compaction-transcript-hint.js';
import * as slimmingModule from './compactionInputSlimming.js';
import { logChatCompression } from '../telemetry/loggers.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { getAutoMemorySnapshot } from '../memory/request-context.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../memory/request-context.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import { detectTurnInterruption } from '../core/turn-interruption.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】vi.mock() はモジュール全体を自動モックに置き換える（Java の Mockito で static をモックするイメージ）。
// トークン上限（tokenLimit）や UI テレメトリの直近トークン数をテストごとに自由に差し替えるため。
vi.mock('../telemetry/uiTelemetry.js');
vi.mock('../core/tokenLimits.js');
vi.mock('../telemetry/loggers.js');

/** Lines the service writes through its module-level COMPRESSION logger. （サービスがモジュールレベルの COMPRESSION ロガー経由で出力するデバッグ行を貯める配列） */
const compressionDebugLines = vi.hoisted(() => [] as string[]);
// 【補足】vi.hoisted() で作った配列は vi.mock() のファクトリ（モジュール読み込み時に実行される）からも
// 参照できる。下の vi.mock は本物の debugLogger を読み込みつつ、タグが 'COMPRESSION' のロガーの
// debug() 出力だけを compressionDebugLines に横取りする。ログ内容をアサーションするテストで使う。
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...original,
    createDebugLogger: (tag?: string) => {
      const logger = original.createDebugLogger(tag);
      return {
        ...logger,
        debug: (...args: unknown[]) => {
          if (tag === 'COMPRESSION') {
            compressionDebugLines.push(args.map(String).join(' '));
          }
        },
      };
    },
  };
});

// 【補足】compress() の戻り値型（Promise の中身）を取り出す型エイリアス。
// Awaited<ReturnType<...>> は「メソッドの戻り値型から Promise を剥がした型」を表す TypeScript のユーティリティ型。
type CompressResult = Awaited<ReturnType<ChatCompressionService['compress']>>;

/** Alternating user/model text turns, starting with the user. （user から始めて user/model のテキストターンを交互に並べた履歴を作る） */
const turns = (...texts: string[]): Content[] =>
  texts.map((text, i) => {
    const entry = i % 2 ? modelText(text) : userText(text);
    if (entry.role === 'user') markApiHistoryPrompt(entry, `prompt-${i}`);
    return entry;
  });
/** The first `n` of the `msg1`..`msg4` turns. （`msg1`..`msg4` のうち先頭 `n` 個のターンを返す） */
const msgs = (n = 4) => turns(...['msg1', 'msg2', 'msg3', 'msg4'].slice(0, n));
/** Side-query usage; every fixture here has total = prompt + candidates. （サイドクエリの usage（トークン使用量）を作る。ここではどのフィクスチャも total = prompt + candidates） */
const usage = (promptTokenCount: number, candidatesTokenCount: number) => ({
  promptTokenCount,
  candidatesTokenCount,
  totalTokenCount: promptTokenCount + candidatesTokenCount,
});
const resolvedFn = () => vi.fn().mockResolvedValue(undefined);
/** Stub runSideQuery to resolve `{ text, usage }`. （runSideQuery をスタブし `{ text, usage }` を返させる） */
const spySideQuery = (text: string, u: object) =>
  vi
    .spyOn(sideQueryModule, 'runSideQuery')
    .mockResolvedValue({ text, usage: u } as never);

// 【補足】よく使うアサーションの共通化。expectNoNewHistory は「指定ステータスで、履歴は差し替えない（null）」、
// expectCompressed は「圧縮成功（COMPRESSED）で新しい履歴が返った」ことを確認する。
function expectNoNewHistory(result: CompressResult, status: CompressionStatus) {
  expect(result.info.compressionStatus).toBe(status);
  expect(result.newHistory).toBeNull();
}

function expectCompressed(result: CompressResult) {
  expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  expect(result.newHistory).not.toBeNull();
}

/** Chat whose getHistory and getHistoryShallow share one mock. （getHistory と getHistoryShallow が同じモックを共有するチャットを作る） */
function fakeChat(history: Content[]): LlmChat {
  const getHistory = vi.fn().mockReturnValue(history);
  return { getHistory, getHistoryShallow: getHistory } as unknown as LlmChat;
}

/**
 * Config for the suites that build their own chat. Optional accessors the
 * service probes with `?.()` (getCompactionModel, getBackgroundTaskRegistry)
 * stay absent unless passed in `extra`; `sessionStart` adds the
 * fireSessionStartEvent stub some suites carried.
 *
 * 日本語
 * 自前でチャットを組み立てるスイート向けの Config モック。サービスが `?.()` で存在確認しながら
 * 呼ぶ任意のアクセサ（getCompactionModel, getBackgroundTaskRegistry）は、`extra` で渡さない限り
 * 存在しないままにする。`sessionStart` を指定すると、一部のスイートが持っていた
 * fireSessionStartEvent のスタブを追加する。
 * 【補足】`as unknown as Config` は、必要なメソッドだけを持つオブジェクトを Config 型として扱うための
 * 二段キャスト（Java の強制ダウンキャストに近いが、実行時チェックは一切ない）。
 */
function fakeConfig(
  o: {
    contextWindowSize?: number;
    hookSystem?: unknown;
    sessionStart?: boolean;
    threshold?: number;
    approvalMode?: string;
    warn?: ReturnType<typeof vi.fn>;
    extra?: Record<string, unknown>;
  } = {},
): Config {
  return {
    getChatCompression: vi.fn(),
    getAutoCompactThreshold: vi.fn().mockReturnValue(o.threshold),
    getBaseLlmClient: vi.fn(),
    getContentGeneratorConfig: vi
      .fn()
      .mockReturnValue({ contextWindowSize: o.contextWindowSize ?? 200_000 }),
    getHookSystem: vi.fn().mockReturnValue(
      o.hookSystem ?? {
        ...(o.sessionStart ? { fireSessionStartEvent: resolvedFn() } : {}),
        firePreCompactEvent: resolvedFn(),
        firePostCompactEvent: resolvedFn(),
      },
    ),
    getModel: () => 'test-model',
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getApprovalMode: () => o.approvalMode ?? 'default',
    getDebugLogger: () => ({ warn: o.warn ?? vi.fn(), debug: vi.fn() }),
    getTargetDir: () => '/tmp/test-workspace',
    ...o.extra,
  } as unknown as Config;
}

/** compress() on a fresh service: forced at 180K tokens unless overridden. （新しいサービスで compress() を呼ぶ。上書きしない限り force=true・180K トークン） */
function compressWith(
  chat: LlmChat,
  config: Config,
  o: Partial<CompressOptions> = {},
) {
  return new ChatCompressionService().compress(chat, {
    promptId: 'p',
    force: true,
    config,
    consecutiveFailures: 0,
    originalTokenCount: 180_000,
    ...o,
  });
}

/**
 * Unforced compress() of two turns (non-empty, so a passing gate reaches the
 * side-query); asserts whether the cheap-gate let it through.
 *
 * 日本語
 * 2 ターン（空でないので、ゲートを通過すればサイドクエリまで到達する）を force なしで compress() し、
 * cheap-gate（安価な事前判定）が通したかどうかをアサーションする。
 * 【補足】fires=true なら要約サイドクエリが呼ばれ NOOP 以外になること、false なら呼ばれず NOOP になることを確認する。
 */
async function expectGate(
  fires: boolean,
  contextWindowSize: number,
  originalTokenCount: number,
  o: {
    summary?: [string, object];
    threshold?: number;
    pendingUserMessage?: Content;
  } = {},
) {
  const { summary = ['s', {}], threshold, ...extra } = o;
  const spy = spySideQuery(...summary);
  const result = await compressWith(
    fakeChat(msgs(2)),
    fakeConfig({ contextWindowSize, sessionStart: true, threshold }),
    { force: false, originalTokenCount, ...extra },
  );
  if (fires) {
    expect(spy).toHaveBeenCalled();
    expect(result.info.compressionStatus).not.toBe(CompressionStatus.NOOP);
  } else {
    expect(spy).not.toHaveBeenCalled();
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
  }
}

// 【補足】よく使う要約フィクスチャ: <state_snapshot> 形式の要約テキストと usage（prompt 1000 / 出力 500）。
const SNAPSHOT_SUMMARY: [string, object] = [
  '<state_snapshot>summary</state_snapshot>',
  usage(1000, 500),
];

// 【補足】getAutoMemoryContext() が返す「リクエスト時だけ付与されるメモリカタログ」の目印文字列。
// 要約リクエストや圧縮後履歴に混入しない／するべき箇所を検証するテストで使う。
const REQUEST_ONLY_CATALOG = 'request-only managed-memory catalog';

// 【補足】メインスイート: サーキットブレーカー、しきい値、要約の検証、フック連携など compress() の基本動作を検証する。
// beforeEach で最小限のチャット/Config モックを毎回作り直し、tokenLimit=1000・直近トークン数=500 を既定にしている。
describe('ChatCompressionService', () => {
  let service: ChatCompressionService;
  let mockChat: LlmChat;
  let mockConfig: Config;
  const mockPromptId = 'test-prompt-id';
  let mockGetHookSystem: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    service = new ChatCompressionService();
    mockChat = {
      getHistory: vi.fn(),
      getHistoryShallow: vi.fn((curated?: boolean) =>
        mockChat.getHistory(curated),
      ),
      appendSystemInstruction: vi.fn(),
    } as unknown as LlmChat;
    mockGetHookSystem = vi.fn().mockReturnValue({ isManaged: () => false });
    mockConfig = {
      getChatCompression: vi.fn(),
      getAutoMemoryContext: () => REQUEST_ONLY_CATALOG,
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn(),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getHookSystem: mockGetHookSystem,
      getModel: () => 'test-model',
      getCompactionModel: vi.fn(),
      getFastModel: vi.fn(),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
      }),
      getTargetDir: () => '/tmp/test-workspace',
    } as unknown as Config;

    vi.mocked(tokenLimit).mockReturnValue(1000);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(500);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** compress() with this suite's defaults: unforced, telemetry token count. （このスイートの既定値で compress() を呼ぶ: force なし、トークン数はテレメトリの値） */
  const run = (o: Partial<CompressOptions> = {}) =>
    service.compress(mockChat, {
      promptId: mockPromptId,
      force: false,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount:
        o.originalTokenCount ?? uiTelemetryService.getLastPromptTokenCount(),
      ...o,
    });

  // 【補足】Content Generator 設定の contextWindowSize（コンテキストウィンドウのサイズ）を差し替える。
  function setWindow(contextWindowSize: number) {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'gemini-pro',
      contextWindowSize,
    } as unknown as ReturnType<typeof mockConfig.getContentGeneratorConfig>);
  }

  /** Point getBaseLlmClient at a generateText resolving `{ text, usage }`. （getBaseLlmClient を、`{ text, usage }` を返す generateText に向ける） */
  function mockGenerate(text: string, u?: object) {
    const generateText = vi.fn().mockResolvedValue({ text, usage: u });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** Seed the history and telemetry token count (and window, if given). （履歴とテレメトリのトークン数（指定があればウィンドウも）を仕込む） */
  function arrange(history: Content[], tokens: number, window?: number) {
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(
      tokens,
    );
    if (window !== undefined) setWindow(window);
  }

  /** Forced run: newTokenCount = 100 - (1100 - 1000) + 50 = 50 <= 100. （force 実行のフィクスチャ: newTokenCount = 100 - (1100 - 1000) + 50 = 50 <= 100） */
  function arrangeForced(text = 'Summary') {
    arrange(msgs(), 100);
    return mockGenerate(text, usage(1100, 50));
  }

  /**
   * Auto-run fixture: newTokenCount = 28000 - (1600 - 1000) + 50 = 27450.
   * A realistic 32K window: a 1000-token window floors the side-query output
   * budget to 1 (issue #7960 clamp), and the truncation guard rightly rejects
   * any output at a 1-token cap. 32K keeps the budget at the 20K ceiling.
   *
   * 日本語
   * 自動（auto）実行用フィクスチャ: newTokenCount = 28000 - (1600 - 1000) + 50 = 27450。
   * 現実的な 32K ウィンドウを使う。1000 トークンのウィンドウだとサイドクエリの出力予算が 1 まで
   * 切り下げられ（issue #7960 のクランプ）、切り詰め（truncation）ガードが 1 トークン上限の出力を
   * 正しく拒否してしまう。32K なら予算は上限の 20K に保たれる。
   * 【補足】newTokenCount の式は「元のトークン数 −（要約リクエストの prompt − 要約前の system 等の固定分）+ 要約の出力」
   * という概算で、圧縮後の推定トークン数を表す。
   */
  function arrangeAuto(text = 'Summary') {
    arrange(msgs(), 28_000, 32_000);
    return mockGenerate(text, usage(1600, 50));
  }

  /** Replace the debug logger; returns its warn/debug spies. （デバッグロガーを差し替え、warn/debug のスパイを返す） */
  function stubLogger() {
    const logger = { warn: vi.fn(), debug: vi.fn() };
    (
      mockConfig as unknown as { getDebugLogger: () => typeof logger }
    ).getDebugLogger = () => logger;
    return logger;
  }

  it('should return NOOP if history is empty', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue([]);
    expectNoNewHistory(await run(), CompressionStatus.NOOP);
  });

  it('should return NOOP when consecutiveFailures has hit the breaker and not forced', async () => {
    // A non-zero originalTokenCount proves the breaker-NOOP path forwards it
    // rather than zeroing the field (R4-1). Telemetry consumers rely on this
    // to tell "breaker tripped at N tokens" from "empty session".
    // 日本語
    // originalTokenCount を 0 以外にしておくことで、ブレーカーによる NOOP 経路がこの値を 0 にせず
    // そのまま引き継ぐことを証明する（R4-1）。テレメトリの利用側はこれで
    // 「N トークン時点でブレーカーが作動した」と「空のセッション」を区別している。
    arrange(turns('hi'), 120_000);
    const result = await run({ consecutiveFailures: MAX_CONSECUTIVE_FAILURES });
    expectNoNewHistory(result, CompressionStatus.NOOP);
    expect(result.info.originalTokenCount).toBe(120_000);
    expect(result.info.newTokenCount).toBe(120_000);
  });

  it('falls through when consecutiveFailures is below the breaker threshold', async () => {
    // At MAX-1 the breaker must NOT trip; force=true bypasses the token check.
    // Reaching chat.getHistory(true) (the curated-history clone after the
    // cheap-gate) proves we fell through: a tripped breaker returns first.
    // 日本語
    // MAX-1 ではブレーカーは作動してはならない。force=true はトークン判定をバイパスする。
    // chat.getHistory(true)（cheap-gate の後に行うキュレーション済み履歴のクローン取得）に到達すれば、
    // 処理が先へ進んだ証明になる（作動したブレーカーはそれより前に return する）。
    vi.mocked(mockChat.getHistory).mockReturnValue(turns('hi'));
    await run({
      force: true,
      consecutiveFailures: MAX_CONSECUTIVE_FAILURES - 1,
    });
    expect(mockChat.getHistory).toHaveBeenCalledWith(true);
  });

  it('trips the circuit breaker only when consecutiveFailures has reached MAX_CONSECUTIVE_FAILURES', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue(turns('hi'));
    // At exactly MAX (unforced) -> NOOP at cheap-gate.
    // ちょうど MAX（force なし）なら cheap-gate で NOOP になる。
    const tripped = await run({
      consecutiveFailures: MAX_CONSECUTIVE_FAILURES,
    });
    expect(tripped.info.compressionStatus).toBe(CompressionStatus.NOOP);

    // force=true bypasses the breaker even when tripped and reaches the
    // curated-history clone.
    // 日本語
    // force=true なら、ブレーカーが作動中でもバイパスしてキュレーション済み履歴のクローン取得まで進む。
    vi.mocked(mockChat.getHistory).mockClear();
    vi.mocked(mockChat.getHistory).mockReturnValue(turns('hi'));
    await run({ force: true, consecutiveFailures: MAX_CONSECUTIVE_FAILURES });
    expect(mockChat.getHistory).toHaveBeenCalledWith(true);
  });

  it('should return NOOP if under token threshold and not forced', async () => {
    // Default 0.85; window 1000 is degenerate → auto = 850. 600 < 850, so NOOP.
    // 既定 0.85。ウィンドウ 1000 は縮退ケースなので auto = 850。600 < 850 なので NOOP。
    arrange(turns('hi'), 600);
    expectNoNewHistory(await run(), CompressionStatus.NOOP);
  });

  // 【補足】#13004: メモリ抽出（memory extraction）用に保留（parked）していた履歴スナップショットは、
  // 圧縮で履歴が縮むと位置がずれて無効になる。そのため圧縮が確定したら invalidatePendingExtract() で
  // 破棄すること、および縮まなかった場合やフォークしたチャットでは破棄しないことを以下 3 テストで確認する。
  it('#13004: drops a parked memory-extraction snapshot when the shrink is decided', async () => {
    const invalidatePendingExtract = vi.fn();
    Object.assign(mockConfig, {
      getMemoryManager: () => ({ invalidatePendingExtract }),
      getSessionId: () => 'sess-compact',
    });
    arrangeAuto();
    expectCompressed(await run());
    expect(invalidatePendingExtract).toHaveBeenCalledWith(
      'sess-compact',
      mockConfig,
    );
  });

  // Regression (#13004 R18-3): `compress()` runs per chat, while the cadence
  // entry is per session. A forked chat shares the session's Config instance,
  // so its own shrink must not drop a snapshot cut from the session's history.
  // 日本語
  // 回帰テスト（#13004 R18-3）: `compress()` はチャット単位で実行されるが、抽出の周期管理エントリは
  // セッション単位。フォークしたチャットはセッションの Config インスタンスを共有するので、
  // フォーク側の縮小で、セッション本体の履歴から切り出したスナップショットを捨ててはならない。
  it('#13004: keeps the parked snapshot when a forked chat compacts', async () => {
    const invalidatePendingExtract = vi.fn();
    Object.assign(mockConfig, {
      getMemoryManager: () => ({ invalidatePendingExtract }),
      getSessionId: () => 'sess-compact',
    });
    mockChat.isForkedChat = true;
    arrangeAuto();
    expectCompressed(await run());
    expect(invalidatePendingExtract).not.toHaveBeenCalled();
  });

  it('#13004: keeps the parked memory-extraction snapshot when nothing shrinks', async () => {
    const invalidatePendingExtract = vi.fn();
    Object.assign(mockConfig, {
      getMemoryManager: () => ({ invalidatePendingExtract }),
      getSessionId: () => 'sess-compact',
    });
    arrange(turns('hi'), 600);
    expectNoNewHistory(await run(), CompressionStatus.NOOP);
    expect(invalidatePendingExtract).not.toHaveBeenCalled();
  });

  // 【補足】スクリーンショット超過トリガーのテスト。ツール結果に含まれる画像（スクリーンショット）の数が
  // しきい値に達したら、トークン数が自動圧縮しきい値未満でも圧縮を発火させる機能を検証する。
  // 画像は 1 枚あたりのトークンが大きく、溜まるとリクエストが重くなるため設けられている。
  // 環境変数 QWEN_COMPACT_* が設定より優先されるので、各テストの前後で必ず削除して干渉を防ぐ。
  describe('screenshot-overflow trigger', () => {
    const SCREENSHOT_ENV = [
      'QWEN_COMPACT_SCREENSHOT_TRIGGER',
      'QWEN_COMPACT_SCREENSHOT_THRESHOLD',
      'QWEN_COMPACT_MAX_RECENT_FILES',
      'QWEN_COMPACT_MAX_RECENT_IMAGES',
    ];
    beforeEach(() => {
      for (const k of SCREENSHOT_ENV) delete process.env[k];
    });
    afterEach(() => {
      for (const k of SCREENSHOT_ENV) delete process.env[k];
    });

    // 4-entry history whose single tool result nests `imageCount`
    // screenshots inside functionResponse.parts (the real shape from
    // coreToolScheduler.convertToFunctionResponse).
    // 日本語
    // 4 エントリの履歴。唯一のツール結果の functionResponse.parts の中に `imageCount` 枚の
    // スクリーンショットが入れ子で入っている（coreToolScheduler.convertToFunctionResponse が作る実際の形）。
    function historyWithToolImages(imageCount: number): Content[] {
      const imageParts = Array.from({ length: imageCount }, (_, i) => ({
        inlineData: { mimeType: 'image/png', data: `shot${i}` },
      }));
      return [
        userText('take screenshots'),
        content(
          'model',
          fnCall('mcp__node-repl__node_repl', { app: 'Safari' }),
        ),
        content('user', {
          functionResponse: {
            name: 'mcp__node-repl__node_repl',
            response: { output: '' },
            parts: imageParts,
          } as unknown as NonNullable<
            Content['parts']
          >[number]['functionResponse'],
        }),
        modelText('captured'),
      ];
    }

    // Unforced run at 50K tokens on a 128K window (auto ≈ 95K): the token gate
    // alone would NOOP, so only the screenshot trigger can force compression.
    // 日本語
    // 128K ウィンドウで 50K トークンの force なし実行（auto ≈ 95K）。トークンのゲートだけなら NOOP になるので、
    // 圧縮を強制できるのはスクリーンショットトリガーだけ、という状況を作る。
    async function runWithImages(
      imageCount: number,
      enableScreenshotTrigger: boolean,
      screenshotTriggerThreshold: number,
    ) {
      vi.mocked(mockChat.getHistory).mockReturnValue(
        historyWithToolImages(imageCount),
      );
      vi.mocked(mockConfig.getChatCompression).mockReturnValue({
        enableScreenshotTrigger,
        screenshotTriggerThreshold,
      } as ReturnType<typeof mockConfig.getChatCompression>);
      setWindow(128_000);
      const generateText = mockGenerate('Summary', usage(49_000, 1_500));
      return {
        generateText,
        result: await run({ originalTokenCount: 50_000 }),
      };
    }

    it('fires compaction when tool-image count reaches the threshold, even below the token threshold', async () => {
      const { generateText, result } = await runWithImages(3, true, 3);
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(generateText).toHaveBeenCalled();
      // Compression streams so a slow inference keeps the HTTP connection
      // alive behind a BFF gateway whose proxy_read_timeout would otherwise
      // kill the non-streaming request (issue #5861).
      // 日本語
      // 圧縮はストリーミングで行う。推論が遅くても HTTP 接続を生かし続けるためで、そうしないと
      // BFF ゲートウェイの proxy_read_timeout が非ストリーミングのリクエストを切断してしまう（issue #5861）。
      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({ stream: true }),
      );
      // image_overflow (not token_limit) keeps the UI notice accurate when
      // it fired below the token threshold.
      // 日本語
      // トークンしきい値未満で発火した場合、triggerReason を token_limit ではなく image_overflow にすることで
      // UI の通知文言を正確に保つ。
      expect(result.info.triggerReason).toBe('image_overflow');
    });

    it('does NOT fire when the trigger is disabled (NOOP below token threshold despite many images)', async () => {
      const { generateText, result } = await runWithImages(20, false, 3);
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(generateText).not.toHaveBeenCalled();
    });

    it('does NOT fire when tool-image count is below the threshold', async () => {
      const { generateText, result } = await runWithImages(2, true, 50);
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(generateText).not.toHaveBeenCalled();
    });

    it('reads threshold + enable flag from QWEN_COMPACT_* env over settings', async () => {
      // Settings would NOT trigger (threshold 50); env lowers it to 4 and
      // force-enables, so the env values must win.
      // 日本語
      // 設定値（しきい値 50）では発火しない。環境変数でしきい値を 4 に下げ、有効化も強制するので、
      // 環境変数の値が勝つ必要がある。
      process.env['QWEN_COMPACT_SCREENSHOT_TRIGGER'] = 'true';
      process.env['QWEN_COMPACT_SCREENSHOT_THRESHOLD'] = '4';
      const { generateText, result } = await runWithImages(4, false, 50);
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(generateText).toHaveBeenCalled();
      // image_overflow, not token_limit (see above). （token_limit ではなく image_overflow。上記参照）
      expect(result.info.triggerReason).toBe('image_overflow');
    });
  });

  it('treats an all-<analysis> summary as empty (no [Summary unavailable] silent success)', async () => {
    // The side-query returns ONLY an <analysis> block (no <state_snapshot>):
    // the raw body is non-empty but strips to nothing. isSummaryEmpty must
    // check the STRIPPED summary so this takes the FAILED_EMPTY path instead
    // of "succeeding" with `[Summary unavailable]` as the agent's only context.
    // 日本語
    // サイドクエリが <analysis> ブロックだけを返す（<state_snapshot> がない）ケース。
    // 生の本文は空でないが、分析ブロックを除くと何も残らない。isSummaryEmpty は「除去後」の要約を
    // 判定しなければならず、そうすることで、エージェントに残る唯一の文脈が `[Summary unavailable]` という
    // 「成功扱い」になるのを防ぎ、FAILED_EMPTY 経路に進ませる。
    vi.mocked(mockChat.getHistory).mockReturnValue(
      turns('do the thing', 'working', 'continue', 'more'),
    );
    mockGenerate(
      '<analysis>thinking, but I never produced a state_snapshot</analysis>',
      usage(49_000, 200),
    );
    expectNoNewHistory(
      await run({ force: true, originalTokenCount: 100_000 }),
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
  });

  it('manual /compress strips a trailing orphaned functionCall from the post-compact history', async () => {
    // History ends with model+functionCall and NO functionResponse (an
    // interrupted tool call). Manual /compress has no pending response, so
    // keeping it would emit model[fc] then the next user text turn → API 400.
    // 日本語
    // 履歴の最後が model+functionCall で、対応する functionResponse がない（ツール呼び出しが中断された）。
    // 手動の /compress には保留中のレスポンスがないので、これを残すと model[fc] の直後に次の user テキストが
    // 続く形になり、API が 400 エラーを返す。そのため圧縮後履歴から除去されることを確認する。
    vi.mocked(mockChat.getHistory).mockReturnValue([
      userText('read the file'),
      content('model', fnCall('read_file', { file_path: '/x.ts' })),
    ]);
    mockGenerate(
      '<state_snapshot><primary_request_and_intent>read</primary_request_and_intent></state_snapshot>',
      usage(49_000, 1_500),
    );

    // force → compactTrigger 'manual' （force → compactTrigger は 'manual' になる）
    const result = await run({ force: true, originalTokenCount: 100_000 });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    const last = result.newHistory!.at(-1)!;
    const lastIsOrphanFc =
      last.role === 'model' && (last.parts ?? []).some((p) => !!p.functionCall);
    expect(lastIsOrphanFc).toBe(false);
  });

  it('degrades to summary+ack (folding trailing fc) when composePostCompactHistory throws', async () => {
    // A restoration-assembly throw must NOT escape to sendMessageStream
    // (which would crash the turn AND bypass the COMPRESSION_FAILED breaker).
    // It degrades to a valid post-compact history; an auto-compaction trailing
    // functionCall is folded into the ack so a pending functionResponse keeps
    // its match (and the trailing turn's text is dropped, per the composer).
    // 日本語
    // 復元処理（restoration）の組み立てで例外が出ても、sendMessageStream まで伝播させてはならない
    // （伝播するとターンがクラッシュし、さらに COMPRESSION_FAILED によるブレーカーのカウントも迂回してしまう）。
    // 代わりに有効な圧縮後履歴へ縮退（degrade）する。自動圧縮で末尾に残った functionCall は ack（了解応答）に
    // 畳み込まれるので、保留中の functionResponse との対応が保たれる（末尾ターンのテキストは composer の仕様どおり捨てる）。
    vi.mocked(mockChat.getHistory).mockReturnValue([
      ...turns('go', 'thinking', 'go on'),
      content(
        'model',
        { text: 'let me read it' },
        fnCall('read_file', { file_path: '/x.ts' }),
      ),
    ]);
    mockGenerate(
      '<state_snapshot><primary_request_and_intent>x</primary_request_and_intent></state_snapshot>',
      usage(49_000, 1_500),
    );
    const composeSpy = vi
      .spyOn(postCompactModule, 'composePostCompactHistory')
      .mockRejectedValue(new Error('EACCES: simulated disk failure'));

    const result = await run({
      force: true,
      trigger: 'auto', // keep the trailing fc (manual would strip it) （末尾の fc を保持させる。manual なら除去される）
      originalTokenCount: 100_000,
      getExistingTranscriptPath: async () => '/project/chat.jsonl',
    });

    expect(composeSpy).toHaveBeenCalled();
    // Degraded success — not an escape, not a compression failure. （縮退した成功。例外の伝播でも圧縮失敗でもない）
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.[0].parts?.[0].text).toContain(
      buildCompactionTranscriptHint('/project/chat.jsonl'),
    );
    const last = result.newHistory![result.newHistory!.length - 1];
    expect(last.role).toBe('model');
    expect(last.parts?.some((p) => p.text)).toBe(true); // ack text （ack のテキスト）
    expect(last.parts?.some((p) => !!p.functionCall)).toBe(true); // folded fc （畳み込まれた fc）
    const ackText = (last.parts ?? [])
      .map((p) => (p as { text?: string }).text ?? '')
      .join(' ');
    expect(ackText).not.toContain('let me read it'); // trailing text dropped （末尾ターンのテキストは捨てられる）
  });

  it('silently ignores the deprecated chatCompression.contextPercentageThreshold = 0 (no longer disables compaction)', async () => {
    // Pre-PR #4168, contextPercentageThreshold = 0 NOOPed compress() at the
    // cheap-gate. The field was removed from ChatCompressionSettings; stale
    // settings.json values must be ignored without suppressing the gate, so
    // drive the unforced path above auto and verify the side-query fires.
    // 128K window → auto = 0.85 × 128K ≈ 108.8K; originalTokenCount 110K crosses.
    // 日本語
    // PR #4168 より前は、contextPercentageThreshold = 0 にすると cheap-gate で compress() が NOOP になっていた。
    // このフィールドは ChatCompressionSettings から削除されたので、settings.json に古い値が残っていても
    // ゲートを抑止せず無視しなければならない。そこで auto を超える force なしの経路を通し、サイドクエリが発火することを確認する。
    // 128K ウィンドウ → auto = 0.85 × 128K ≈ 108.8K。originalTokenCount 110K はこれを超える。
    arrange(msgs(), 110_000, 128_000);
    // Cast: the deprecated field is no longer in ChatCompressionSettings.
    // キャスト: 非推奨フィールドはもう ChatCompressionSettings 型に存在しないため。
    vi.mocked(mockConfig.getChatCompression).mockReturnValue({
      contextPercentageThreshold: 0,
    } as unknown as ReturnType<typeof mockConfig.getChatCompression>);
    // Realistic usage so the inflation guard doesn't fire:
    //   newTokens = max(0, 100000 - (99000 - 1000) + 1500) = 3500 → COMPRESSED
    // 膨張ガード（inflation guard: 圧縮後の方が大きくなる場合に拒否する仕組み）が発火しない現実的な usage:
    //   newTokens = max(0, 100000 - (99000 - 1000) + 1500) = 3500 → COMPRESSED
    const generateText = mockGenerate('Summary', usage(99_000, 1500));

    const result = await run();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(generateText).toHaveBeenCalled();
    // Crossed the token threshold (not the screenshot trigger) → token_limit.
    // スクリーンショットトリガーではなくトークンしきい値を超えたので token_limit。
    expect(result.info.triggerReason).toBe('token_limit');
  });

  it('should compress if over token threshold', async () => {
    const generateText = arrangeAuto();

    const result = await run();

    expectCompressed(result);
    // The retained operation was never subtracted; only new temporal context is added.
    // 保持した操作（retained operation）は差し引かれていない。新たに加わるのは時間的なコンテキスト（リマインダー）だけ。
    const reminderTokens = Math.ceil(
      result.newHistory![2].parts!.at(-1)!.text!.length / 4,
    );
    expect(result.info.newTokenCount).toBe(27_450 + reminderTokens);
    // postProcessSummary appends the resume trailer to the summary body,
    // so it's "Summary\n\n<trailer>" rather than a strict equality.
    // 日本語
    // postProcessSummary は要約本文の後ろに再開用トレーラー（resume trailer）を付けるので、
    // 厳密一致ではなく "Summary\n\n<trailer>" を含むかで判定する。
    expect(result.newHistory![0].parts![0].text).toContain('Summary');
    expect(generateText).toHaveBeenCalled();
    expect(mockGetHookSystem).toHaveBeenCalled();
  });

  // 【補足】getHistory() は履歴のディープコピーを返すため、巨大なツール出力（ここでは 1MB）があると
  // コピーだけでメモリと時間を浪費する。圧縮処理は浅いコピー（getHistoryShallow）だけを使うことを確認する。
  it('does not deep-clone full history while compressing', async () => {
    vi.mocked(mockChat.getHistory).mockImplementation(() => {
      throw new Error('getHistory should not be called by compression');
    });
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue([
      userText('review this PR'),
      content('model', fnCall('read_file', { path: 'large.ts' }, 'read-1')),
      content(
        'user',
        fnResponse('read_file', { output: 'x'.repeat(1024 * 1024) }, 'read-1'),
      ),
      modelText('analysis'),
    ]);
    // The window must comfortably exceed the ~256K-token estimate of the 1MB
    // tool output, or the issue-#7960 clamp floors the output budget to 1 and
    // the truncation guard rejects the summary.
    // 日本語
    // ウィンドウは 1MB のツール出力の推定 ~256K トークンを十分上回る必要がある。そうでないと
    // issue #7960 のクランプで出力予算が 1 まで切り下げられ、切り詰めガードが要約を拒否してしまう。
    setWindow(1_000_000);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(
      900_000,
    );
    mockGenerate('Summary', usage(1600, 50));

    const result = await run();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(mockChat.getHistory).not.toHaveBeenCalled();
    expect(mockChat.getHistoryShallow).toHaveBeenCalledWith(true);
  });

  it('should force compress even if under threshold', async () => {
    arrangeForced();
    expectCompressed(await run({ force: true }));
  });

  it('does not append SessionStart additionalContext after successful compression', async () => {
    const generateText = arrangeForced();
    await run({ force: true });
    expect(generateText).toHaveBeenCalled();
  });

  // 【補足】メモリカタログはメインのリクエスト時だけ付与される情報なので、要約サイドクエリに混入させない
  // （混入すると要約に取り込まれて、以後の履歴に恒久的に残ってしまう）。
  it('keeps the request-only memory catalog out of the compaction side query', async () => {
    const generateText = arrangeForced();

    await run({ force: true });

    expect(generateText).toHaveBeenCalledTimes(1);
    const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
    expect(JSON.stringify(request.contents)).not.toContain(
      REQUEST_ONLY_CATALOG,
    );
  });

  // 【補足】ユーザーが ESC 等で中断したとき、要約生成リクエストも止まるよう AbortSignal（中断シグナル）が渡ることを確認する。
  it('passes abort signal to summary generation', async () => {
    const abortController = new AbortController();
    const generateText = arrangeForced();

    await run({ force: true, signal: abortController.signal });

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: abortController.signal }),
    );
  });

  /** Forced run at 100 tokens; returns the side-query contents, serialized. （100 トークンで force 実行し、サイドクエリの contents を JSON 文字列にして返す） */
  async function sideQueryContents(
    history: Content[],
    o: Partial<CompressOptions> = {},
  ) {
    arrange(history, 100);
    const generateText = mockGenerate('Summary', usage(200, 50));
    await run({ force: true, ...o });
    const call = generateText.mock.calls[0]?.[0] as { contents: Content[] };
    expect(call).toBeDefined();
    return JSON.stringify(call.contents);
  }

  /** A model-side run_shell_command result carrying `output`. （`output` を持つ model 側の run_shell_command 結果を含む履歴） */
  const shellHistory = (output: string): Content[] => [
    userText('context msg'),
    content('model', fnResponse('run_shell_command', { output }, 'tool-1')),
    ...turns('final fresh user message', 'final model reply'),
  ];

  it('strips inline media from side-query contents during compaction', async () => {
    // Wire-up test: a real compaction should call slimCompactionInput
    // before runSideQuery, so the base64 payload never reaches the
    // summary model.
    // 日本語
    // 結線テスト: 実際の圧縮では runSideQuery の前に slimCompactionInput（入力の軽量化）を呼ぶので、
    // base64 の画像データが要約モデルに届くことはない。
    const serialized = await sideQueryContents([
      content(
        'user',
        { text: 'context msg' },
        { inlineData: { mimeType: 'image/png', data: 'AAAA'.repeat(2000) } },
      ),
      modelText('ack'),
      ...turns('final fresh user message', 'final model reply'),
    ]);
    expect(serialized).not.toContain('AAAAAAAA'); // no base64 bytes leaked （base64 バイトが漏れていない）
    expect(serialized).toContain('[image: image/png]'); // placeholder present （プレースホルダーが入っている）
  });

  it('truncates oversized tool-result text in the side-query when the compaction is payload-overflow driven (#10380)', async () => {
    // The side-query travels through the same byte-limited gateway that
    // rejected the main request with a 413, so its tool-result payloads
    // must be trimmed instead of shipped verbatim.
    // 日本語
    // サイドクエリは、メインのリクエストを 413（ペイロード過大）で拒否したのと同じバイト数制限付きゲートウェイを
    // 通るので、ツール結果のペイロードはそのまま送らず切り詰めなければならない。
    const serialized = await sideQueryContents(
      shellHistory('O'.repeat(50_000)),
      { requestPayloadTooLarge: true },
    );
    expect(serialized).not.toContain(
      'O'.repeat(PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + 1),
    );
    expect(serialized).toContain('[...truncated for compaction]');
  });

  // 【補足】413（ペイロード過大）起因の圧縮では、サイドクエリの入力を切り詰めている（slimming）ため、
  // その usage（prompt トークン数）から元の履歴サイズを差し引き計算すると誤る。切り詰め後の usage を
  // 元の履歴の大きさとして扱わず、正の newTokenCount が算出されることを確認する。
  it('does not account payload-overflow compaction from slimmed side-query usage (#10380)', async () => {
    arrange(shellHistory('O'.repeat(50_000)), 100);
    mockGenerate('Summary', usage(2_000, 50));

    const result = await run({ force: true, requestPayloadTooLarge: true });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeGreaterThan(0);
  });

  it('reports payload_overflow as the trigger reason for 413-driven compactions (#10380)', async () => {
    // 413 recoveries fire BELOW the token threshold; reporting 'token_limit'
    // makes the CLI notice claim a token overflow that never happened and
    // pollutes the recorded payload (#10380). A real 413 payload carries a
    // large visible history; the estimate-based accounting only reports a
    // reduction when that history out-sizes the post-compact visible content.
    // 日本語
    // 413 からの回復はトークンしきい値「未満」で発火する。そこで 'token_limit' と報告すると、CLI の通知が
    // 起きてもいないトークン超過を主張し、記録されるペイロードも汚してしまう（#10380）。実際の 413 ペイロードは
    // 大きな可視履歴を持つ。推定ベースの集計は、その履歴が圧縮後の可視コンテンツより大きいときだけ削減を報告する。
    arrange(
      turns(
        `context msg ${'X'.repeat(60_000)}`,
        'ack',
        'final fresh user message',
        'final model reply',
      ),
      90_000,
    );
    // Small output keeps the summary well below the visible-history estimate
    // so the compression reports a reduction.
    // 日本語
    // 出力を小さくして、要約が可視履歴の推定値を十分下回るようにし、圧縮が削減を報告するようにする。
    mockGenerate('Summary', usage(90_000, 50));

    const result = await run({ force: true, requestPayloadTooLarge: true });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.triggerReason).toBe('payload_overflow');
  });

  // 【補足】上の 413 経路との対比: トークン超過による通常の圧縮では、ツール結果テキストを切り詰めずにそのまま要約モデルへ渡す。
  it('keeps tool-result text intact in the side-query for token-driven compactions (#10380)', async () => {
    const hugeOutput = 'O'.repeat(50_000);
    expect(await sideQueryContents(shellHistory(hugeOutput))).toContain(
      hugeOutput,
    );
  });

  it('passes getCompactionModel to runSideQuery for compression', async () => {
    // Compression passes config.getCompactionModel?.() to runSideQuery so it
    // uses the compaction model (falling back to the main model) instead of
    // the expensive main model, reducing cost.
    // See https://github.com/QwenLM/qwen-code/issues/5956
    // 日本語
    // 圧縮では config.getCompactionModel?.() を runSideQuery に渡す。こうして高価なメインモデルではなく
    // 圧縮用モデル（未設定ならメインモデルにフォールバック）を使い、コストを下げる。
    // 参照: https://github.com/QwenLM/qwen-code/issues/5956
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(
      'compaction-model-v1',
    );
    const generateText = arrangeForced();

    await run({ force: true });

    // Thinking is intentionally disabled (per-provider budget semantics are
    // inconsistent) and the output is hard-capped by COMPACT_MAX_OUTPUT_TOKENS
    // so subsequent threshold math has a predictable reserve. maxAttempts=1
    // keeps the call best-effort (next turn re-triggers on failure).
    // 日本語
    // 思考（thinking）は意図的に無効化している（プロバイダーごとに思考予算の意味がバラバラなため）。
    // 出力は COMPACT_MAX_OUTPUT_TOKENS で上限を固定し、後続のしきい値計算で予約分を予測可能にする。
    // maxAttempts=1 で呼び出しをベストエフォートにしている（失敗しても次のターンで再度トリガーされる）。
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'compaction-model-v1',
        maxAttempts: 1,
        config: expect.objectContaining({
          thinkingConfig: { includeThoughts: false },
          maxOutputTokens: 20_000,
        }),
      }),
    );
  });

  // Forced run with getCompactionModel -> `compactionModel` (configured at
  // `window` tokens, if given); asserts the side-query used `model`.
  // 日本語
  // getCompactionModel が `compactionModel` を返す状態（指定があれば `window` トークンのウィンドウで設定済み）で
  // force 実行し、サイドクエリが `model` を使ったことをアサーションするヘルパー。
  async function expectSideQueryModel(
    model: string,
    compactionModel?: string,
    window?: number,
  ) {
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(compactionModel);
    if (window !== undefined) {
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
        { id: compactionModel, contextWindowSize: window },
      ] as never[]);
    }
    const generateText = arrangeForced();
    const result = await run({ force: true, originalTokenCount: 100 });
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ model }),
    );
    return result;
  }

  it('falls back to the main model when compactionModel is not set', async () => {
    // getCompactionModel() returns undefined when compactionModel is unset;
    // the service coalesces to config.getModel() via ?? fallback
    // 日本語
    // compactionModel が未設定なら getCompactionModel() は undefined を返し、
    // サービスは ?? による フォールバックで config.getModel()（メインモデル）を使う。
    await expectSideQueryModel('test-model', undefined);
  });

  // 【補足】圧縮用モデルのウィンドウが小さすぎて要約リクエストが入らない場合は、メインモデルへ戻し、
  // 「too small」の警告（result.info.warning）をユーザー向けに返すことを確認する。
  it('falls back to the main model when the compaction model context window is too small', async () => {
    const result = await expectSideQueryModel('test-model', 'small-model', 1);
    expect(result.info.warning).toBeDefined();
    expect(result.info.warning).toContain('too small');
  });

  it('uses the compaction model when its context window is large enough', async () => {
    const result = await expectSideQueryModel(
      'big-model',
      'big-model',
      200_000,
    );
    expect(result.info.warning).toBeUndefined();
  });

  it("measures the pinned endpoint's window for a same-id compaction pin (#12760)", async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
      { role: 'user', parts: [{ text: 'msg3' }] },
      { role: 'model', parts: [{ text: 'msg4' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(100);
    vi.mocked(tokenLimit).mockReturnValue(1000);
    // Two same-id openai entries; the picker pinned the second (free-quota)
    // endpoint, and getCompactionModel re-attaches its *declared* baseUrl.
    // The guard must measure the pinned entry's 16k window, not the first
    // same-id row's 131k — otherwise the compression is routed to an
    // endpoint whose window the payload exceeds.
    // 日本語
    // 同じ id の openai エントリが 2 つあり、モデルピッカーは 2 つ目（無料枠）のエンドポイントを固定（pin）した。
    // getCompactionModel はその「宣言された」baseUrl を付け直して返す。ガードは、同じ id の最初の行の 131k ではなく、
    // 固定されたエントリの 16k ウィンドウを測らなければならない。さもないと、ペイロードがウィンドウを超える
    // エンドポイントへ圧縮リクエストが送られてしまう。
    // 【補足】'openai:shared\0https://...' は「認証タイプ:モデル id \0 baseUrl」をつないだ内部表現（\0 は区切り文字）。
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(
      'openai:shared\0https://free-quota.example.com/v1',
    );
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      {
        id: 'shared',
        registryBaseUrl: 'https://token-plan.example.com/v1',
        contextWindowSize: 131_072,
      },
      {
        id: 'shared',
        registryBaseUrl: 'https://free-quota.example.com/v1',
        contextWindowSize: 16_384,
      },
    ] as never[]);

    const mockGenerateText = vi.fn().mockResolvedValue({
      text: 'Summary',
      usage: {
        promptTokenCount: 1100,
        candidatesTokenCount: 50,
        totalTokenCount: 1150,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText: mockGenerateText,
    } as unknown as BaseLlmClient);

    const result = await service.compress(mockChat, {
      promptId: mockPromptId,
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount: 100,
    });

    // COMPACT_MAX_OUTPUT_TOKENS (20k) alone exceeds the pinned 16k window.
    // COMPACT_MAX_OUTPUT_TOKENS（20k）だけで、固定された 16k ウィンドウを超えてしまう。
    expect(result.info.warning).toBeDefined();
    expect(result.info.warning).toContain('too small');
    expect(result.info.warning).toContain('16,384');
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'test-model',
      }),
    );
  });

  it('coalesces to the main model (not fastModel) when getCompactionModel returns undefined', async () => {
    vi.mocked(mockConfig.getFastModel).mockReturnValue('fast-model-v1');
    // Must use the main model, NOT the fast model
    // fast モデルではなく、メインモデルを使わなければならない
    await expectSideQueryModel('test-model', undefined);
  });

  it('skips the guard when no explicit compaction model is configured', async () => {
    // getCompactionModel returns the main model (no override configured);
    // even with a tiny window the guard must NOT fire for the main model.
    // 日本語
    // getCompactionModel がメインモデルを返す（上書き設定なし）ケース。ウィンドウがごく小さくても、
    // メインモデルに対してはガードを発火させてはならない。
    const result = await expectSideQueryModel('test-model', 'test-model', 1);
    // No warning — guard was skipped for the main model
    // 警告なし — メインモデルなのでガードはスキップされた
    expect(result.info.warning).toBeUndefined();
  });

  // 【補足】膨張ガード: 要約後の推定トークン数が元より大きくなる（圧縮の意味がない）場合は失敗扱いにし、履歴を差し替えない。
  it('should return FAILED if new token count is inflated', async () => {
    arrange(msgs(2), 10);
    mockGenerate('Summary', usage(1, 20));
    expectNoNewHistory(
      await run({ force: true }),
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
  });

  it('should use estimated token count if usage metadata is missing', async () => {
    const largeMessage = 'x'.repeat(4_000);
    arrange(turns(...Array<string>(4).fill(largeMessage)), 5_000, 12_000);
    const { debug } = stubLogger();
    // Well-formed snapshot: the clamped budget + local-estimate path gates
    // acceptance on snapshot well-formedness, so the summary must carry the
    // closed tag the compression directive requires. `usage: undefined`:
    // some OpenAI-compatible providers (for example MiniMax-2.7) may omit
    // usage on the compression side-query even when they return a summary.
    // 日本語
    // 整形式（well-formed）のスナップショットを返す。出力予算がクランプされ、かつローカル推定で集計する経路では、
    // スナップショットが整形式かどうかで採否を決めるので、要約は圧縮指示が要求する閉じタグを持つ必要がある。
    // `usage: undefined` にするのは、一部の OpenAI 互換プロバイダー（例: MiniMax-2.7）が要約を返しても
    // 圧縮サイドクエリで usage を省略することがあるため。
    // 【補足】usage がないときは estimateContentTokens()（文字数ベースの概算）で新しいトークン数を計算し、
    // API が報告した「可視でない残り」（system 指示やツール宣言など、1000）を加算することを下でアサーションしている。
    mockGenerate('<state_snapshot>Summary</state_snapshot>', undefined);

    const result = await run({ force: true });

    expectCompressed(result);
    expect(result.info.originalTokenCount).toBe(5_000);
    expect(result.info.newTokenCount).toBe(
      1_000 + estimateContentTokens(result.newHistory!),
    );
    expect(result.newHistory!.at(-1)?.parts?.[0].text).toBe(largeMessage);
    expect(result.newHistory![0].parts![0].text).toContain('Summary');
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('usage metadata missing'),
    );
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('API-reported non-visible remainder (1000)'),
    );
  });

  it('should reject inflated local delta if usage metadata is missing', async () => {
    // Window large enough that the output budget is not clamped: on the
    // clamped + usage-missing path the well-formedness guard would preempt
    // the inflation check this test targets (this summary is not XML).
    // 日本語
    // 出力予算がクランプされない程度に大きいウィンドウにする。クランプ + usage なしの経路では、
    // このテストが狙う膨張チェックより先に整形式ガードが発動してしまう（この要約は XML ではないため）。
    arrange(
      turns(
        'short user message',
        'short model response',
        'another short user message',
        'another short model response',
      ),
      800,
      128_000,
    );
    mockGenerate('x'.repeat(40_000), undefined);

    const result = await run({ force: true });

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(result.info.originalTokenCount).toBe(800);
    expect(result.info.newTokenCount).toBeGreaterThan(800);
  });

  /** Unforced 180K run on a 200K window whose usage-less summary is `text`. （200K ウィンドウで 180K の force なし実行。usage なしの要約が `text` のとき、出力切り詰めとして拒否されることを確認する） */
  async function expectCapSizedRejected(text: string) {
    arrange(msgs(), 180_000, 200_000);
    const { warn } = stubLogger();
    mockGenerate(text, undefined);
    expectNoNewHistory(
      await run(),
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('local estimate'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('truncation threshold'),
    );
  }

  // 【補足】出力上限ぴったりの長さの要約は、途中で切れている（truncated）可能性が高いので拒否する。
  // usage がない場合もローカル推定で判定できることを、ASCII（1 トークン ≈ 4 文字）と CJK（1 トークン ≈ 1.5 文字）の両方で確認する。
  it('should reject cap-sized summaries even if usage metadata is missing', () =>
    expectCapSizedRejected('x'.repeat(COMPACT_MAX_OUTPUT_TOKENS * 4)));

  it('should reject CJK cap-sized summaries when usage metadata is missing', () =>
    expectCapSizedRejected(
      '一'.repeat(Math.ceil(COMPACT_MAX_OUTPUT_TOKENS / 1.5)),
    ));

  it('should return FAILED if summary is empty string', async () => {
    arrange(msgs(2), 100);
    mockGenerate('', undefined); // Empty summary （空の要約）

    const result = await run({ force: true });

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(result.info.originalTokenCount).toBe(100);
    expect(result.info.newTokenCount).toBe(100);
  });

  it('should return FAILED if summary is only whitespace', async () => {
    arrange(msgs(2), 100);
    mockGenerate('   \n\t  ', undefined); // Only whitespace （空白のみ）
    expectNoNewHistory(
      await run({ force: true }),
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
  });

  it('should complete compression without SessionStart hooks', async () => {
    arrangeAuto();
    // Should still complete compression despite hook error
    // フックのエラーがあっても圧縮は完了するべき
    // 【注意: 実装との差異】この Config には SessionStart フックが設定されていないだけで、エラーを起こすフックは登録されていない。
    expectCompressed(await run());
  });

  let mockFirePreCompactEvent: ReturnType<typeof vi.fn>;
  let mockFirePostCompactEvent: ReturnType<typeof vi.fn>;

  /** beforeEach of both hook suites: resolving Pre/PostCompact stubs. （2 つのフックスイート共通の beforeEach: 解決済み Promise を返す Pre/PostCompact のスタブを仕込む） */
  function installHookSystem() {
    mockFirePreCompactEvent = resolvedFn();
    mockFirePostCompactEvent = resolvedFn();
    mockGetHookSystem.mockReturnValue({
      isManaged: () => false,
      firePreCompactEvent: mockFirePreCompactEvent,
      firePostCompactEvent: mockFirePostCompactEvent,
    });
  }

  // 【補足】PreCompact フック（圧縮前にユーザー定義スクリプトを呼ぶ仕組み）のテスト。
  // フックの発火タイミング・trigger（manual/auto）・フックが返す追加指示（additionalContext）の扱い、
  // 永続化された要約候補（candidate）の再利用などを検証する。
  describe('PreCompact hook', () => {
    beforeEach(installHookSystem);

    // 【補足】onPreparedCompaction（圧縮候補を永続化するコールバック）が完了するまで PostCompact を発火しないこと、
    // そして保存した候補を firePostCompact() で後から再開しても要約生成（generateText）を再実行しないことを確認する。
    // 手順: (1) コールバック内で候補を保存し、blocked Promise で待機させる → (2) その間 PostCompact が未発火か確認
    // → (3) release() で待機を解除し圧縮完了を待つ → (4) 保存済み候補で firePostCompact() を呼び、generateText の呼び出し回数が増えないことを確認。
    it('awaits a durable candidate before PostCompact and resumes the saved candidate without generating again', async () => {
      arrangeForced();
      let saved:
        | import('./chatCompressionService.js').ChatCompressionCandidate
        | undefined;
      let release: () => void = () => {};
      let prepared: () => void = () => {};
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        prepared = resolve;
      });
      const pending = run({
        force: true,
        onPreparedCompaction: async (candidate) => {
          saved = structuredClone(candidate);
          prepared();
          await blocked;
        },
      });
      await ready;
      expect(saved?.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(saved?.newHistory.length).toBeGreaterThanOrEqual(2);
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
      release();
      expectCompressed(await pending);
      expect(mockFirePostCompactEvent).toHaveBeenCalledWith(
        PostCompactTrigger.Manual,
        saved!.summary,
        undefined,
      );
      const calls = vi.mocked(mockConfig.getBaseLlmClient().generateText).mock
        .calls.length;
      await firePostCompact(mockConfig, saved!);
      expect(
        vi.mocked(mockConfig.getBaseLlmClient().generateText).mock.calls,
      ).toHaveLength(calls);
    });

    // 【補足】候補の永続化（例: 別プロセスに書き込み権を奪われた "writer fenced"）が失敗したら例外を伝播し、
    // 「圧縮が完了した」と誤って PostCompact フックに通知しないことを確認する。
    it('does not run PostCompact after candidate persistence fails', async () => {
      arrangeForced();
      await expect(
        run({
          force: true,
          onPreparedCompaction: async () => {
            throw new Error('writer fenced');
          },
        }),
      ).rejects.toThrow('writer fenced');
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    // 【補足】ホスト型（Hosted）セッションではローカルファイルを読めないので、restoreRecentFiles: false のとき
    // 圧縮後履歴への最近のファイル内容の再添付を 0 件（maxFiles: 0）にすることを確認する。
    it('disables local file restoration for a Hosted compression', async () => {
      arrangeForced();
      const compose = vi.spyOn(postCompactModule, 'composePostCompactHistory');
      expectCompressed(await run({ force: true, restoreRecentFiles: false }));
      expect(compose).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ maxFiles: 0 }),
      );
    });

    it('should fire PreCompact hook with Manual trigger when force=true', async () => {
      arrangeForced();
      await run({ force: true }); // force = true -> Manual trigger （force = true → Manual トリガー）
      expect(mockFirePreCompactEvent).toHaveBeenCalledWith(
        PreCompactTrigger.Manual,
        '',
        undefined,
      );
    });

    it('should fire PreCompact hook with Auto trigger when force=false', async () => {
      arrangeAuto();
      await run(); // force = false -> Auto trigger （force = false → Auto トリガー）
      expect(mockFirePreCompactEvent).toHaveBeenCalledWith(
        PreCompactTrigger.Auto,
        '',
        undefined,
      );
    });

    it('should not fire PreCompact hook when history is empty', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue([]);
      const result = await run({ force: true });
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(mockFirePreCompactEvent).not.toHaveBeenCalled();
    });

    it('should not fire PreCompact hook when under threshold and not forced', async () => {
      arrange(msgs(2), 600);
      const result = await run();
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(mockFirePreCompactEvent).not.toHaveBeenCalled();
    });

    it('should handle PreCompact hook errors gracefully', async () => {
      arrangeAuto();
      mockFirePreCompactEvent.mockRejectedValue(
        new Error('PreCompact hook failed'),
      );
      // Should still complete compression despite hook error
      // フックがエラーになっても圧縮は完了するべき
      expectCompressed(await run());
      expect(mockFirePreCompactEvent).toHaveBeenCalled();
    });

    // 【補足】PreCompact フックが block を返した場合: 手動圧縮（/compress）ではユーザーに理由を伝えるため例外で失敗させ、
    // 次のテストの自動圧縮では静かに NOOP として見送る（失敗ステータスにしないのでブレーカーのカウントも進まない）。
    it('fails a manual compaction that a PreCompact hook blocks', async () => {
      const generateText = arrangeForced();
      mockFirePreCompactEvent.mockResolvedValue(
        new DefaultHookOutput({
          decision: 'block',
          reason: 'deploy in progress',
        }),
      );
      await expect(run({ force: true })).rejects.toThrow(
        'Compaction was blocked by a PreCompact hook: deploy in progress',
      );
      expect(generateText).not.toHaveBeenCalled();
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it('skips an automatic compaction that a PreCompact hook blocks', async () => {
      const generateText = arrangeAuto();
      mockFirePreCompactEvent.mockResolvedValue(
        new DefaultHookOutput({ decision: 'deny' }),
      );
      const result = await run();
      expect(result.newHistory).toBeNull();
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(isCompressionFailureStatus(result.info.compressionStatus)).toBe(
        false,
      );
      expect(generateText).not.toHaveBeenCalled();
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    // 【補足】管理対象（managed、isManaged() が true）のフックシステムでは、フックの失敗を握りつぶさず呼び出し元へ伝播する。
    // it.each は同じテストを引数違いで複数回実行する vitest の仕組み（JUnit の @ParameterizedTest に相当）。
    // PreCompact が失敗した場合は要約生成まで進まないことも確認する。
    it.each(['PreCompact', 'PostCompact'])(
      'propagates managed %s recovery failures',
      async (event) => {
        vi.mocked(mockChat.getHistory).mockReturnValue([
          { role: 'user', parts: [{ text: 'message one' }] },
          { role: 'model', parts: [{ text: 'answer one' }] },
          { role: 'user', parts: [{ text: 'message two' }] },
          { role: 'model', parts: [{ text: 'answer two' }] },
        ]);
        const generateText = vi.fn().mockResolvedValue({
          text: 'Summary',
          usage: {
            promptTokenCount: 1600,
            candidatesTokenCount: 50,
            totalTokenCount: 1650,
          },
        });
        vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
          generateText,
        } as unknown as BaseLlmClient);
        mockGetHookSystem.mockReturnValue({
          isManaged: () => true,
          firePreCompactEvent: mockFirePreCompactEvent,
          firePostCompactEvent: mockFirePostCompactEvent,
        });
        const failing =
          event === 'PreCompact'
            ? mockFirePreCompactEvent
            : mockFirePostCompactEvent;
        failing.mockRejectedValue(new Error('Hook recovery required'));
        await expect(
          service.compress(mockChat, {
            promptId: mockPromptId,
            force: true,
            config: mockConfig,
            consecutiveFailures: 0,
            originalTokenCount: 1000,
          }),
        ).rejects.toThrow('Hook recovery required');
        if (event === 'PreCompact') expect(generateText).not.toHaveBeenCalled();
      },
    );

    it('should fire PreCompact hook before compression', async () => {
      arrangeAuto();
      const callOrder: string[] = [];
      mockFirePreCompactEvent.mockImplementation(async () => {
        callOrder.push('PreCompact');
      });
      await run();
      expect(callOrder).toEqual(['PreCompact']);
    });

    it('should not fire PreCompact hook when hookSystem is null', async () => {
      mockGetHookSystem.mockReturnValue(null);
      arrangeAuto();
      // Should still complete compression without the hook, and never fire it
      // フックなしでも圧縮は完了し、フックは一度も発火しないこと
      expectCompressed(await run());
      expect(mockFirePreCompactEvent).not.toHaveBeenCalled();
    });
  });

  // 【補足】PostCompact フック（圧縮完了後にユーザー定義スクリプトを呼ぶ）のテスト。成功時だけ要約テキスト付きで発火し、
  // 失敗時（空要約・API エラー）は発火しないこと、フックのエラーは圧縮結果に影響しないことを検証する。
  describe('PostCompact hook', () => {
    beforeEach(installHookSystem);

    it('should fire PostCompact hook with Manual trigger when force=true', async () => {
      arrangeForced();
      await run({ force: true }); // force = true -> Manual trigger （force = true → Manual トリガー）
      expect(mockFirePostCompactEvent).toHaveBeenCalledWith(
        PostCompactTrigger.Manual,
        'Summary',
        undefined,
      );
    });

    it('should fire PostCompact hook with Auto trigger when force=false', async () => {
      arrangeAuto('Auto Summary');
      await run(); // force = false -> Auto trigger （force = false → Auto トリガー）
      expect(mockFirePostCompactEvent).toHaveBeenCalledWith(
        PostCompactTrigger.Auto,
        'Auto Summary',
        undefined,
      );
    });

    it('should not fire PostCompact hook when compression fails with empty summary', async () => {
      arrange(msgs(), 100);
      mockGenerate('', usage(1100, 0)); // Empty summary （空の要約）
      const result = await run({ force: true });
      expect(result.info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      );
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it('should return API error status when the compression side-query fails', async () => {
      arrange(msgs(), 100);
      const { warn } = stubLogger();
      vi.spyOn(sideQueryModule, 'runSideQuery').mockRejectedValue(
        new Error('context window exceeded'),
      );

      const result = await run({ force: true });

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_API_ERROR,
      );
      expect(result.info.newTokenCount).toBe(100);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('compression side-query failed'),
      );
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    // 【補足】ユーザーの中断（AbortSignal が aborted）で失敗した場合は、API エラーとして警告・失敗カウントせず、
    // そのまま例外を投げ直して呼び出し元の中断処理に任せることを確認する。
    it('should rethrow aborts from the compression side-query', async () => {
      arrange(msgs(), 100);
      const { warn } = stubLogger();
      const controller = new AbortController();
      vi.spyOn(sideQueryModule, 'runSideQuery').mockImplementation(() => {
        controller.abort();
        return Promise.reject(new Error('cancelled'));
      });

      await expect(
        run({ force: true, signal: controller.signal }),
      ).rejects.toThrow('cancelled');
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('compression side-query failed'),
      );
    });

    it('should handle PostCompact hook errors gracefully', async () => {
      arrangeAuto();
      mockFirePostCompactEvent.mockRejectedValue(
        new Error('PostCompact hook failed'),
      );
      // Should still complete compression despite hook error
      // フックがエラーになっても圧縮は完了するべき
      expectCompressed(await run());
      expect(mockFirePostCompactEvent).toHaveBeenCalled();
    });

    it('should fire hooks in correct order: PreCompact -> PostCompact', async () => {
      arrangeAuto();
      const callOrder: string[] = [];
      mockFirePreCompactEvent.mockImplementation(async () => {
        callOrder.push('PreCompact');
      });
      mockFirePostCompactEvent.mockImplementation(async () => {
        callOrder.push('PostCompact');
      });
      await run();
      expect(callOrder).toEqual(['PreCompact', 'PostCompact']);
    });

    it('should not fire PostCompact hook when hookSystem is null', async () => {
      mockGetHookSystem.mockReturnValue(null);
      arrangeAuto();
      // Should still complete compression without the hook, and never fire it
      // フックなしでも圧縮は完了し、フックは一度も発火しないこと
      expectCompressed(await run());
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });
  });
});

// 【補足】要約サイドクエリに渡す生成設定（出力上限 20K、思考出力オフ）と、出力が上限に達した場合の扱いを検証するスイート。
describe('ChatCompressionService.compress sideQuery config', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes maxOutputTokens=20_000 and includeThoughts=false to runSideQuery', async () => {
    const spy = spySideQuery(...SNAPSHOT_SUMMARY);

    await compressWith(fakeChat(msgs()), fakeConfig({ sessionStart: true }));

    expect(spy).toHaveBeenCalledTimes(1);
    const callArg = spy.mock.calls[0]![1] as {
      config?: {
        thinkingConfig?: { includeThoughts?: boolean };
        maxOutputTokens?: number;
      };
    };
    expect(callArg.config?.thinkingConfig?.includeThoughts).toBe(false);
    expect(callArg.config?.maxOutputTokens).toBe(20_000);
  });

  it('returns FAILED_OUTPUT_TRUNCATED when the summary output hits the COMPACT_MAX_OUTPUT_TOKENS cap (likely truncated)', async () => {
    // A non-empty summary exactly at the 20K COMPACT_MAX_OUTPUT_TOKENS cap:
    // the guard drops it with a status distinct from EMPTY_SUMMARY so
    // telemetry can separate prompt-quality failures (empty) from capacity
    // failures (truncated). (R1.1 made the breaker tick; R5.2 split status.)
    // 日本語
    // 20K の COMPACT_MAX_OUTPUT_TOKENS 上限ちょうどの空でない要約。ガードはこれを破棄し、EMPTY_SUMMARY とは
    // 別のステータスを返すので、テレメトリ上でプロンプト品質の失敗（空）と容量の失敗（切り詰め）を区別できる。
    // （R1.1 でブレーカーのカウント対象にし、R5.2 でステータスを分けた。）
    spySideQuery('<state_snapshot>truncated...', usage(50_000, 20_000));
    const warn = vi.fn();

    const result = await compressWith(
      fakeChat(msgs()),
      fakeConfig({ sessionStart: true, warn }),
    );

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('truncation threshold'),
    );
  });
});

// 【補足】プロンプトキャッシュ共有（cache sharing）のスイート。
// プロバイダー（Anthropic や一部 OpenAI 互換）は、リクエストの先頭部分（system 指示・ツール定義・履歴）が
// 直前と同一なら、その部分をキャッシュ済みとして安く速く処理できる（prefix caching）。
// そこで要約リクエストを 2 種類の形で送り分ける:
// - 共有経路（shared / forked）: メインと同じ system 指示・ツール・履歴をそのまま先頭に置き、最後に圧縮指示を
//   1 ターン足して baseLlmClient.generateText() で送る（promptCacheSharing: true）。キャッシュが効く。
// - cold 経路: runSideQuery() で、軽量化（slimming）した履歴と要約専用の system 指示を別リクエストとして送る。
// 以下のテストは「どの条件でどちらの経路を選ぶか」と「共有経路のリクエスト形が先頭一致を壊さないか」を検証する。
describe('ChatCompressionService.compress cache sharing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mainSystemInstruction = 'main system instruction';
  const tools = [
    {
      functionDeclarations: [{ name: 'read_file', description: 'Read a file' }],
    },
  ];

  function makeHistory(length = 4): Content[] {
    return turns(...Array.from({ length }, (_, index) => `message-${index}`));
  }

  function makeMediaHistory(): Content[] {
    return [
      content(
        'user',
        { inlineData: { mimeType: 'image/png', data: 'image-bytes' } },
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'pdf-bytes',
          },
        },
      ),
      modelText('media received'),
    ];
  }

  /** What slimCompactionInput leaves of makeMediaHistory's first turn. （slimCompactionInput が makeMediaHistory の最初のターンを処理した後に残る内容。画像・PDF はプレースホルダー文字列になる） */
  const SLIMMED_MEDIA = [
    { text: '[image: image/png]' },
    { text: '[document: application/pdf]' },
  ];

  // 【補足】makeFixture() の調整用オプション。認証タイプ・baseUrl・圧縮用モデル・ウィンドウサイズ・
  // 直近のトークン数などを変えて、経路選択やしきい値の分岐を作り分ける。
  type FixtureOptions = {
    history?: Content[];
    authType?: AuthType;
    baseUrl?: string;
    compactionModel?: string;
    /** Registry rows `getAllConfiguredModels()` reports for window lookup. （ウィンドウサイズの参照用に `getAllConfiguredModels()` が返すモデルレジストリの行） */
    configuredModels?: Array<{
      id: string;
      contextWindowSize: number;
      registryBaseUrl?: string;
    }>;
    enableCacheControl?: boolean;
    contextWindowSize?: number | null;
    lastPromptTokenCount?: number;
    lastPromptTokenCountIsEstimated?: boolean;
    lastOutputTokenCount?: number;
  };

  // 【補足】キャッシュ共有スイート用のチャット・Config・generateText モック一式を作る。
  // generateText（共有経路）は cachedContentTokenCount: 160_000 を含む usage を返し、キャッシュヒットした状況を模す。
  // 戻り値の run() は compressWith()（既定で force=true・180K トークン）でこのチャットを圧縮する。
  function makeFixture(options?: FixtureOptions) {
    const history = options?.history ?? makeHistory();
    const getHistory = vi.fn().mockReturnValue(history);
    const generateText = vi.fn().mockResolvedValue({
      text: '<state_snapshot>shared summary</state_snapshot>',
      usage: { ...usage(170_000, 500), cachedContentTokenCount: 160_000 },
      hadToolCall: false,
    });
    const baseLlmClient = { generateText } as unknown as BaseLlmClient;
    const chat = {
      getHistory,
      getHistoryShallow: getHistory,
      getGenerationConfig: vi.fn().mockReturnValue({
        systemInstruction: mainSystemInstruction,
        tools,
        thinkingConfig: { includeThoughts: true },
      }),
      getLastPromptTokenCount: vi
        .fn()
        .mockReturnValue(options?.lastPromptTokenCount ?? 180_000),
      isLastPromptTokenCountEstimated: vi
        .fn()
        .mockReturnValue(options?.lastPromptTokenCountIsEstimated ?? false),
      getLastOutputTokenCount: vi
        .fn()
        .mockReturnValue(options?.lastOutputTokenCount ?? 0),
    } as unknown as LlmChat;
    const config = {
      getChatCompression: vi.fn(),
      getAutoMemoryContext: () => REQUEST_ONLY_CATALOG,
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn().mockReturnValue(baseLlmClient),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'test-model',
        authType: options?.authType ?? AuthType.USE_ANTHROPIC,
        baseUrl: options?.baseUrl,
        ...(options?.contextWindowSize === null
          ? {}
          : { contextWindowSize: options?.contextWindowSize ?? 220_000 }),
        enableCacheControl: options?.enableCacheControl ?? true,
      }),
      getHookSystem: vi.fn().mockReturnValue({
        firePreCompactEvent: resolvedFn(),
        firePostCompactEvent: resolvedFn(),
      }),
      getModel: () => 'test-model',
      // Route-per-model stub mirroring the real Config's identity: a model
      // argument keys that model's route, no argument keys the active one.
      // 日本語
      // 本物の Config の識別子の作り方を真似た、モデルごとのルート（route）スタブ。
      // model 引数があればそのモデルのルートを、引数がなければ現在アクティブなルートを表すキーを返す。
      getModelRouteIdentity: vi.fn((model?: string) =>
        model ? `${model}@route` : 'test-model@route',
      ),
      getCompactionModel: vi.fn().mockReturnValue(options?.compactionModel),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getAllConfiguredModels: vi
        .fn()
        .mockReturnValue(options?.configuredModels ?? []),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
      getTargetDir: () => '/tmp/test-workspace',
    } as unknown as Config;
    const run = (o: Partial<CompressOptions> = {}) =>
      compressWith(chat, config, o);

    return { chat, config, generateText, run };
  }

  // 【補足】cold 経路（runSideQuery）をスタブし、呼ばれたかを監視するスパイを返す。
  const spyCold = () =>
    spySideQuery(
      '<state_snapshot>cold summary</state_snapshot>',
      usage(170_000, 500),
    );
  /** A shared-request response without usage. （usage を持たない共有経路リクエストのレスポンス） */
  const shared = (text: string, hadToolCall = false) => ({
    text,
    usage: {},
    hadToolCall,
  });
  // 【補足】テレメトリ（logChatCompression）に記録された「キャッシュ共有を試みたか / 実際に使えたか」をアサーションする。
  const expectCacheLog = (config: Config, attempted: boolean, used: boolean) =>
    expect(logChatCompression).toHaveBeenLastCalledWith(
      config,
      expect.objectContaining({
        cache_sharing_attempted: attempted,
        cache_sharing_used: used,
      }),
    );

  /** Run with runSideQuery unstubbed; asserts one shared request served it. （runSideQuery をスタブせずに実行し、共有経路のリクエスト 1 回だけで処理されたことを確認する） */
  async function expectShared(
    options?: FixtureOptions,
    o?: Partial<CompressOptions>,
  ) {
    const fixture = makeFixture(options);
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');
    const result = await fixture.run(o);
    expect(fixture.generateText).toHaveBeenCalledTimes(1);
    expect(coldSpy).not.toHaveBeenCalled();
    return { ...fixture, result };
  }

  /** Run with the cold path stubbed; asserts it served the run alone. （cold 経路をスタブして実行し、cold 経路だけで処理されたことを確認する） */
  async function expectCold(
    options?: FixtureOptions,
    o?: Partial<CompressOptions>,
  ) {
    const fixture = makeFixture(options);
    const coldSpy = spyCold();
    const result = await fixture.run(o);
    expect(fixture.generateText).not.toHaveBeenCalled();
    expect(coldSpy).toHaveBeenCalledTimes(1);
    return { ...fixture, coldSpy, result };
  }

  // 【補足】圧縮用モデルの指定（selector）が「メインと同じルート」を指すときだけキャッシュを共有する。
  // - undefined / 'test-model' / 'openai:test-model' / 同じ baseUrl 付き指定 → メインと同一ルートなので共有経路。
  // - 別モデル / 別の認証タイプ（anthropic:）/ 別 baseUrl → キャッシュは使えないので cold 経路。
  // '\0' は selector 内でモデル id と baseUrl を区切る文字。
  it.each([
    { selector: undefined, sharesCache: true },
    { selector: 'test-model', sharesCache: true },
    { selector: 'openai:test-model', sharesCache: true },
    {
      selector: 'openai:test-model\0https://same.invalid/v1',
      sharesCache: true,
    },
    { selector: 'compact-model', sharesCache: false },
    { selector: 'anthropic:test-model', sharesCache: false },
    {
      selector: 'openai:test-model\0https://other.invalid/v1',
      sharesCache: false,
    },
  ])(
    'shares the compression cache only on the main route: $selector',
    async ({ selector, sharesCache }) => {
      compressionDebugLines.length = 0;
      const history = turns('x'.repeat(120_000), 'ack');
      const { config, generateText, run } = makeFixture({
        history,
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://same.invalid/v1',
        compactionModel: selector,
        configuredModels: [
          {
            id: 'test-model',
            contextWindowSize: 220_000,
            registryBaseUrl: 'https://same.invalid/v1',
          },
          {
            id: 'test-model',
            contextWindowSize: 220_000,
            registryBaseUrl: 'https://other.invalid/v1',
          },
        ],
      });
      const coldSpy = spyCold();

      const result = await run();

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(generateText).toHaveBeenCalledTimes(sharesCache ? 1 : 0);
      expect(coldSpy).toHaveBeenCalledTimes(sharesCache ? 0 : 1);
      expectCacheLog(config, sharesCache, sharesCache);
      expect(
        compressionDebugLines.some((line) =>
          line.includes('distinct compaction model'),
        ),
      ).toBe(!sharesCache);
      if (sharesCache) {
        const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
        expect(request.model).toBe(selector ?? 'test-model');
        expect(request.systemInstruction).toBe(mainSystemInstruction);
        expect(request.config?.tools).toBe(tools);
        expect(request.contents.slice(0, -1)).toEqual(history);
        expect(request.promptCacheSharing).toBe(true);
      } else {
        expect(coldSpy.mock.calls[0]![1].model).toBe(selector);
      }
    },
  );

  // 【補足】共有経路では、履歴を軽量化するとメインのリクエストとの先頭一致が崩れキャッシュが効かなくなるので、
  // slimCompactionInput を呼ばないことを確認する。逆に別モデル（cold 経路）では軽量化する（次のテスト）。
  it('does not slim the history for an equivalent selector on the shared path', async () => {
    const history = turns('x'.repeat(120_000), 'ack');
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    await expectShared({
      history,
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://same.invalid/v1',
      compactionModel: 'openai:test-model',
      configuredModels: [
        {
          id: 'test-model',
          contextWindowSize: 220_000,
          registryBaseUrl: 'https://same.invalid/v1',
        },
      ],
    });

    expect(slimSpy).not.toHaveBeenCalled();
  });

  it('still slims for a genuinely distinct compaction model', async () => {
    const history = turns('x'.repeat(120_000), 'ack');
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    await expectCold({
      history,
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://same.invalid/v1',
      compactionModel: 'compact-model',
      configuredModels: [{ id: 'compact-model', contextWindowSize: 220_000 }],
    });

    expect(slimSpy).toHaveBeenCalled();
  });

  it('shares the cache after the window guard downgrades a distinct compaction model', async () => {
    // The sideQueryOnMainRoute re-read happens after the guard, so a
    // window-forced downgrade to the main model still takes the shared path.
    // Hoisting the assignment above the guard flips this case to the cold
    // path, and no other test catches that.
    // 日本語
    // sideQueryOnMainRoute（メインルートで送るか）の再判定はウィンドウガードの「後」に行われるので、
    // ウィンドウが小さすぎてメインモデルへ格下げされた場合も共有経路を通る。
    // この代入をガードより前に移すとこのケースは cold 経路に変わってしまい、それを検出できるテストは他にない。
    const history = turns('x'.repeat(120_000), 'ack');
    const { config, generateText, result } = await expectShared({
      history,
      compactionModel: 'compact-model',
      configuredModels: [{ id: 'compact-model', contextWindowSize: 1 }],
    });

    const request = generateText.mock.calls[0]![0] as {
      promptCacheSharing?: boolean;
    };
    expect(request.promptCacheSharing).toBe(true);
    expect(result.info.warning).toContain('too small');
    expectCacheLog(config, true, true);
  });

  // 【補足】前回の圧縮で要約に付けたトランスクリプトのヒント（古いセッションファイルのパス）は、今回の要約前に除去する。
  // 除去すると履歴の先頭が変わり、キャッシュ済みの先頭（warmed prefix）と一致しなくなるので、共有の意味がなく cold 経路を使う。
  it('uses the cold path when removing a prior hint changes the warmed prefix', async () => {
    const hint = buildCompactionTranscriptHint('/stale/session.jsonl');
    const summary = postCompactModule.postProcessSummary(
      'Earlier summary',
      hint,
    );
    const history = turns(
      summary,
      'Got it. Thanks for the additional context!',
      'next prompt',
      'next reply',
    );
    const { coldSpy, config, result } = await expectCold({ history });

    expectCompressed(result);
    expectCacheLog(config, false, false);
    expect(coldSpy.mock.calls[0]?.[1].contents?.[0].parts?.[0].text).toBe(
      postCompactModule.postProcessSummary('Earlier summary'),
    );
  });

  // 【補足】共有経路のリクエスト形の詳細: system 指示とツールはメインと同一参照、思考は有効のまま
  // （thinkingBudget は出力上限 − 1）、履歴は最後のターンを除いてそのまま、最後のターンに圧縮指示と
  // カスタム指示（customInstructions）を合成する。リクエスト専用のメモリカタログは含めない。
  it('preserves the main system, tools, and summarized prefix before the compression directive', async () => {
    const history = makeHistory(42);
    const { config, generateText } = await expectShared(
      { history },
      { customInstructions: 'Keep the exact command output.' },
    );

    const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
    expect(request.systemInstruction).toBe(mainSystemInstruction);
    expect(request.promptCacheSharing).toBe(true);
    expect(request.config?.tools).toBe(tools);
    expect(request.config?.thinkingConfig?.includeThoughts).toBe(true);
    expect(request.config?.thinkingConfig?.thinkingBudget).toBe(
      COMPACT_MAX_OUTPUT_TOKENS - 1,
    );
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(request.contents.slice(0, -1)).toEqual(history.slice(0, -1));
    expect(JSON.stringify(request.contents)).not.toContain(
      REQUEST_ONLY_CATALOG,
    );
    expect(request.contents).toHaveLength(42);
    expect(request.contents.at(-1)?.parts?.[0]?.text).toContain(
      'Keep the exact command output.',
    );
    expectCacheLog(config, true, true);
  });

  // 【補足】ユーザーターンに注入されたコンテキスト（system-reminder・フックの追加文脈・メモリスナップショット）の並びを、
  // メインのリクエストが実際に送った順序に揃えて、キャッシュ済みの先頭を保てることを確認する。
  it('reorders injected context in the shared payload to keep the warmed prefix', async () => {
    const hookBlock = createUserPromptSubmitContextPart('hook context');
    const catalogSnapshot = {
      text: 'catalog snapshot',
      partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
    };
    const entry: Content = {
      role: 'user',
      parts: [
        { text: '<system-reminder>turn reminder</system-reminder>' },
        { text: 'do the thing' },
        hookBlock,
        catalogSnapshot,
      ],
    };
    const history: Content[] = [entry, modelText('ok')];
    const { generateText } = await expectShared({ history });

    const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
    // The main request sends [reminder, hook, catalog, prompt]; the shared
    // payload must match or the compaction side-query re-prefills the history.
    // 日本語
    // メインのリクエストは [リマインダー, フック, カタログ, プロンプト] の順で送っている。共有経路のペイロードもこれと
    // 一致させないと、圧縮サイドクエリで履歴全体の事前処理（prefill）がやり直しになる（キャッシュが効かない）。
    expect(request.contents[0]?.parts).toEqual([
      { text: '<system-reminder>turn reminder</system-reminder>' },
      hookBlock,
      catalogSnapshot,
      { text: 'do the thing' },
    ]);
    // The stored order stays put: the cold path and the post-compact image
    // restore read `sideQueryHistory` itself.
    // 日本語
    // 保存されている順序はそのまま変えない: cold 経路と圧縮後の画像復元は `sideQueryHistory` 自体を読むため。
    expect(entry.parts?.[1]).toEqual({ text: 'do the thing' });
  });

  // 【補足】サブエージェントのターンはリクエスト単位でツール一覧を上書きする（requestGenerationConfig.tools）。
  // 共有経路ではキャッシュの先頭一致のため、チャット既定ではなくその上書きされたツールを使うことを確認する。
  it('preserves per-request tool overrides used by subagent turns', async () => {
    const { generateText, run } = makeFixture();
    const requestTools = [
      {
        functionDeclarations: [
          { name: 'subagent_tool', description: 'Subagent-only tool' },
        ],
      },
    ];

    await run({ requestGenerationConfig: { tools: requestTools } });

    const request = generateText.mock.calls[0]![0] as {
      config?: { tools?: unknown };
    };
    expect(request.config?.tools).toBe(requestTools);
  });

  // 【補足】共有経路では画像や PDF のバイト列もメインと同じく残したまま送る（軽量化するとキャッシュが外れるため）。
  it('attempts cache sharing with media still in the history', async () => {
    const history = makeMediaHistory();
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    const { generateText } = await expectShared({ history });

    const request = generateText.mock.calls[0]![0] as {
      contents: Content[];
    };
    expect(request.contents.slice(0, -1)).toEqual(history);
    expect(JSON.stringify(request.contents)).toContain('image-bytes');
    expect(JSON.stringify(request.contents)).toContain('pdf-bytes');
    expect(slimSpy).not.toHaveBeenCalled();
  });

  // 【補足】以下、プロバイダー（認証タイプ・エンドポイント）ごとにキャッシュ共有が有効になることを確認する。
  // Google GenAI（Gemini / Vertex AI）では思考出力（includeThoughts）を false にして送る点も検証している。
  it.each([AuthType.QWEN_OAUTH, AuthType.USE_OPENAI])(
    'uses cache sharing for DashScope through %s',
    async (authType) => {
      await expectShared({ authType });
    },
  );

  it.each([AuthType.USE_GEMINI, AuthType.USE_VERTEX_AI])(
    'uses cache sharing for Google GenAI through %s',
    async (authType) => {
      const { generateText } = await expectShared({ authType });
      const request = generateText.mock.calls[0]![0] as {
        config?: { thinkingConfig?: { includeThoughts?: boolean } };
      };
      expect(request.config?.thinkingConfig?.includeThoughts).toBe(false);
    },
  );

  it('keeps implicit Google cache sharing enabled when explicit cache control is disabled', async () => {
    await expectShared({
      authType: AuthType.USE_GEMINI,
      enableCacheControl: false,
    });
  });

  // 【補足】OpenAI 互換エンドポイントは baseUrl によらず（公式 / DeepSeek / 任意のプロキシ）共有経路を使う。
  it.each([
    'https://api.openai.com/v1',
    'https://api.deepseek.com/v1',
    'https://proxy.example/v1',
  ])(
    'uses cache sharing for OpenAI-compatible endpoint %s',
    async (baseUrl) => {
      const { generateText } = await expectShared({
        authType: AuthType.USE_OPENAI,
        baseUrl,
      });
      const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
      expect(request.promptCacheSharing).toBe(true);
    },
  );

  // 【補足】中断されたターンの再送（replay）で、ツール結果に添付されたメモリカタログのスナップショットを
  // 圧縮リクエストへどう投影するかを、キャッシュ共有の有無 × カタログが現在可視か の 4 通りで検証する。
  // - visible=false（現在カタログが無い）ならスナップショット部品は除き、引用テキスト（quoted）は残す。
  // - 共有経路はメインのリクエストと同じ部品順、cold 経路は保存形のまま。
  // - 元の pendingUserMessage や raw は変更しない（呼び出し側のデータを壊さない）ことも確認する。
  it.each([
    { cacheSharing: false, visible: false },
    { cacheSharing: true, visible: false },
    { cacheSharing: false, visible: true },
    { cacheSharing: true, visible: true },
  ])(
    'projects replayed tool-result catalogs for compression: $cacheSharing / $visible',
    async ({ cacheSharing, visible }) => {
      const history = [
        userText('read the file ' + 'earlier conversation '.repeat(2_000)),
        content('model', fnCall('read_file', { path: 'README.md' }, 'call-1')),
      ];
      const snapshot = getAutoMemorySnapshot(
        [],
        'retained catalog '.repeat(100),
      )!;
      const response = fnResponse(
        'read_file',
        { output: 'contents' },
        'call-1',
      );
      const quoted = { text: snapshot.text! };
      const raw = content('user', response, quoted, snapshot);
      const interruption = detectTurnInterruption([...history, raw]);
      if (interruption.kind !== 'interrupted_prompt')
        throw new Error('missing replay parts');
      const pendingUserMessage = content('user', ...interruption.parts);
      const before = structuredClone(pendingUserMessage);
      const { config, generateText, run } = makeFixture({
        history,
        enableCacheControl: cacheSharing,
      });
      config.getAutoMemoryContext = () => (visible ? 'current catalog' : '');
      const coldSpy = cacheSharing
        ? vi.spyOn(sideQueryModule, 'runSideQuery')
        : spyCold();
      const result = await run({ trigger: 'auto', pendingUserMessage });
      expectCompressed(result);
      expectCacheLog(config, cacheSharing, cacheSharing);
      expect(generateText).toHaveBeenCalledTimes(cacheSharing ? 1 : 0);
      expect(coldSpy).toHaveBeenCalledTimes(cacheSharing ? 0 : 1);
      const request = (
        cacheSharing
          ? generateText.mock.calls[0]![0]
          : coldSpy.mock.calls[0]![1]
      ) as { contents: Content[] };
      const expectedPending = content(
        'user',
        response,
        quoted,
        ...(visible ? [snapshot] : []),
      );
      expect(request.contents.slice(0, -1)).toEqual([
        ...history,
        // The shared payload follows the main request's per-entry order; the
        // cold path keeps the stored shape.
        // 日本語
        // 共有経路のペイロードはメインリクエストのエントリごとの順序に従い、cold 経路は保存されている形のままにする。
        cacheSharing
          ? content('user', response, ...(visible ? [snapshot] : []), quoted)
          : expectedPending,
      ]);
      expect(pendingUserMessage).toEqual(before);
      expect(raw.parts).toEqual([response, quoted, snapshot]);
      expect(result.newHistory?.at(-1)?.parts).toContainEqual(
        history[1].parts![0],
      );
      if (!cacheSharing) {
        expect(result.info.newTokenCount).toBe(
          11_500 + estimateContentTokens([expectedPending]),
        );
      }
    },
  );

  // 【補足】まだ履歴に入っていない保留中のツール結果（pendingUserMessage）は、キャッシュ済み履歴の後ろ・圧縮指示の前に置く。
  // こうすると履歴部分の先頭一致を保ったまま、未対応の functionCall にも応答が揃う。
  it('appends a pending tool result after the cached history and before the directive', async () => {
    const history: Content[] = [
      userText('read the file'),
      content('model', fnCall('read_file', { path: 'README.md' }, 'call-1')),
    ];
    const pendingUserMessage: Content = content(
      'user',
      fnResponse('read_file', { output: 'contents' }, 'call-1'),
    );
    const { generateText, run } = makeFixture({ history });

    await run({ trigger: 'auto', pendingUserMessage });

    const request = generateText.mock.calls[0]![0] as {
      contents: Content[];
    };
    expect(request.contents.slice(0, -1)).toEqual([
      ...history,
      pendingUserMessage,
    ]);
  });

  // 【補足】圧縮後のトークン数には、履歴に見えない system 指示・ツール定義のトークンも含めて推定する（過小評価すると次のしきい値判定が狂う）。
  it('preserves non-visible system and tool tokens in the post-compression count', async () => {
    const { run } = makeFixture({
      history: turns('x'.repeat(40_000), 'y'.repeat(40_000)),
    });

    const result = await run();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCountIsEstimated).toBe(true);
    expect(result.info.newTokenCount).toBeGreaterThan(100_000);
  });

  // 【補足】共有経路では思考（thinking）も出力トークンに数えられるため、出力が上限に達していても
  // <state_snapshot> が閉じていれば完全な要約として受理し、cold 経路へフォールバックしない。
  it('accepts a complete shared summary when thinking reaches the output cap', async () => {
    const { generateText, run } = makeFixture({
      history: turns('x'.repeat(40_000), 'y'.repeat(40_000)),
    });
    generateText.mockResolvedValue({
      text: '<analysis>long reasoning</analysis><state_snapshot>complete summary</state_snapshot>',
      usage: {
        ...usage(170_000, COMPACT_MAX_OUTPUT_TOKENS),
        cachedContentTokenCount: 160_000,
      },
      hadToolCall: false,
    });
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    expectCompressed(await run());
    expect(coldSpy).not.toHaveBeenCalled();
  });

  // 【補足】共有経路の応答が使えない場合（ツール呼び出しをしてしまった・スナップショット形式でない・空）は、
  // 1 回だけ cold 経路にフォールバックすること、テレメトリには「試みたが使えなかった」と記録されることを確認する。
  it.each([
    {
      name: 'tool call',
      response: shared('<state_snapshot>shared summary</state_snapshot>', true),
    },
    { name: 'malformed snapshot', response: shared('plain summary') },
    {
      name: 'empty snapshot',
      response: shared('<state_snapshot></state_snapshot>'),
    },
    {
      name: 'whitespace-only snapshot',
      response: shared('<state_snapshot> </state_snapshot>'),
    },
  ])(
    'falls back once when the shared response contains a $name',
    async ({ response }) => {
      const { config, generateText, run } = makeFixture();
      generateText.mockResolvedValue(response);
      const coldSpy = spyCold();

      await run();

      expect(generateText).toHaveBeenCalledTimes(1);
      expect(coldSpy).toHaveBeenCalledTimes(1);
      expectCacheLog(config, true, false);
    },
  );

  // 【補足】ユーザーが中断した場合は、フォールバックで別リクエストを投げ直してはいけない（中断の意思を無視することになる）。
  it('does not fall back after cancellation', async () => {
    const { generateText, run } = makeFixture();
    const controller = new AbortController();
    controller.abort(new DOMException('Aborted', 'AbortError'));
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    await expect(run({ signal: controller.signal })).rejects.toThrow('Aborted');
    expect(generateText).not.toHaveBeenCalled();
    expect(coldSpy).not.toHaveBeenCalled();
  });

  it('does not fall back when cancellation lands with an unusable shared response', async () => {
    const { generateText, run } = makeFixture();
    const controller = new AbortController();
    generateText.mockImplementation(async () => {
      controller.abort();
      return shared('plain summary');
    });
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    await expect(run({ signal: controller.signal })).rejects.toThrow();
    expect(coldSpy).not.toHaveBeenCalled();
  });

  it('falls back once when the cache-sharing request fails', async () => {
    const { generateText, run } = makeFixture();
    generateText.mockRejectedValue(new Error('provider failed'));
    const coldSpy = spyCold();

    await run();

    expect(coldSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】軽量化（画像 → プレースホルダー）は cold 経路に切り替えた後でだけ行う。
  it('slims media only after the cache-sharing request fails', async () => {
    const { generateText, run } = makeFixture({ history: makeMediaHistory() });
    generateText.mockRejectedValue(new Error('provider failed'));
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    const coldSpy = spyCold();

    await run();

    expect(generateText).toHaveBeenCalledTimes(1);
    expect(slimSpy).toHaveBeenCalledTimes(1);
    expect(coldSpy).toHaveBeenCalledTimes(1);
    expect(coldSpy.mock.calls[0]![1].contents[0]?.parts).toEqual(SLIMMED_MEDIA);
  });

  // 【補足】共有経路は全履歴を送るので、現在のトークン数 + 出力予約分がウィンドウに収まらないときは最初から cold 経路を使う。
  // プロバイダー報告の prompt トークン数でも、hard 層の実効トークン数（precomputedEffectiveTokens）でも判定されることを確認する。
  it.each([
    {
      name: 'provider prompt count',
      originalTokenCount: 179_999,
      precomputedEffectiveTokens: undefined,
    },
    {
      name: 'hard-tier effective count',
      originalTokenCount: 160_000,
      precomputedEffectiveTokens: 180_001,
    },
  ])(
    'skips a shared request when the $name cannot fit its output reserve',
    async ({ originalTokenCount, precomputedEffectiveTokens }) => {
      const { config, coldSpy } = await expectCold(
        { history: makeMediaHistory(), contextWindowSize: 200_000 },
        { originalTokenCount, precomputedEffectiveTokens },
      );
      expect(coldSpy.mock.calls[0]![1].contents[0]?.parts).toEqual(
        SLIMMED_MEDIA,
      );
      expectCacheLog(config, false, false);
    },
  );

  // 【補足】以下、共有経路の「ウィンドウに収まるか」判定の細部:
  // - ウィンドウサイズ不明なら既定値（DEFAULT_TOKEN_LIMIT）を使う
  // - 直前のモデル出力トークンも（次のリクエストでは履歴に入るので）加算する
  // - ただし precomputedEffectiveTokens（出力込みの値）には二重加算しない
  // - プロバイダーのトークン数（アンカー）が無いチャットではキャッシュ共有自体をしない
  it('uses the default context window when the provider omits its size', async () => {
    const { config } = await expectShared(
      { contextWindowSize: null },
      { originalTokenCount: 150_000 },
    );
    expectCacheLog(config, true, true);
  });

  it('includes the previous model output in the shared-request window check', async () => {
    await expectCold(
      {
        contextWindowSize: 200_000,
        lastPromptTokenCount: 170_000,
        lastOutputTokenCount: 20_000,
      },
      { originalTokenCount: 170_000 },
    );
  });

  it('does not add previous output to an all-inclusive prompt count', async () => {
    await expectShared(
      {
        contextWindowSize: 200_000,
        lastPromptTokenCount: 170_000,
        lastOutputTokenCount: 20_000,
      },
      { originalTokenCount: 170_000, precomputedEffectiveTokens: 170_000 },
    );
  });

  it('skips cache sharing when the chat has no provider token-count anchor', async () => {
    await expectCold(
      { lastPromptTokenCount: 0 },
      { originalTokenCount: 0, precomputedEffectiveTokens: 170_000 },
    );
  });

  // 【補足】直近トークン数がプロバイダー報告ではなく推定値の場合、ウィンドウに収まるかを正確に判定できないので共有しない。
  it('skips cache sharing when the token-count anchor is estimate-derived', async () => {
    await expectCold({
      lastPromptTokenCount: 180_000,
      lastPromptTokenCountIsEstimated: true,
    });
  });

  // 【補足】別の圧縮用モデルを指定した場合や、キャッシュ制御（enableCacheControl）が無効な場合は cold 経路のまま。
  it.each([
    {
      name: 'a distinct compaction model',
      options: { compactionModel: 'compact-model' },
    },
    {
      name: 'disabled cache control',
      options: { enableCacheControl: false },
    },
  ])('keeps $name on the cold path', async ({ options }) => {
    await expectCold(options);
  });

  it('keeps payload-overflow recoveries on the slimmed cold path (#10380)', async () => {
    // Every other canShareCache conjunct holds in this fixture (main
    // model, cache control enabled, provider-reported anchor, window
    // headroom), but the shared request is built from the UNSLIMMED
    // history — the exact payload a 413 gateway just rejected.
    // Re-uploading it would 413 again (and log a misleading cache-sharing
    // failure) before the slimmed cold path recovers anyway. Removing the
    // requestPayloadTooLarge conjunct makes generateText reappear (red).
    // The history must be visibly large so the estimate-based accounting
    // reports a reduction (a real 413 payload dwarfs the summary).
    // 日本語
    // このフィクスチャでは canShareCache の他の条件（メインモデル・キャッシュ制御有効・プロバイダー報告のアンカー・
    // ウィンドウの余裕）はすべて満たしている。しかし共有リクエストは「軽量化していない」履歴から作られる。
    // それはまさに 413 ゲートウェイが拒否したばかりのペイロードそのもの。再送すればまた 413 になり
    // （しかも誤解を招くキャッシュ共有失敗がログに残り）、結局は軽量化した cold 経路で回復することになる。
    // requestPayloadTooLarge の条件を外すと generateText が再び呼ばれる（テストが失敗する）。
    // 推定ベースの集計が削減を報告するよう、履歴は目に見えて大きくしておく（実際の 413 ペイロードは要約よりはるかに大きい）。
    const { result } = await expectCold(
      {
        history: turns(
          `message-0 ${'X'.repeat(60_000)}`,
          'message-1',
          'message-2',
          'message-3',
        ),
      },
      { requestPayloadTooLarge: true },
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  // #13432 — a server whose real ceiling sits below the window inferred from
  // the model id (llama.cpp `-c 262144` serving an id that resolves to the
  // 1_000_000 catalog row) rejects the request and reports its own limit in
  // the overflow message. Reactive recovery must size against that reported
  // ceiling: sized against the inferred window instead, `sharedRequestFits`
  // stays true, `canShareCache` holds, and the UNSLIMMED oversize history is
  // re-posted to the server that just rejected it.
  // 日本語
  // #13432 — サーバーの実際の上限が、モデル id から推定したウィンドウより低いケース（例: llama.cpp を `-c 262144` で
  // 起動し、id がカタログ上 1_000_000 の行に解決される）。サーバーはリクエストを拒否し、超過エラーメッセージで
  // 自身の上限を報告する。反応的（reactive）な回復は、その報告された上限に合わせて大きさを決めなければならない。
  // 推定ウィンドウで計算すると `sharedRequestFits` が true のままで `canShareCache` が成立し、
  // 軽量化していない巨大な履歴を、拒否したばかりのサーバーにまた送ってしまう。
  // 【補足】以下の定数: INFERRED_WINDOW = モデル id から推定したウィンドウ、OBSERVED_CEILING = サーバーがエラーで報告した上限、
  // SERVER_REPORTED_ACTUAL = サーバーが報告した実際のリクエストトークン数。
  const INFERRED_WINDOW = 1_000_000;
  const OBSERVED_CEILING = 262_144;
  const SERVER_REPORTED_ACTUAL = 279_935;
  /** A distinct compaction model whose window exceeds the observed ceiling. （観測された上限より大きなウィンドウを持つ、メインとは別の圧縮用モデル） */
  const COMPACTION_WINDOW = 400_000;
  /** A declared baseUrl other than the main model's, for an endpoint pin. （エンドポイント固定（pin）用の、メインモデルとは別の宣言済み baseUrl） */
  const OTHER_ENDPOINT = 'https://other.example/v1';
  /**
   * A ceiling a provider stated on the *input* allowance, not the window:
   * DashScope's `Range of input length should be [1, 196608]`.
   *
   * 日本語
   * プロバイダーがウィンドウではなく「入力」の許容量として示した上限:
   * DashScope の `Range of input length should be [1, 196608]`。
   */
  const OBSERVED_INPUT_CEILING = 196_608;
  /**
   * A declared window below `OBSERVED_CEILING`, so a server reporting a larger
   * ceiling must not raise the effective window past what config declares.
   *
   * 日本語
   * `OBSERVED_CEILING` より小さい宣言済みウィンドウ。サーバーがより大きな上限を報告しても、
   * 実効ウィンドウを設定の宣言値より大きくしてはならないことの確認に使う。
   */
  const NARROW_WINDOW = 131_072;

  it('keeps reactive overflow recovery off the shared request when the server reports a lower ceiling (#13432)', async () => {
    // Every other canShareCache conjunct holds in this fixture: main model,
    // cache control enabled, provider-reported anchor, and ample headroom
    // against the INFERRED window. Only the server-reported ceiling makes
    // the shared request not fit. Removing the clamp makes generateText
    // reappear (red).
    // 日本語
    // このフィクスチャでは canShareCache の他の条件（メインモデル・キャッシュ制御有効・プロバイダー報告のアンカー・
    // 推定ウィンドウに対する十分な余裕）はすべて満たしている。共有リクエストが収まらない理由は、
    // サーバーが報告した上限だけ。このクランプを外すと generateText が再び呼ばれる（テストが失敗する）。
    const { config } = await expectCold(
      {
        contextWindowSize: INFERRED_WINDOW,
        lastPromptTokenCount: SERVER_REPORTED_ACTUAL,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    expectCacheLog(config, false, false);
  });

  it('clamps the cold output budget to the server-reported ceiling (#13432)', async () => {
    // The cold side-query must keep `prompt + max_tokens` inside the ceiling
    // the server actually enforces. The history is sized so the slimmed input
    // estimate lands above `OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS`;
    // without the clamp `budgetWindow` stays at the inferred window and the
    // unclamped 20_000 reserve overflows the real ceiling.
    // 日本語
    // cold 経路のサイドクエリも、サーバーが実際に強制する上限内に `prompt + max_tokens` を収めなければならない。
    // 履歴は、軽量化後の入力推定値が `OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS` を上回るような大きさにしてある。
    // クランプがないと `budgetWindow` は推定ウィンドウのままで、クランプされない 20_000 の予約分が実際の上限をはみ出す。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 245 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy } = await expectCold(
      {
        history,
        contextWindowSize: INFERRED_WINDOW,
        // An estimate-derived anchor keeps this run on the cold path for a
        // reason independent of the ceiling clamp, so this case isolates the
        // `budgetWindow` half of the fix.
        // 日本語
        // 推定値由来のアンカーにより、上限クランプとは無関係な理由でこの実行を cold 経路に留める。
        // これで修正のうち `budgetWindow` 側だけを切り出して検証できる。
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      config?: { maxOutputTokens?: number };
    };
    // Same estimator the service feeds `computeCompactionOutputBudget`:
    // slimmed contents (history + directive turn) plus the system prompt.
    // 日本語
    // サービスが `computeCompactionOutputBudget` に渡すのと同じ推定方法:
    // 軽量化後の contents（履歴 + 指示ターン）に system プロンプトを加えたもの（1 トークン ≈ 4 文字）。
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the estimate has to sit in the regime where the clamp
    // binds, otherwise the assertion below could pass vacuously.
    // 日本語
    // フィクスチャのガード: 推定値がクランプが効く範囲にないと、下のアサーションが自明に（何も検証せず）通ってしまう。
    expect(coldInputEstimate).toBeGreaterThan(
      OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(
      coldInputEstimate + (request.config?.maxOutputTokens ?? 0),
    ).toBeLessThanOrEqual(OBSERVED_CEILING);
  });

  it('clamps the cold output budget when the compaction selector names the main route (#13432)', async () => {
    // `getCompactionModel()` returns an `authType:id` selector, so picking the
    // model the session already uses yields `openai:test-model` against
    // `getModel()`'s `test-model`. That selector is a different *string* but the
    // same *route*: the send layer resolves it to the main content generator
    // (baseLlmClient.ts:861-871), so the ceiling reported by that endpoint
    // describes this side-query and must bind. Sized against the inferred window
    // instead, the unclamped 20_000 reserve overflows the real ceiling and the
    // server rejects the recovery request itself.
    // 日本語
    // `getCompactionModel()` は `authType:id` 形式のセレクターを返すので、セッションが既に使っているモデルを選ぶと
    // `getModel()` の `test-model` に対して `openai:test-model` になる。文字列は違っても「ルート」は同じで、
    // 送信層はこれをメインの content generator に解決する（baseLlmClient.ts:861-871）。したがって
    // そのエンドポイントが報告した上限はこのサイドクエリにも当てはまり、適用されなければならない。
    // 推定ウィンドウで計算すると、クランプされない 20_000 の予約分が実際の上限をはみ出し、回復リクエスト自体がサーバーに拒否される。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 245 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy } = await expectCold(
      {
        history,
        authType: AuthType.USE_OPENAI,
        compactionModel: `openai:test-model`,
        configuredModels: [
          { id: 'test-model', contextWindowSize: INFERRED_WINDOW },
        ],
        contextWindowSize: INFERRED_WINDOW,
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the estimate sits where the clamp binds, so the
    // assertions below are not vacuous.
    // 日本語
    // フィクスチャのガード: 推定値がクランプの効く範囲にあるので、下のアサーションは自明ではない。
    expect(coldInputEstimate).toBeGreaterThan(
      OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS,
    );
    // The side-query really does carry the selector that resolves to main.
    // サイドクエリは確かにメインに解決されるセレクターを持っている。
    expect(request.model).toBe('openai:test-model');
    expect(request.config?.maxOutputTokens).toBeLessThan(
      COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(
      coldInputEstimate + (request.config?.maxOutputTokens ?? 0),
    ).toBeLessThanOrEqual(OBSERVED_CEILING);
  });

  it('does not clamp a side-query on another route against the reported ceiling (#13876)', async () => {
    // The ceiling was reported by a request sent on a per-turn model override;
    // the side-query runs on the main model's route, which the number never
    // described. The fixture payload exceeds the ceiling, so applying it here
    // shrinks the output budget toward 1 and the truncation guard then drops
    // the summary — on every send, and `force` bypasses the failure breaker, so
    // the session could never compact. Dropping the route check in the service
    // makes maxOutputTokens fall below the reserve (red); the same fixture
    // without the override key clamps, which the test above covers.
    // 日本語
    // この上限は、ターン単位でモデルを上書き（per-turn model override）して送ったリクエストが報告したもの。
    // サイドクエリはメインモデルのルートで動くので、この数値はそのルートについては何も語っていない。
    // フィクスチャのペイロードは上限を超えているため、ここで上限を適用すると出力予算が 1 に向かって縮み、
    // 切り詰めガードが要約を捨てる。それが送信のたびに起き、しかも `force` は失敗ブレーカーを迂回するので、
    // セッションは永遠に圧縮できなくなる。サービスのルート判定を外すと maxOutputTokens が予約分を下回る（失敗）。
    // 上書きキーのない同じフィクスチャならクランプされる（上のテストで検証済み）。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 245 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        contextWindowSize: INFERRED_WINDOW,
        // An estimate-derived anchor keeps this run on the cold path for a
        // reason independent of the ceiling, so this case isolates scoping.
        // 日本語
        // 推定値由来のアンカーで、上限とは無関係な理由で cold 経路に留め、ルートのスコープ判定だけを切り出す。
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
        requestRouteKey: 'override-model@route',
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the same payload sits in the regime where the clamp
    // would bind, so the assertion below is not vacuous.
    // 日本語
    // フィクスチャのガード: 同じペイロードはクランプが効く範囲にあるので、下のアサーションは自明ではない。
    expect(coldInputEstimate).toBeGreaterThan(
      OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(request.model).toBe('test-model');
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('does not budget a cross-endpoint compaction pin against the main endpoint ceiling (#13432)', async () => {
    // The ceiling was reported by the endpoint that rejected the MAIN request.
    // A `\0`-pinned compaction model routes the side-query to a different
    // declared baseUrl (#12760), so that server enforces its own limit: the
    // main ceiling says nothing about it. Clamping anyway floors the budget at
    // 1 once the slimmed payload exceeds the main ceiling, and the truncation
    // guard then drops the summary — on every send, so the session can never
    // be compacted. The receiving model's own window must govern here.
    // 日本語
    // この上限はメインのリクエストを拒否したエンドポイントが報告したもの。`\0` で固定された圧縮用モデルは
    // サイドクエリを別の宣言済み baseUrl へ送る（#12760）ので、そちらのサーバーは独自の上限を持ち、メインの上限は
    // それについて何も示さない。それでもクランプすると、軽量化後のペイロードがメインの上限を超えた時点で予算が 1 になり、
    // 切り詰めガードが要約を捨てる。送信のたびにそうなるので、セッションは永遠に圧縮できない。
    // ここでは受け取る側のモデル自身のウィンドウで判断しなければならない。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 300 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        compactionModel: `openai:compact-model\0${OTHER_ENDPOINT}`,
        configuredModels: [
          {
            id: 'compact-model',
            contextWindowSize: COMPACTION_WINDOW,
            registryBaseUrl: OTHER_ENDPOINT,
          },
        ],
        contextWindowSize: INFERRED_WINDOW,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the payload must exceed the main ceiling (so clamping
    // against it floors the budget) yet still fit the receiving model's window
    // (so the too-small-window guard keeps the pin instead of coalescing).
    // 日本語
    // フィクスチャのガード: ペイロードはメインの上限を超えている必要があり（そうでないとクランプしても予算が縮まない）、
    // かつ受け取るモデルのウィンドウには収まる必要がある（そうでないとウィンドウ過小ガードが固定を外してメインへ戻してしまう）。
    expect(coldInputEstimate).toBeGreaterThan(OBSERVED_CEILING);
    expect(coldInputEstimate + COMPACT_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(
      COMPACTION_WINDOW,
    );
    expect(request.model).toBe(`openai:compact-model\0${OTHER_ENDPOINT}`);
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('keeps the inferred window for a distinct compaction model with no usable registry window (#13432)', async () => {
    // Arm A of the R2-1 family. This side-query reaches a model other than the
    // main one, so the ceiling the main route reported is not evidence about
    // it (#13876); and its own registry row carries no `contextWindowSize`, so
    // there is nothing else to size against but the inferred window. Sized
    // against the main route's ceiling anyway, the output budget floors at 1
    // once the payload exceeds it, the truncation guard drops the summary, and
    // `force` bypassing the failure breaker means the session never compacts.
    // 日本語
    // R2-1 系統の A パターン。このサイドクエリはメイン以外のモデルに届くので、メインルートが報告した上限は
    // そのモデルについての根拠にならない（#13876）。さらにそのモデルのレジストリ行には `contextWindowSize` がないので、
    // 推定ウィンドウ以外に基準がない。それでもメインルートの上限で計算すると、ペイロードが上限を超えた時点で
    // 出力予算が 1 になり、切り詰めガードが要約を捨て、`force` が失敗ブレーカーを迂回するため、セッションは永遠に圧縮されない。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 300 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        compactionModel: 'compact-model',
        configuredModels: [{ id: 'compact-model', contextWindowSize: 0 }],
        contextWindowSize: INFERRED_WINDOW,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the payload must exceed the main route's ceiling,
    // otherwise consuming that ceiling here would not bind and the case would
    // pass vacuously.
    // 日本語
    // フィクスチャのガード: ペイロードがメインルートの上限を超えていないと、ここでその上限を使っても効かず、
    // テストが自明に通ってしまう。
    expect(coldInputEstimate).toBeGreaterThan(OBSERVED_CEILING);
    expect(request.model).toBe('compact-model');
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('keeps a distinct compaction model on its own window when it shares the main route (#13432)', async () => {
    // The same-route sibling of the `\0`-pinned case above: the selector names
    // another model without an `authType:` prefix or an endpoint pin, so the
    // side-query reaches a different model over the same endpoint. That model's
    // registry window governs it, and the main route's ceiling does not — the
    // two cases must not be distinguishable only by the endpoint check.
    // 日本語
    // 上の `\0` 固定ケースの「同一ルート版」: セレクターは `authType:` 接頭辞もエンドポイント固定もない別モデルを指すので、
    // サイドクエリは同じエンドポイント上の別モデルに届く。そのモデルのレジストリ上のウィンドウが基準になり、
    // メインルートの上限は使わない。2 つのケースをエンドポイント判定だけで区別するような実装になってはならない。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 300 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        compactionModel: 'compact-model',
        configuredModels: [
          { id: 'compact-model', contextWindowSize: COMPACTION_WINDOW },
        ],
        contextWindowSize: INFERRED_WINDOW,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the payload exceeds the main route's ceiling (so clamping
    // against it floors the budget) yet fits the receiving model's own window
    // (so the too-small-window guard keeps the selector instead of coalescing).
    // 日本語
    // フィクスチャのガード: ペイロードはメインルートの上限を超え（そのためその上限でクランプすると予算が 1 になる）、
    // かつ受け取るモデル自身のウィンドウには収まる（そのためウィンドウ過小ガードがセレクターを外してメインへ戻さない）。
    expect(coldInputEstimate).toBeGreaterThan(OBSERVED_CEILING);
    expect(coldInputEstimate + COMPACT_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(
      COMPACTION_WINDOW,
    );
    expect(request.model).toBe('compact-model');
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('does not size a window from a bound the server stated on the input (#13876)', async () => {
    // Arm B of the R2-1 family. DashScope rejects the request with `Range of
    // input length should be [1, 196608]`: that number is the prompt
    // allowance, and a request is free to stack output on top of it, so
    // `prompt + max_tokens <= window` is not the server's rule. A reactive
    // recovery whose slimmed estimate sits just under the ceiling — which is
    // exactly where the reported rejection put it — then gets a budget of a
    // few hundred tokens, the truncation guard drops the summary, and the
    // session never compacts.
    // 日本語
    // R2-1 系統の B パターン。DashScope は `Range of input length should be [1, 196608]` でリクエストを拒否する。
    // この数値は prompt（入力）の許容量で、出力はその上に積んでよいので、`prompt + max_tokens <= window` は
    // このサーバーのルールではない。報告された拒否のとおり、軽量化後の推定値が上限のすぐ下にある反応的回復で
    // これをウィンドウとして扱うと、出力予算が数百トークンになり、切り詰めガードが要約を捨て、セッションは永遠に圧縮されない。
    const chunk = 'x'.repeat(4_000);
    const history = turns(
      ...Array.from({ length: 196 }, (_, i) => `chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        contextWindowSize: INFERRED_WINDOW,
        // An estimate-derived anchor keeps this run on the cold path for a
        // reason independent of the ceiling, so this case isolates the
        // `budgetWindow` half of the fix.
        // 日本語
        // 推定値由来のアンカーで、上限とは無関係な理由で cold 経路に留め、修正のうち `budgetWindow` 側だけを切り出す。
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_INPUT_CEILING,
        observedServerCeilingKind: 'input',
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the payload must still fit the server's input bound (so
    // the compaction request itself is admissible), and consuming that bound
    // as a window must floor the budget under the stubbed 500-token output (so
    // the regression would really drop the summary rather than shrink it).
    // 日本語
    // フィクスチャのガード: ペイロードはサーバーの入力上限に収まっている必要があり（圧縮リクエスト自体が受理されるため）、
    // かつその上限をウィンドウとして扱うと予算がスタブの出力 500 トークン以下に落ちる必要がある
    // （そうでないと、退行したとき要約が単に縮むだけで、実際に捨てられることにならない）。
    expect(coldInputEstimate).toBeLessThanOrEqual(OBSERVED_INPUT_CEILING);
    expect(
      computeCompactionOutputBudget(coldInputEstimate, OBSERVED_INPUT_CEILING),
    ).toBeLessThanOrEqual(500);
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('does not let a ceiling above the declared window raise the reactive window (#13432)', async () => {
    // The ceiling is a cap, not a floor: it may only lower the effective
    // window. A llama.cpp `-c 262144` endpoint serving an id whose catalog row
    // is smaller reports a number above `contextWindowSize`, and sizing against
    // the ceiling instead of the declared window would reserve an output budget
    // the model cannot hold — failing exactly the recovery the ceiling exists
    // to make fit.
    // 日本語
    // 上限（ceiling）は「上限」であって「下限」ではない: 実効ウィンドウを下げることはあっても上げてはならない。
    // llama.cpp を `-c 262144` で起動し、カタログ上のウィンドウがより小さい id で提供すると、`contextWindowSize` より
    // 大きい数値が報告される。宣言済みウィンドウではなくその上限で計算すると、モデルが収容できない出力予算を予約してしまい、
    // 上限を使う目的である「回復リクエストを収める」ことそのものに失敗する。
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 122 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        contextWindowSize: NARROW_WINDOW,
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the declared window must clamp the budget under the fixed
    // 20_000 ceiling — otherwise ignoring the window would be invisible — with
    // room over the stubbed 500-token output for the summary to survive.
    // 日本語
    // フィクスチャのガード: 宣言済みウィンドウにより、予算が固定上限 20_000 未満にクランプされている必要がある
    // （そうでないとウィンドウを無視しても見分けがつかない）。かつ要約が残るよう、スタブの出力 500 トークンより余裕がある必要がある。
    expect(
      NARROW_WINDOW - coldInputEstimate - COMPACTION_BUDGET_SAFETY_MARGIN,
    ).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(NARROW_WINDOW - coldInputEstimate - 2_000).toBeGreaterThan(500);
    expect(request.config?.maxOutputTokens).toBeLessThan(
      COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(request.config?.maxOutputTokens).toBeGreaterThan(500);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('labels the server-reported ceiling apart from the inferred window in the skip log (#13432)', async () => {
    // The two numbers this PR separates must not collapse into one printed
    // value. An inferred window of 262_144 with no server ceiling and an
    // inferred window of 1_000_000 clamped by a server-reported 262_144 are
    // different states with different causes, so the skip log has to say
    // which one it is in.
    // 日本語
    // この PR で分けた 2 つの数値を、ログ上で 1 つの値に潰してはならない。「推定ウィンドウ 262_144 でサーバー上限なし」と
    // 「推定ウィンドウ 1_000_000 をサーバー報告の 262_144 でクランプ」は、原因の異なる別の状態なので、
    // キャッシュ共有スキップのログはどちらなのかを明示しなければならない。
    const skipLog = async (
      contextWindowSize: number,
      observedServerCeiling: number | undefined,
    ) => {
      compressionDebugLines.length = 0;
      await expectCold(
        { contextWindowSize, lastPromptTokenCount: SERVER_REPORTED_ACTUAL },
        {
          originalTokenCount: SERVER_REPORTED_ACTUAL,
          precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
          observedServerCeiling,
        },
      );
      const line = compressionDebugLines.find((l) =>
        l.includes('skipping cache sharing'),
      );
      expect(line).toBeDefined();
      return line!;
    };
    const clamped = await skipLog(INFERRED_WINDOW, OBSERVED_CEILING);
    const inferred = await skipLog(OBSERVED_CEILING, undefined);
    expect(clamped).toContain(`window=${INFERRED_WINDOW}`);
    expect(clamped).toContain(`ceiling=${OBSERVED_CEILING}`);
    expect(inferred).toContain(`window=${OBSERVED_CEILING}`);
    expect(inferred).toContain('ceiling=none');
    expect(clamped).not.toBe(inferred);
    // The sentence must name the limit the request actually exceeded: here the
    // request (~300K) is far below the inferred window, so claiming it exceeded
    // that window would be false, and the cause — the server ceiling — is the
    // number the sentence has to put under its own label.
    // 日本語
    // 文面は、リクエストが実際に超えた上限を名指ししなければならない。ここでのリクエスト（約 300K）は推定ウィンドウより
    // はるかに小さいので「そのウィンドウを超えた」と書けば誤りになる。原因であるサーバー上限の数値を、専用のラベルで示す必要がある。
    expect(clamped).toContain('exceeds the effective context limit');
    expect(clamped).toContain(`effectiveLimit=${OBSERVED_CEILING}`);
  });
});

// 【補足】cheap-gate（API 呼び出し前の安価なしきい値判定）は、API が報告した直近トークン数だけでなく、
// これから送る保留中のユーザーメッセージの推定トークン数も加えて判定することを検証する。
describe('ChatCompressionService.compress cheap-gate uses estimated tokens', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('triggers compaction when API-reported tokens are below threshold but estimated tokens with the pending user message exceed it', async () => {
    // 200K window, computeThresholds(200K).auto = 167K
    // originalTokenCount = 160K (under by 7K)
    // user message ~ 10K tokens (40K chars / 4) -> effectiveTokens = 170K, crosses 167K
    // 日本語
    // 200K ウィンドウ、computeThresholds(200K).auto = 167K
    // originalTokenCount = 160K（しきい値より 7K 少ない）
    // ユーザーメッセージ ~ 10K トークン（40K 文字 / 4）→ effectiveTokens = 170K となり 167K を超える
    await expectGate(true, 200_000, 160_000, {
      summary: ['<state_snapshot>x</state_snapshot>', usage(100, 50)],
      pendingUserMessage: userText('x'.repeat(40_000)),
    });
  });

  it('NOOPs when neither originalTokenCount nor estimated total reaches threshold', async () => {
    await expectGate(false, 200_000, 80_000, {
      pendingUserMessage: userText('short'),
    });
  });
});

// 【補足】isBelowCompactionWarn(): 直近の prompt トークン数が warn（警告）しきい値未満かを判定するヘルパー。
// core/client.ts と cli の acp-integration/session/Session.ts から、メモリ抽出をスキップしてよいターン（belowCompactionWarn）の判定に使われる。
// Config からウィンドウサイズと autoCompactThreshold（割合）を読み、computeThresholds で warn を求める。
describe('isBelowCompactionWarn', () => {
  const config = {
    getContentGeneratorConfig: () => ({ contextWindowSize: 200_000 }),
    getAutoCompactThreshold: () => undefined,
  } as unknown as Config;

  it('compares the prompt with the warning tier', () => {
    const { warn } = computeThresholds(200_000);
    expect(isBelowCompactionWarn(config, warn - 1)).toBe(true);
    expect(isBelowCompactionWarn(config, warn)).toBe(false);
  });

  // 【補足】0 は「このルートでまだトークン数の報告がない」を意味するので、安全側（未満ではない = false）に倒す。
  it('fails closed on a zero count, which means no report for the route', () => {
    expect(isBelowCompactionWarn(config, 0)).toBe(false);
  });

  // The fake above reports exactly what the implementation falls back to —
  // DEFAULT_TOKEN_LIMIT is 200_000, and computeThresholds already defaults an
  // undefined pct to DEFAULT_PCT — so it cannot fail when a fallback is taken.
  // Each case below follows one config value instead of one fallback; the
  // fallback itself is pinned by the no-window case at the end.
  // 日本語
  // 上のフェイク Config は、実装のフォールバック値とちょうど同じ値を返している（DEFAULT_TOKEN_LIMIT は 200_000 で、
  // computeThresholds は pct が undefined なら DEFAULT_PCT を使う）。そのためフォールバックが使われても失敗しない。
  // 以下の各ケースは、フォールバックではなく Config の値 1 つずつに従うことを確認する。フォールバック自体は最後の
  // ウィンドウなしケースで固定している。
  it('follows the config window, not the DEFAULT_TOKEN_LIMIT fallback', () => {
    const config32k = {
      getContentGeneratorConfig: () => ({ contextWindowSize: 32_000 }),
      getAutoCompactThreshold: () => undefined,
    } as unknown as Config;
    expect(
      isBelowCompactionWarn(config32k, computeThresholds(32_000).warn - 1),
    ).toBe(true);
    // Below the 200K tier but far above the 32K one: green only while the
    // window comes from the config.
    // 日本語
    // 200K の段階より下だが 32K の段階よりはるかに上: ウィンドウが Config から来ている間だけ成功する。
    expect(
      isBelowCompactionWarn(config32k, computeThresholds(200_000).warn - 1),
    ).toBe(false);
  });

  it('follows an autoCompactThreshold override, not DEFAULT_PCT', () => {
    const configHalf = {
      getContentGeneratorConfig: () => ({ contextWindowSize: 200_000 }),
      getAutoCompactThreshold: () => 0.5,
    } as unknown as Config;
    const overridden = computeThresholds(200_000, 0.5).warn; // 80_000 （= 80_000）
    // Pins this case's own teeth: if DEFAULT_PCT ever moved to 0.5 the two
    // tiers would coincide and the assertions below would stop discriminating.
    // 日本語
    // このケース自身の検出力を固定する: もし DEFAULT_PCT が 0.5 に変わったら 2 つの段階が一致し、
    // 下のアサーションは区別できなくなってしまう。
    expect(overridden).not.toBe(computeThresholds(200_000).warn); // 147_000 （= 147_000）
    expect(isBelowCompactionWarn(configHalf, overridden - 1)).toBe(true);
    expect(isBelowCompactionWarn(configHalf, overridden)).toBe(false);
  });

  it('uses the default limit when the config reports no window at all', () => {
    // The `?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT` arm no earlier case
    // reaches: a config without a generator config. Falling back to 0 instead
    // would put every prompt above the tier, so the cadence experiment would
    // never skip a turn and the paired runs would measure nothing.
    // 日本語
    // これまでのケースが到達しない `?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT` の分岐: generator 設定を持たない Config。
    // ここで 0 にフォールバックすると、すべてのプロンプトが段階を超えた扱いになり、間隔調整の実験は一度もターンを
    // スキップしなくなって、対になった比較実行が何も測れなくなる。
    // 【補足】一方、明示的にウィンドウ 0 が設定された場合は ?? が効かない（0 は null/undefined ではない）ので false になる。
    const configNoWindow = {
      getContentGeneratorConfig: () => undefined,
      getAutoCompactThreshold: () => undefined,
    } as unknown as Config;
    const configZeroWindow = {
      getContentGeneratorConfig: () => ({ contextWindowSize: 0 }),
      getAutoCompactThreshold: () => undefined,
    } as unknown as Config;
    expect(isBelowCompactionWarn(configNoWindow, 1_000)).toBe(true);
    expect(isBelowCompactionWarn(configZeroWindow, 1_000)).toBe(false);
  });
});

// 【補足】computeThresholds(window, pct): 3 段階のしきい値を計算する純粋関数のテスト。
// - effectiveWindow = window − SUMMARY_RESERVE(20K)（要約出力のための予約を除いた実効ウィンドウ）
// - auto = min(window × pct(既定 0.85), effectiveWindow − AUTOCOMPACT_BUFFER(13K))
//   ただし後者（ceiling）が 0 以下になる小さなウィンドウでは、割合による値（proportional floor）を使う
// - warn = max(0, auto − WARN_BUFFER(20K))
// - hard = min(window, max(effectiveWindow − HARD_BUFFER(3K), auto + HARD_BUFFER))（原則 auto より上の独立した段階）
// 各テストは代表的なウィンドウサイズで具体的な数値を固定している。
describe('computeThresholds', () => {
  it('32K window — degenerate ceiling, proportional floor governs auto', () => {
    // effectiveWindow 12K, ceiling = 12K - 13K = -1K (≤ 0) → auto falls back to
    // the proportional floor (0.85 * 32K).
    // 日本語
    // effectiveWindow 12K、ceiling = 12K - 13K = -1K（0 以下）→ auto は割合による下限（0.85 * 32K）にフォールバックする。
    const t = computeThresholds(32_000);
    expect(t.warn).toBe(7_200); // auto - WARN_BUFFER = 27.2K - 20K （warn の計算式: auto - WARN_BUFFER = 27.2K - 20K）
    expect(t.auto).toBe(27_200); // proportional floor: 0.85 * 32K （割合による下限: 0.85 * 32K）
    expect(t.hard).toBe(30_200); // auto + HARD_BUFFER = 27.2K + 3K （hard の計算式: auto + HARD_BUFFER = 27.2K + 3K）
    expect(t.effectiveWindow).toBe(12_000);
  });

  // 【補足】issue #4945: 以前は hard が auto 以下になり得て、警告段階を飛ばして即強制圧縮になる問題があった【推測】。
  it('60K window — ceiling governs auto; hard stays above auto (issue #4945)', () => {
    // ceiling = ew(40K) - 13K = 27K < proportional(51K) → auto = ceiling.
    // ceiling = ew(40K) - 13K = 27K が割合による値(51K) より小さい → auto = ceiling。
    const t = computeThresholds(60_000);
    expect(t.warn).toBe(7_000); // auto - WARN_BUFFER = 27K - 20K （warn の計算式: auto - WARN_BUFFER = 27K - 20K）
    expect(t.auto).toBe(27_000); // min(0.85*60K=51K, ew-13K=27K) （小さい方を採用）
    expect(t.hard).toBe(37_000); // ew - HARD_BUFFER = 40K - 3K （hard の計算式: ew - HARD_BUFFER = 40K - 3K）
    expect(t.hard).toBeGreaterThan(t.auto);
    expect(t.effectiveWindow).toBe(40_000);
  });

  it('128K window — ceiling governs auto (leaves room to compress)', () => {
    // ceiling = ew(108K) - 13K = 95K < proportional(108.8K) → auto = ceiling.
    // auto + SUMMARY_RESERVE = 95K + 20K = 115K ≤ 128K, so the summary fits.
    // 日本語
    // ceiling = ew(108K) - 13K = 95K < 割合(108.8K) → auto = ceiling。
    // auto + SUMMARY_RESERVE = 95K + 20K = 115K ≤ 128K なので、要約が収まる。
    const t = computeThresholds(128_000);
    expect(t.warn).toBe(75_000); // auto - WARN_BUFFER = 95K - 20K （warn の計算式: auto - WARN_BUFFER = 95K - 20K）
    expect(t.auto).toBe(95_000); // min(0.85*128K=108.8K, ew-13K=95K) （小さい方を採用）
    expect(t.hard).toBe(105_000); // ew - HARD_BUFFER = 108K - 3K （hard の計算式: ew - HARD_BUFFER = 108K - 3K）
    expect(t.effectiveWindow).toBe(108_000);
  });

  it('200K window — ceiling governs auto (167K), just below proportional', () => {
    // ceiling = ew(180K) - 13K = 167K < proportional(170K) → auto = 167K.
    // ceiling = ew(180K) - 13K = 167K が割合による値(170K) より小さい → auto = 167K。
    const t = computeThresholds(200_000);
    expect(t.warn).toBe(147_000); // auto - WARN_BUFFER = 167K - 20K （warn の計算式: auto - WARN_BUFFER = 167K - 20K）
    expect(t.auto).toBe(167_000); // min(0.85*200K=170K, ew-13K=167K) （小さい方を採用）
    expect(t.hard).toBe(177_000); // ew - HARD_BUFFER = 180K - 3K （hard の計算式: ew - HARD_BUFFER = 180K - 3K）
  });

  it('1M window — proportional governs auto (85%), never crowds the ceiling', () => {
    // proportional(850K) < ceiling(967K) → auto = 850K, not ~97% of the window.
    // 割合(850K) < ceiling(967K) → auto = 850K。ウィンドウの ~97% まで詰め込まない。
    const t = computeThresholds(1_000_000);
    expect(t.warn).toBe(830_000); // auto - WARN_BUFFER = 850K - 20K （warn の計算式: auto - WARN_BUFFER = 850K - 20K）
    expect(t.auto).toBe(850_000); // min(0.85*1M=850K, ew-13K=967K) （小さい方を採用）
    expect(t.hard).toBe(977_000); // ew - HARD_BUFFER = 980K - 3K （hard の計算式: ew - HARD_BUFFER = 980K - 3K）
  });

  it('extreme small window (10K) does not crash; returns sane values', () => {
    const t = computeThresholds(10_000);
    expect(t.auto).toBeGreaterThan(0);
    expect(t.warn).toBeGreaterThanOrEqual(0);
    expect(t.warn).toBeLessThanOrEqual(t.auto);
    expect(t.auto).toBeLessThanOrEqual(t.hard);
    // window < SUMMARY_RESERVE: effectiveWindow clamps to 0 and the ceiling is
    // negative, so auto falls back to the proportional floor (0.85 * 10K = 8.5K);
    // warn = max(0, 8.5K - 20K) = 0.
    // 日本語
    // window < SUMMARY_RESERVE: effectiveWindow は 0 にクランプされ ceiling は負になるので、auto は割合による下限
    // （0.85 * 10K = 8.5K）にフォールバックする。warn = max(0, 8.5K - 20K) = 0。
    expect(t.auto).toBe(8_500);
    expect(t.warn).toBe(0);
    expect(t.effectiveWindow).toBe(0);
  });

  it('zero window returns effectiveWindow=0 and non-negative tiers', () => {
    const t = computeThresholds(0);
    expect(t.effectiveWindow).toBe(0);
    expect(t.warn).toBe(0);
    expect(t.auto).toBe(0);
    expect(t.hard).toBe(0);
  });

  // 【補足】不変条件（invariant）: どのウィンドウでも warn ≤ auto < hard の順序が保たれること（UI の段階表示や判定順序の前提）。
  it('thresholds always satisfy warn <= auto < hard for non-zero windows', () => {
    for (const w of [
      10_000, 32_000, 60_000, 64_000, 128_000, 200_000, 256_000, 1_000_000,
    ]) {
      const t = computeThresholds(w);
      expect(t.warn).toBeLessThanOrEqual(t.auto);
      expect(t.auto).toBeLessThan(t.hard);
    }
  });

  // 【補足】ユーザー設定の自動圧縮しきい値（pct = ウィンドウに対する割合）を渡した場合の挙動。範囲外や NaN の扱いも含む。
  describe('custom pct parameter', () => {
    it('uses DEFAULT_PCT when pct is not provided', () => {
      const defaultResult = computeThresholds(32_000);
      const explicitDefault = computeThresholds(32_000, 0.85);
      expect(explicitDefault).toEqual(defaultResult);
    });

    it('custom pct=0.5 lowers the proportional floor on a degenerate window', () => {
      // 32K: ceiling ≤ 0 → auto = proportional floor = 0.5 * 32K.
      // 32K: ceiling ≤ 0 → auto = 割合による下限 = 0.5 * 32K。
      const t = computeThresholds(32_000, 0.5);
      expect(t.auto).toBe(16_000); // 0.5 * 32K （割合による値）
      expect(t.warn).toBe(0); // max(0, 16K - 20K) （warn の計算式: max(0, 16K - 20K)）
    });

    it('custom pct=0.9 raises the proportional floor on a degenerate window', () => {
      const t = computeThresholds(32_000, 0.9);
      expect(t.auto).toBe(28_800); // 0.9 * 32K （割合による値）
      expect(t.warn).toBe(8_800); // 28.8K - 20K （warn の計算式: 28.8K - 20K）
    });

    it('custom pct DOES pull auto earlier on large windows (ceiling semantics)', () => {
      // Under min-semantics the proportional term governs large windows, so a
      // lower pct compacts earlier — matching claude-code's Math.min override.
      // 日本語
      // min による定義では大きなウィンドウで割合の項が支配するので、pct を下げると早めに圧縮する。
      // これは claude-code の Math.min による上書きと同じ挙動。
      const defaultResult = computeThresholds(1_000_000);
      const customPct = computeThresholds(1_000_000, 0.5);
      expect(defaultResult.auto).toBe(850_000); // 0.85 * 1M （割合による値）
      expect(customPct.auto).toBe(500_000); // 0.5 * 1M < ceiling(967K) （割合による値が ceiling より小さいので採用される）
      expect(customPct.auto).toBeLessThan(defaultResult.auto);
    });

    it('custom pct preserves warn <= auto < hard invariant', () => {
      for (const pct of [0.3, 0.5, 0.6, 0.8, 0.9]) {
        for (const w of [10_000, 32_000, 128_000, 200_000]) {
          const t = computeThresholds(w, pct);
          expect(t.warn).toBeLessThanOrEqual(t.auto);
          expect(t.auto).toBeLessThan(t.hard);
        }
      }
    });

    it('pct=0 produces auto=0 for small windows (proportional floor is 0)', () => {
      const t = computeThresholds(32_000, 0);
      // 0 * 32000 = 0; ceiling is negative → auto = proportional floor = 0.
      // 0 * 32000 = 0。ceiling は負 → auto = 割合による下限 = 0。
      expect(t.auto).toBe(0);
      // warn = max(0, 0 - WARN_BUFFER) = 0
      // warn は max(0, 0 - WARN_BUFFER) なので 0 になる
      expect(t.warn).toBeLessThanOrEqual(t.auto);
      // hard is clamped to max(rawHard, auto + HARD_BUFFER)
      // hard は max(rawHard, auto + HARD_BUFFER) にクランプされる
      expect(t.hard).toBeGreaterThan(t.auto);
    });

    it('pct=1 sets proportional auto to full window; hard may equal auto for small windows', () => {
      const t = computeThresholds(32_000, 1);
      expect(t.auto).toBe(32_000);
      expect(t.warn).toBeLessThanOrEqual(t.auto);
      // For 32K window: hard = min(32000, max(effectiveWindow - HARD_BUFFER, 32000 + HARD_BUFFER)) = 32000
      // 32K ウィンドウの場合: hard = min(32000, max(effectiveWindow - HARD_BUFFER, 32000 + HARD_BUFFER)) = 32000
      // 【補足】hard は window を超えられないので、pct=1 の小さなウィンドウでは hard = auto になり得る（例外ケース）。
      expect(t.hard).toBeLessThanOrEqual(t.auto);
    });

    it('pct=1 on a large window: ceiling still caps auto below the window', () => {
      // Even at pct=1 the absolute ceiling governs, so auto never reaches the
      // full window — the key protection of the min-semantics.
      // 日本語
      // pct=1 でも絶対的な ceiling が効くので、auto がウィンドウ全体に達することはない。これが min による定義の要となる保護。
      const t = computeThresholds(200_000, 1);
      expect(t.auto).toBe(167_000); // min(200K, ew-13K=167K) （auto の計算式: min(200K, ew-13K=167K)）
      expect(t.hard).toBe(177_000); // ew - 3K （hard の計算式: ew - HARD_BUFFER）
      expect(t.warn).toBeLessThanOrEqual(t.auto);
    });

    it('clamps negative pct to 0', () => {
      expect(computeThresholds(32_000, -0.5)).toEqual(
        computeThresholds(32_000, 0),
      );
    });

    it('clamps pct > 1 to 1', () => {
      expect(computeThresholds(32_000, 1.5)).toEqual(
        computeThresholds(32_000, 1),
      );
    });

    it('NaN pct falls back to DEFAULT_PCT (via Number.isFinite check)', () => {
      expect(computeThresholds(32_000, NaN)).toEqual(
        computeThresholds(32_000), // no pct arg = DEFAULT_PCT （pct 引数なし = DEFAULT_PCT）
      );
    });
  });
});

// 【補足】要約対象と「保持する操作（retained operation）」の分割を検証するスイート。
// 圧縮では最新の完結した応答（とその直前の依頼）は要約せずに圧縮後履歴へそのまま残し、それより前だけを要約する。
// 保留中のツール結果（pendingUserMessage）の扱いと、トランスクリプトのヒントの付け替えも検証する。
describe('ChatCompressionService.compress — summary and retained operation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** An inspect-repo turn ending in a read_file call awaiting its result. （リポジトリ調査ターンで、結果待ちの read_file 呼び出しで終わる履歴） */
  const pendingReadHistory = (): Content[] => [
    userText('inspect the repository'),
    content(
      'model',
      fnCall('read_file', { file_path: 'README.md' }, 'tool-call-1'),
    ),
  ];
  const readResult = (output: string) =>
    content('user', fnResponse('read_file', { output }, 'tool-call-1'));

  it('sends only history before the latest complete response to the summary side-query', async () => {
    const runSideQuerySpy = spySideQuery('TEST SUMMARY', usage(100, 50));

    await compressWith(
      fakeChat(
        turns('first request', 'first reply', 'second request', 'second reply'),
      ),
      fakeConfig(),
      { trigger: 'manual' },
    );

    const calledWith = runSideQuerySpy.mock.calls[0]![1] as {
      contents: Array<{ parts: Array<{ text?: string }> }>;
    };
    // Three prefix entries + the summary directive; the last response is retained.
    // プレフィックス 3 エントリ + 要約指示 1 つ。最後の応答は要約せず保持される。
    expect(calledWith.contents).toHaveLength(4);
    expect(JSON.stringify(calledWith.contents)).not.toContain('second reply');
    expect(calledWith.contents[0].parts[0].text).toContain('first request');
  });

  // 【補足】結果待ちの functionCall に対応する保留中の functionResponse は要約リクエストに含め、
  // 圧縮後履歴の末尾には元の functionCall を残す（次に送る functionResponse との対応を保つため）。
  it('includes a pending tool result in the summary side-query', async () => {
    const runSideQuerySpy = spySideQuery('TEST SUMMARY', usage(170_000, 500));

    const result = await compressWith(
      fakeChat(pendingReadHistory()),
      fakeConfig(),
      { trigger: 'auto', pendingUserMessage: readResult('README contents') },
    );

    const calledWith = runSideQuerySpy.mock.calls[0]![1] as {
      contents: Array<{
        parts: Array<{
          functionResponse?: { id?: string };
          text?: string;
        }>;
      }>;
    };
    expect(calledWith.contents).toHaveLength(4);
    expect(calledWith.contents[2].parts[0].functionResponse?.id).toBe(
      'tool-call-1',
    );
    expect(
      result.newHistory
        ?.at(-1)
        ?.parts?.some((part) => part.functionCall?.id === 'tool-call-1'),
    ).toBe(true);
  });

  // 【補足】保留中のツール結果はまだ originalTokenCount（直近の送信済みトークン数）に含まれていないので、
  // 新トークン数の計算でそこから差し引いてはならない（差し引くと負になる）。
  it('does not subtract pending tool result tokens from original history', async () => {
    spySideQuery('TEST SUMMARY', usage(220_000, 500));

    const result = await compressWith(
      fakeChat(pendingReadHistory()),
      fakeConfig(),
      { trigger: 'auto', pendingUserMessage: readResult('x'.repeat(160_000)) },
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeGreaterThan(0);
  });

  // 【補足】圧縮後履歴は [要約を含む user ターン, ack の model ターン, ...] の形。トランスクリプトのパスが分かれば
  // 要約にヒント文を足し、そのトークン数（(文字数 + 区切りの改行 2) / 4）だけ newTokenCount が増えることを確認する。
  it('produces newHistory composed via composePostCompactHistory', async () => {
    spySideQuery('SUM_TXT', usage(170_000, 500));
    const withoutHint = await compressWith(
      fakeChat(turns('hi', 'hello', 'how are you', 'fine')),
      fakeConfig(),
      { trigger: 'manual' },
    );
    const path = '/project/chat.jsonl';
    const hint = buildCompactionTranscriptHint(path);
    const result = await compressWith(
      fakeChat(turns('hi', 'hello', 'how are you', 'fine')),
      fakeConfig(),
      {
        trigger: 'manual',
        getExistingTranscriptPath: async () => path,
      },
    );

    expect(result.newHistory).not.toBeNull();
    expect(result.newHistory![0].role).toBe('user');
    const firstPart = result.newHistory![0].parts?.[0] as { text?: string };
    expect(firstPart.text).toContain('SUM_TXT');
    expect(firstPart.text).toContain(hint);
    expect(result.info.newTokenCount).toBe(
      withoutHint.info.newTokenCount + Math.ceil((hint.length + 2) / 4),
    );
    expect(result.newHistory![1].role).toBe('model');
  });

  // 【補足】本物の LlmChat を使い、前回の圧縮要約に含まれる古いヒント（/stale のパス）が今回の要約リクエストから除かれ、
  // 新しいパスのヒントに置き換わることを確認する。元のチャット履歴自体は書き換えない（非破壊）ことと、
  // 古いヒント分のトークンが newTokenCount から正しく差し引かれることも検証する。
  it('strips the prior hint from the real curated Summary parts before summarizing', async () => {
    const stale = buildCompactionTranscriptHint('/stale/chat.jsonl');
    const previousSummary = postCompactModule.postProcessSummary(
      'Earlier summary',
      stale,
    );
    const summarize = spySideQuery('SUM_TXT', usage(170_000, 500));
    const config = fakeConfig();
    const makeChat = (summary: string) =>
      new LlmChat(
        config,
        {},
        [
          userText('startup prelude'),
          ...turns(
            summary,
            'Got it. Thanks for the additional context!',
            'new prompt',
            'new reply',
          ),
        ],
        {} as ChatRecordingService,
      );
    const chat = makeChat(previousSummary);
    expect(chat.getHistoryShallow(true)[0].parts).toEqual([
      { text: 'startup prelude' },
      { text: previousSummary },
    ]);

    const result = await compressWith(chat, config, {
      trigger: 'manual',
      getExistingTranscriptPath: async () => '/current/chat.jsonl',
    });

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(summarize.mock.calls)).not.toContain('/stale');
    expect(JSON.stringify(summarize.mock.calls)).toContain('startup prelude');
    expect(chat.getHistoryShallow(true)[0].parts?.[1].text).toBe(
      previousSummary,
    );
    expect(result.newHistory?.[0].parts?.[0].text).toContain(
      buildCompactionTranscriptHint('/current/chat.jsonl'),
    );

    const noPrior = makeChat(
      postCompactModule.postProcessSummary('Earlier summary'),
    );
    const noPriorResult = await compressWith(noPrior, config, {
      trigger: 'manual',
      getExistingTranscriptPath: async () => '/current/chat.jsonl',
    });
    const oldHintTokens =
      estimateContentTokens(chat.getHistoryShallow(true).slice(0, 2)) -
      estimateContentTokens(noPrior.getHistoryShallow(true).slice(0, 2));
    expect(oldHintTokens).toBeGreaterThan(0);
    expect(result.info.newTokenCount).toBe(
      noPriorResult.info.newTokenCount - oldHintTokens,
    );
  });
});

// 【補足】cheap-gate のしきい値が computeThresholds(...).auto と一致することを、具体的なトークン数で確認するスイート。
describe('ChatCompressionService.compress cheap-gate uses computeThresholds.auto', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('on a 200K window with originalTokenCount=160K, NOOPs (below auto=167K)', () =>
    expectGate(false, 200_000, 160_000));

  it('on a 200K window with originalTokenCount=171K, falls through cheap-gate (above auto=167K)', () =>
    // 171K > 167K (computeThresholds(200K).auto = min(0.85 × 200K, ew − 13K)), cheap-gate lets through
    // 171K > 167K（computeThresholds(200K).auto = min(0.85 × 200K, ew − 13K)）なので cheap-gate を通過する
    expectGate(true, 200_000, 171_000, { summary: SNAPSHOT_SUMMARY }));

  it('with custom threshold 0.5, triggers compression at lower token count (32K window)', () =>
    // computeThresholds(32000, 0.5).auto = 16000 (degenerate window: ceiling
    // ≤ 0, so auto falls back to the proportional floor 0.5 × 32K)
    // 20K > 16K → falls through cheap-gate
    // 日本語
    // computeThresholds(32000, 0.5).auto = 16000（縮退ウィンドウ: ceiling ≤ 0 なので、auto は割合による下限 0.5 × 32K）
    // 20K > 16K → cheap-gate を通過する
    expectGate(true, 32_000, 20_000, { threshold: 0.5 }));

  it('with default threshold, NOOPs at same token count (32K window, 20K tokens)', () =>
    // getAutoCompactThreshold returns undefined → default 0.85
    // computeThresholds(32000).auto = 27200 (degenerate → 0.85 × 32K)
    // 20K < 27.2K → NOOP
    // 日本語
    // getAutoCompactThreshold は undefined を返す → 既定の 0.85
    // computeThresholds(32000).auto = 27200（縮退 → 0.85 × 32K）
    // 20K < 27.2K → NOOP
    expectGate(false, 32_000, 20_000));
});

// 【補足】cheap-gate はウィンドウ全体を基準に判定する（出力予約分をウィンドウから先に差し引かない）ことの確認。
// 以前（#5957）は 64K を差し引いていたため、131K ウィンドウで早すぎる圧縮が起きていた。
describe('ChatCompressionService.compress cheap-gate runs against the full window', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('131K window NOOPs at 90K (auto = min(0.85 × 131072, ew − 13K) ≈ 98K)', () =>
    expectGate(false, 131_072, 90_000));

  it('does NOT fire early at 60K on a 131K window (no output reservation subtracted)', () =>
    // Under the retired #5957 reservation, 64K was subtracted from the
    // window and 60K would have triggered (auto ≈ 47K). With full-window
    // gating, auto ≈ 98K and 60K stays NOOP.
    // 日本語
    // 廃止された #5957 の予約方式では、ウィンドウから 64K を差し引いていたので 60K で発火していた（auto ≈ 47K）。
    // ウィンドウ全体で判定すると auto ≈ 98K なので、60K は NOOP のまま。
    expectGate(false, 131_072, 60_000));

  it('200K window NOOPs at 160K (auto = min(0.85 × 200K, ew − 13K) = 167K)', () =>
    expectGate(false, 200_000, 160_000));

  it('triggers above the full-window threshold (120K on a 131K window)', () =>
    // auto = min(0.85 × 131072 ≈ 111.4K, 131072 − 33K ≈ 98K) = 98K;
    // 120K crosses it.
    // 日本語
    // auto = min(0.85 × 131072 ≈ 111.4K, 131072 − 33K ≈ 98K) = 98K。120K はこれを超える。
    expectGate(true, 131_072, 120_000, { summary: SNAPSHOT_SUMMARY }));
});

// 【補足】「1 つのユーザー依頼から多数のツール呼び出し（スクリーンショット撮影）が続く」長いタスクでの回帰テスト。
// 圧縮後に直近のスクリーンショットを画像として再添付（restoration）する処理と、そのトークン計上、
// 413 起因の圧縮では再添付を抑止すること、を検証する。
describe('ChatCompressionService.compress — single-turn Node REPL image regression', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Real shape: the screenshot is nested inside functionResponse.parts,
  // exactly as coreToolScheduler.convertToFunctionResponse emits it — NOT
  // a top-level sibling. (The earlier sibling shape masked the bug where
  // extractRecentImages restored zero screenshots.)
  // 日本語
  // 実際の形: スクリーンショットは functionResponse.parts の中に入れ子で入る。coreToolScheduler.convertToFunctionResponse が
  // 出力するのとまったく同じ形で、トップレベルの兄弟要素では「ない」。（以前の兄弟要素の形では、
  // extractRecentImages がスクリーンショットを 1 枚も復元しないバグが隠れていた。）
  const screenshot = (data: string): Content =>
    content('user', {
      functionResponse: {
        name: 'mcp__node-repl__node_repl',
        response: { output: 'ok' },
        parts: [{ inlineData: { mimeType: 'image/png', data } }],
      } as unknown as NonNullable<Content['parts']>[number]['functionResponse'],
    });
  /** The user prompt, then one Safari screenshot call/result pair per image. （ユーザーのプロンプトの後に、画像 1 枚ごとに Safari のスクリーンショット呼び出し/結果のペアを並べた履歴） */
  const screenshotSession = (prompt: string, images: string[]): Content[] => [
    ...turns(prompt),
    ...images.flatMap((data) => [
      content('model', fnCall('mcp__node-repl__node_repl', { app: 'Safari' })),
      screenshot(data),
    ]),
  ];

  // 【補足】復元した画像のトークン（1 枚 ≈ 1600 と仮定）を一度だけ数え、usage も正になることを確認する。
  // pendingCall=true（末尾に結果待ちの呼び出しがある）では保持される末尾が変わるので、復元枚数と履歴長も変わる。
  it.each([false, true])(
    'counts restored images once with positive usage (pending call: %s)',
    async (pendingCall) => {
      const history = screenshotSession('Analyze screenshots.', [
        's1',
        's2',
        's3',
      ]);
      if (pendingCall) {
        history.push(content('model', fnCall('read_file', {}, 'pending')));
      }
      spySideQuery('S'.repeat(2000), usage(170_000, 500));
      const result = await compressWith(fakeChat(history), fakeConfig(), {
        trigger: 'auto',
      });
      expectCompressed(result);
      // A preserved image is already in the original count; only restored
      // images from the summarized prefix add new cost.
      // 日本語
      // 保持された（要約されずに残る）画像は元のトークン数に既に含まれている。新たなコストになるのは、
      // 要約されたプレフィックス部分から復元した画像だけ。
      expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
        11_500 + (pendingCall ? 3 : 2) * 1600,
      );
      expect(result.info.newTokenCount).toBeLessThan(16_600);
      expect(result.newHistory).toHaveLength(pendingCall ? 4 : 5);
    },
  );

  // 【補足】圧縮後に最近読んだファイルの内容を再添付するが、そのファイルが（読んだ後に）大きくなっていて
  // 圧縮後の方が元より大きくなるなら、膨張として失敗扱いにすることを確認する。実ファイルを一時ディレクトリに作って検証する。
  it('rejects inflation when a restored file grows beyond the original context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-restore-cost-'));
    const file = join(dir, 'context.txt');
    writeFileSync(file, 'x'.repeat(17_600));
    try {
      const history = [
        userText('Read the file.'),
        content('model', fnCall('read_file', { file_path: file }, 'read')),
        content(
          'user',
          fnResponse('read_file', { output: 'Earlier content.' }, 'read'),
        ),
        modelText('Done.'),
      ];
      spySideQuery('Summary.', usage(3000, 100));
      const result = await compressWith(
        fakeChat(history),
        fakeConfig({ extra: { getTargetDir: () => dir } }),
        { originalTokenCount: 2000 },
      );
      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      );
      expect(result.info.newTokenCount).toBeGreaterThan(4400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the user prompt verbatim in summary and restores 3 most recent screenshots', async () => {
    // Reproduces the "single-turn long task" scenario the rewrite targets:
    // ONE user message kicks off many tool calls. OLD behavior with the
    // split-point model: 0 entries preserved verbatim when compression
    // fires after a tool result (the common case). NEW behavior: summary
    // contains the user prompt verbatim (via 9-section prompt template's
    // "All user messages" section) + 3 most recent screenshots attached
    // as the image restoration block.
    // 日本語
    // 書き直し（rewrite）が対象とした「1 ターンの長いタスク」シナリオを再現する: 1 つのユーザーメッセージが多数の
    // ツール呼び出しを始める。分割点モデルによる旧挙動では、ツール結果の後に圧縮が発火すると（よくあるケース）、
    // そのまま保持されるエントリは 0 件だった。新挙動では、要約がユーザーのプロンプトを原文のまま含み
    // （9 セクションのプロンプトテンプレートの "All user messages" セクション経由）、直近 3 枚のスクリーンショットが
    // 画像復元ブロックとして添付される。
    const history = screenshotSession(
      'open Safari and read the first headline',
      ['s1', 's2', 's3', 's4', 's5'],
    );
    spySideQuery(
      'SUMMARY containing "open Safari and read the first headline" verbatim',
      usage(170_000, 500),
    );

    const result = await compressWith(fakeChat(history), fakeConfig(), {
      trigger: 'manual',
    });

    expect(result.newHistory).not.toBeNull();
    const flat = result.newHistory!;
    const flatText = flat
      .flatMap((c) => c.parts ?? [])
      .map((p) => (p as { text?: string }).text ?? '')
      .join('\n');

    // Assertion 1: summary text (mocked) carries the user prompt verbatim.
    // アサーション 1: （モックの）要約テキストがユーザーのプロンプトを原文のまま含む。
    expect(flatText).toContain('open Safari and read the first headline');

    // Assertion 2: restore s3/s4; s5 is retained verbatim in its tool result.
    // アサーション 2: s3/s4 を復元する。s5 はツール結果の中にそのまま保持される。
    const inlineDataParts = flat.flatMap((c) =>
      (c.parts ?? []).filter((p) =>
        (
          p as { inlineData?: { mimeType?: string } }
        ).inlineData?.mimeType?.startsWith('image/'),
      ),
    );
    expect(
      inlineDataParts.map(
        (p) => (p as { inlineData: { data: string } }).inlineData.data,
      ),
    ).toEqual(['s3', 's4']);
    // The newest screenshot remains inside its original tool response.
    // 最新のスクリーンショットは元のツールレスポンスの中に残っている。
    expect(flat.at(-1)).toEqual(history.at(-1));
    expect(JSON.stringify(flat.at(-1))).toContain('s5');

    // Assertion 3: Image metadata header mentions the source tool and args.
    // アサーション 3: 画像のメタデータ見出しに、取得元のツール名と引数が書かれている。
    expect(flatText).toContain('mcp__node-repl__node_repl');
    expect(flatText).toContain('"app":"Safari"');
  });

  it('suppresses restoration attachments when compaction is payload-overflow driven (#10380)', async () => {
    // The 413 recovery exists because the serialized request exceeded the
    // gateway BYTE limit. Restoration re-embeds full-size image payloads the
    // slimmed side-query never carried, which would re-inflate the rebuilt
    // retry request straight back over the same limit and 413 it again.
    // 日本語
    // 413 からの回復が必要になったのは、シリアライズしたリクエストがゲートウェイの「バイト数」上限を超えたから。
    // 復元処理は、軽量化したサイドクエリが運ばなかったフルサイズの画像を再び埋め込むので、組み直した再試行リクエストが
    // また同じ上限を超えて 413 になってしまう。
    const bigImage = 'B'.repeat(60_000);
    const history = screenshotSession('open Safari', [
      bigImage,
      bigImage,
      bigImage,
    ]);
    spySideQuery('SUMMARY of the screenshot session', usage(170_000, 500));

    const result = await compressWith(fakeChat(history), fakeConfig(), {
      trigger: 'auto',
      requestPayloadTooLarge: true,
    });

    expect(result.newHistory).not.toBeNull();
    // The rebuilt retry request must be dominated by the summary that just
    // fit: no restored inlineData image payloads, no file-restoration blocks.
    // 日本語
    // 組み直した再試行リクエストは、収まったばかりの要約が大半を占めるべき: 復元した inlineData 画像も、ファイル復元ブロックもない。
    const serialized = JSON.stringify(result.newHistory);
    expect(serialized).not.toContain('inlineData');
    expect(serialized).not.toContain(bigImage);
    expect(serialized).toContain('SUMMARY of the screenshot session');
  });

  it('suppresses file-restoration blocks too when compaction is payload-overflow driven (#10380)', async () => {
    // The suppression has two halves; the test above pins maxImages: 0 via
    // screenshots only. Large sessions are dominated by read_file blocks
    // (~20KB each) — re-embedding them through the maxFiles half would
    // re-inflate the rebuilt retry request past the same gateway byte
    // limit. Goes red if maxFiles reverts to tuning.maxRecentFiles.
    // 日本語
    // 抑止には 2 つの側面があり、上のテストはスクリーンショットだけで maxImages: 0 を固定している。大きなセッションでは
    // read_file のブロック（1 つ ~20KB）が大半を占めるので、maxFiles 側でそれらを再埋め込みすると、組み直した再試行リクエストが
    // 同じゲートウェイのバイト上限を超えてしまう。maxFiles が tuning.maxRecentFiles に戻ると失敗する。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-10408-restore-'));
    const filePath = join(dir, 'notes.md');
    const fileBody = 'W3_FILE_RESTORATION_MARKER ' + 'x'.repeat(2_000);
    writeFileSync(filePath, fileBody, 'utf8');
    try {
      const history: Content[] = [
        userText('inspect the notes file'),
        content('model', fnCall('read_file', { file_path: filePath })),
        content('user', {
          functionResponse: {
            name: 'read_file',
            response: { output: 'file content read ok' },
          } as unknown as NonNullable<
            Content['parts']
          >[number]['functionResponse'],
        }),
        modelText('I read the notes.'),
        ...turns('final fresh user message', 'final model reply'),
      ];
      spySideQuery('SUMMARY of the file-reading session', usage(170_000, 500));
      // Restoration skips file paths outside the workspace root (Finding 4
      // guard), so point the fake workspace at the temp dir holding the file.
      // 日本語
      // 復元処理はワークスペースのルート外のファイルパスをスキップする（Finding 4 のガード）ので、
      // フェイクのワークスペースをファイルのある一時ディレクトリに向ける。
      const config = fakeConfig({ extra: { getTargetDir: () => dir } });

      // Control: on the token-driven path the recent read_file result IS
      // re-embedded (the fixture is alive).
      // 日本語
      // 対照実験: トークン起因の経路では、最近の read_file 結果が再埋め込みされる（フィクスチャが機能している証明）。
      const restored = await compressWith(fakeChat(history), config, {
        trigger: 'auto',
      });
      expect(JSON.stringify(restored.newHistory)).toContain(
        'W3_FILE_RESTORATION_MARKER',
      );

      // Payload-overflow path: file restoration suppressed (maxFiles: 0).
      // ペイロード超過の経路: ファイル復元は抑止される（maxFiles: 0）。
      const suppressed = await compressWith(fakeChat(history), config, {
        trigger: 'auto',
        requestPayloadTooLarge: true,
      });
      expect(suppressed.newHistory).not.toBeNull();
      const serializedSuppressed = JSON.stringify(suppressed.newHistory);
      expect(serializedSuppressed).not.toContain('W3_FILE_RESTORATION_MARKER');
      expect(serializedSuppressed).not.toContain('Recently accessed file');
      expect(serializedSuppressed).toContain(
        'SUMMARY of the file-reading session',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 【補足】要約への追加指示の受け渡しを検証するスイート。追加指示の出どころは 2 つ:
// (1) ユーザーが `/compress <指示>` で渡す customInstructions、(2) PreCompact フックが返す additionalContext。
// どちらも要約サイドクエリの systemInstruction 末尾に "Additional Instructions:" ブロックとして付く。
describe('ChatCompressionService.compress — customInstructions plumbing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const hookSystemWith = (firePreCompactEvent: unknown) => ({
    firePreCompactEvent,
    firePostCompactEvent: resolvedFn(),
  });
  // The HookSystem wrapper returns DefaultHookOutput | undefined to consumers
  // (see hookSystem.ts:274-287). Source code calls `result?.getAdditionalContext()`,
  // so mocks must expose that method — not the raw AggregatedHookResult shape
  // that hookEventHandler returns.
  // 日本語
  // HookSystem のラッパーは利用側に DefaultHookOutput | undefined を返す（hookSystem.ts:274-287 参照）。
  // ソースコードは `result?.getAdditionalContext()` を呼ぶので、モックはそのメソッドを公開しなければならない。
  // hookEventHandler が返す生の AggregatedHookResult の形ではない。
  const hookContext = (additionalContext: string) =>
    hookSystemWith(
      vi.fn().mockResolvedValue({
        isBlockingDecision: () => false,
        getAdditionalContext: () => additionalContext,
      }),
    );

  /**
   * Force-compress a 4-message history (passes the curatedHistory.length >= 2
   * guard) under `hookSystem`; returns the side-query systemInstruction.
   *
   * 日本語
   * 4 メッセージの履歴（curatedHistory.length >= 2 のガードを通る）を `hookSystem` のもとで強制圧縮し、
   * サイドクエリに渡された systemInstruction を返す。
   */
  async function systemInstruction(
    hookSystem?: unknown,
    o: Partial<CompressOptions> = {},
  ) {
    const spy = spySideQuery(
      '<state_snapshot>s</state_snapshot>',
      usage(1000, 500),
    );
    await compressWith(
      fakeChat(turns('u1', 'm1', 'u2', 'm2')),
      fakeConfig({ hookSystem }),
      o,
    );
    return (spy.mock.calls[0]![1] as { systemInstruction: string })
      .systemInstruction;
  }

  it('appends customInstructions to the side-query systemInstruction', async () => {
    const passed = await systemInstruction(undefined, {
      customInstructions: 'focus on the auth bug',
    });
    expect(passed).toContain('Additional Instructions:');
    expect(passed).toContain('focus on the auth bug');
  });

  it('does NOT fire PreCompact hook when curatedHistory.length < 2 (NOOP path)', async () => {
    // Contract: hooks with side effects (transcript dumps, external
    // notifications) should only fire when there is actually something to
    // compress. A history of [user-only] or [model-only] short-circuits to
    // NOOP — the hook must not be triggered for those.
    // 日本語
    // 契約（contract）: 副作用を持つフック（トランスクリプトの書き出し、外部通知など）は、実際に圧縮するものがあるときだけ
    // 発火するべき。[user のみ] や [model のみ] の履歴は NOOP に短絡するので、その場合フックを呼んではならない。
    const firePreCompactEvent = resolvedFn();
    const firePostCompactEvent = resolvedFn();

    const result = await compressWith(
      fakeChat(turns('just one')),
      fakeConfig({ hookSystem: { firePreCompactEvent, firePostCompactEvent } }),
      {
        originalTokenCount: 1_000,
        customInstructions: 'should not reach the hook',
      },
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(firePreCompactEvent).not.toHaveBeenCalled();
    expect(firePostCompactEvent).not.toHaveBeenCalled();
  });

  it('forwards customInstructions verbatim to firePreCompactEvent', async () => {
    const firePreCompactEvent = resolvedFn();
    await systemInstruction(hookSystemWith(firePreCompactEvent), {
      customInstructions: 'focus auth',
    });
    expect(firePreCompactEvent).toHaveBeenCalledWith(
      PreCompactTrigger.Manual,
      'focus auth',
      undefined,
    );
  });

  it('appends PreCompact hook additionalContext when no user instructions', async () => {
    const passed = await systemInstruction(
      hookContext('prefer Chinese summaries'),
    );
    expect(passed).toContain('Additional Instructions:');
    expect(passed).toContain('prefer Chinese summaries');
  });

  // 【補足】ユーザーの明示的な指示を優先させるため、フックの追加文脈より前に置く。
  it('orders user instructions before hook additionalContext', async () => {
    const passed = await systemInstruction(hookContext('HOOK_TEXT'), {
      customInstructions: 'USER_TEXT',
    });
    const userIdx = passed.indexOf('USER_TEXT');
    const hookIdx = passed.indexOf('HOOK_TEXT');
    expect(userIdx).toBeGreaterThan(-1);
    expect(hookIdx).toBeGreaterThan(-1);
    expect(userIdx).toBeLessThan(hookIdx);
  });

  it('omits the Additional Instructions block when neither source supplies any', async () => {
    expect(await systemInstruction()).not.toContain('Additional Instructions:');
  });

  it('caps hook additionalContext at MAX_HOOK_INSTRUCTIONS_CHARS', async () => {
    // A pathological hook returns far more context than the cap. It must be
    // clipped before entering the side-query prompt, mirroring the user-text
    // cap — otherwise an unbounded payload could trigger an unrecoverable PTL.
    // 日本語
    // 異常なフックが上限をはるかに超える文脈を返すケース。ユーザー指示の上限と同様に、サイドクエリのプロンプトに入れる前に
    // 切り詰めなければならない。そうしないと無制限のペイロードが回復不能な PTL（prompt too long: プロンプト長超過）を起こし得る。
    const longCtx = 'H'.repeat(MAX_HOOK_INSTRUCTIONS_CHARS + 1500);
    const passed = await systemInstruction(hookContext(longCtx));
    const hCount = (passed.match(/H/g) ?? []).length;
    expect(hCount).toBe(MAX_HOOK_INSTRUCTIONS_CHARS);
    expect(hCount).toBeLessThan(longCtx.length);
  });
});

// 【補足】圧縮後履歴に付ける「状態リマインダー」の配線を検証するスイート。
// - プランモード（ApprovalMode.PLAN）中なら <plan-mode-active> を付けて、圧縮後もプランモードの制約を忘れさせない。
// - バックグラウンドで動作中のサブエージェント一覧（<background-tasks>）を付けて、圧縮後も send_message で連絡できるようにする。
// composePostCompactHistory への引数（planModeActive / runningSubagents）と、その失敗時のフォールバックを確認する。
describe('ChatCompressionService.compress — plan-mode + subagent attachment wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type BackgroundTask = {
    id: string;
    kind: string;
    description: string;
    status: string;
    startTime: number;
    isBackgrounded?: boolean;
  };
  // 【補足】バックグラウンドタスク（レジストリの 1 行）を作るヘルパー。既定はバックグラウンド実行中の agent 種別。
  const task = (
    id: string,
    status: string,
    startTime: number,
    isBackgrounded = true,
    kind = 'agent',
  ): BackgroundTask => ({
    id,
    kind,
    description: 'd',
    status,
    startTime,
    isBackgrounded,
  });

  function appStateConfig(
    // Typed as ApprovalMode (not string) so a future enum rename / value
    // change breaks the test at compile time instead of silently passing
    // because the literal happens to match the old value.
    // 日本語
    // 型を string ではなく ApprovalMode にしている。将来 enum の名前や値が変わったとき、リテラルがたまたま古い値と
    // 一致して黙って通ってしまうのではなく、コンパイル時にテストが壊れるようにするため。
    approvalMode?: ApprovalMode,
    backgroundTasks: BackgroundTask[] = [],
  ) {
    return fakeConfig({
      approvalMode,
      extra: {
        getBackgroundTaskRegistry: () => ({ getAll: () => backgroundTasks }),
      },
    });
  }

  /** Force-compress with a stubbed composer; returns its spy and options. （composer をスタブして強制圧縮し、そのスパイと渡されたオプションを返す） */
  async function composeCall(
    config: Config,
    history = turns('u1', 'm1', 'u2', 'm2'),
  ) {
    spySideQuery('<state_snapshot>s</state_snapshot>', usage(1000, 500));
    const composeSpy = vi
      .spyOn(postCompactModule, 'composePostCompactHistory')
      .mockResolvedValue(turns('s', 'ack'));
    await compressWith(fakeChat(history), config);
    const opts = composeSpy.mock.calls[0]![2] as {
      planModeActive?: boolean;
      runningSubagents?: Array<{ id: string; status: string }>;
    };
    return { composeSpy, opts };
  }

  it('passes planModeActive=true when getApprovalMode() returns PLAN', async () => {
    const { composeSpy, opts } = await composeCall(
      appStateConfig(ApprovalMode.PLAN),
    );
    expect(composeSpy).toHaveBeenCalledOnce();
    expect(opts.planModeActive).toBe(true);
  });

  it('passes planModeActive=false for non-plan approval modes', async () => {
    const { opts } = await composeCall(appStateConfig(ApprovalMode.AUTO_EDIT));
    expect(opts.planModeActive).toBe(false);
  });

  it('filters background tasks to backgrounded running/paused agent tasks only', async () => {
    const { opts } = await composeCall(
      appStateConfig(undefined, [
        task('r', 'running', 1),
        task('p', 'paused', 2),
        // Foreground agent (isBackgrounded: false): the parent is
        // synchronously awaiting it, so it does NOT belong in a
        // <background-tasks> roster even though it is running.
        // 日本語
        // フォアグラウンドのエージェント（isBackgrounded: false）: 親が同期的に完了を待っているので、
        // 実行中であっても <background-tasks> の一覧には含めない。
        task('fg', 'running', 3, false),
        task('c', 'completed', 4),
        task('f', 'failed', 5),
        task('x', 'cancelled', 6),
        // Non-agent kinds (shell, monitor) must also be excluded — they
        // do not have a "task" the post-compact agent should send_message
        // to, only the agent kind is interactive.
        // 日本語
        // agent 以外の種別（shell, monitor）も除外する。圧縮後のエージェントが send_message を送る相手となる
        // 「タスク」を持たず、対話可能なのは agent 種別だけだから。
        task('s1', 'running', 7, true, 'shell'),
      ]),
    );
    // 'fg' is excluded by the isBackgrounded gate; c/f/x by status; s1 by kind.
    // 'fg' は isBackgrounded の判定で、c/f/x は状態で、s1 は種別で除外される。
    expect(opts.runningSubagents?.map((t) => t.id)).toEqual(['r', 'p']);
  });

  it('passes an empty runningSubagents array when the registry is missing', async () => {
    // getBackgroundTaskRegistry intentionally omitted to simulate older
    // SDK consumers / test harnesses that haven't wired it.
    // 日本語
    // getBackgroundTaskRegistry を意図的に省略し、まだこれを配線していない古い SDK 利用者やテストハーネスを模す。
    const { opts } = await composeCall(fakeConfig(), turns('u1', 'm1'));
    expect(opts.runningSubagents).toEqual([]);
  });

  it('fallback path still injects plan-mode reminder + subagent snapshot when composePostCompactHistory throws', async () => {
    // Regression guard: the catch-fallback used to rebuild extraHistory by
    // hand with only summary+ack, silently dropping plan-mode enforcement and
    // the subagent roster. Both reminder builders are pure (no I/O), so the
    // failure that took out composePostCompactHistory must not take them out.
    // Use a large input / small output so the token-math lands COMPRESSED
    // (newToken = original - (input-1000) + output) rather than tripping the
    // inflation guard — we want to assert the fallback's *content*, not status.
    // 日本語
    // 回帰ガード: 以前の catch フォールバックは extraHistory を要約+ack だけで手作りし直していたため、
    // プランモードの強制とサブエージェント一覧が黙って失われていた。リマインダーを作る 2 つの関数はどちらも純粋（I/O なし）なので、
    // composePostCompactHistory を失敗させた原因でそれらまで失われてはならない。
    // 入力を大きく出力を小さくして、トークン計算（newToken = original - (input-1000) + output）が膨張ガードに
    // かからず COMPRESSED になるようにする。ここで検証したいのはステータスではなくフォールバックの「内容」。
    spySideQuery('<state_snapshot>s</state_snapshot>', usage(49_000, 1_500));
    vi.spyOn(postCompactModule, 'composePostCompactHistory').mockRejectedValue(
      new Error('EACCES: simulated restoration failure'),
    );
    const config = appStateConfig(ApprovalMode.PLAN, [
      {
        id: 'agent-bg',
        kind: 'agent',
        description: 'long-running background task',
        status: 'running',
        startTime: 1,
        isBackgrounded: true,
      },
    ]);

    const result = await compressWith(
      fakeChat(turns('u1', 'm1', 'u2', 'm2')),
      config,
      { originalTokenCount: 100_000 },
    );

    // Degraded success — not a failure (summary still reduces context).
    // 縮退した成功 — 失敗ではない（要約によってコンテキストは減っている）。
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    const flat = (result.newHistory ?? [])
      .flatMap((c) => c.parts ?? [])
      .map((p) => (p as { text?: string }).text ?? '')
      .join('\n');
    expect(flat).toContain('<plan-mode-active>');
    expect(flat).toContain('<background-tasks>');
    expect(flat).toContain('agent-bg');
  });
});

// Regression tests for https://github.com/QwenLM/qwen-code/issues/7960
// The compression side-query used to always request a fixed
// maxOutputTokens=COMPACT_MAX_OUTPUT_TOKENS (20K). On a small-window
// deployment (e.g. vLLM --max-model-len 65536) whose prompt is already near
// the window, prompt + 20K exceeded the context window and the backend
// rejected the request with a 400 before the model generated anything. The
// side-query budget is now clamped to the window's remaining room.
// 日本語
// https://github.com/QwenLM/qwen-code/issues/7960 の回帰テスト。
// 以前の圧縮サイドクエリは常に固定の maxOutputTokens=COMPACT_MAX_OUTPUT_TOKENS（20K）を要求していた。
// 小さいウィンドウの環境（例: vLLM --max-model-len 65536）で prompt が既にウィンドウ近くまであると、
// prompt + 20K がコンテキストウィンドウを超え、モデルが何も生成しないうちにバックエンドが 400 でリクエストを拒否した。
// 現在はサイドクエリの出力予算を、ウィンドウの残り容量にクランプしている。

// The issue's real deployment: vLLM with --max-model-len 65536.
// issue の実際の環境: vLLM を --max-model-len 65536 で起動。
const WINDOW = 65_536;

// 【補足】このスイート専用のチャット・Config を beforeEach で作り、mockVllmBackend() で
// 「prompt + max_tokens がウィンドウを超えたら 400 を返す」バックエンドを模して、出力予算のクランプを検証する。
// captured* 変数には、最後に送られた要約リクエストの内容・推定 prompt トークン数・maxOutputTokens・モデル名を記録する。
describe('issue #7960: compression side-query output budget vs small windows', () => {
  let service: ChatCompressionService;
  let mockChat: LlmChat;
  let mockConfig: Config;
  let capturedContents: Content[] | undefined;
  let capturedPromptTokens: number | undefined;
  let capturedMaxOutputTokens: number | undefined;
  let capturedModel: string | undefined;

  beforeEach(() => {
    capturedContents = undefined;
    capturedPromptTokens = undefined;
    capturedMaxOutputTokens = undefined;
    capturedModel = undefined;
    service = new ChatCompressionService();
    mockChat = {
      getHistory: vi.fn(),
      getHistoryShallow: vi.fn((curated?: boolean) =>
        mockChat.getHistory(curated),
      ),
    } as unknown as LlmChat;
    mockConfig = {
      getChatCompression: vi.fn(),
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn(),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'test-model',
        contextWindowSize: WINDOW,
      }),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getModel: () => 'test-model',
      getCompactionModel: vi.fn(),
      getFastModel: vi.fn(),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
      }),
      getTargetDir: () => '/tmp/test-workspace',
    } as unknown as Config;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Emulates the vLLM/OpenAI-compatible backend preflight check:
  // prompt_tokens + max_tokens must fit the model window or the request is
  // rejected with a 400 before generation starts. With hitCap the mock model
  // additionally stops exactly at the requested budget and returns an unclosed
  // <state_snapshot>, like a real model that runs out of output tokens.
  // omitUsage drops the usage block, like the OpenAI-compatible providers
  // documented in chatCompressionService.ts that omit it on streamed
  // side-queries. usage replaces the reported counts, given the prompt the
  // mock estimated.
  // 日本語
  // vLLM / OpenAI 互換バックエンドの事前チェック（preflight）を模す: prompt_tokens + max_tokens がモデルの
  // ウィンドウに収まらなければ、生成開始前に 400 で拒否される。hitCap を指定すると、モックのモデルはさらに
  // 要求された予算ちょうどで出力を止め、閉じていない <state_snapshot> を返す（出力トークンを使い切った実際のモデルと同じ）。
  // omitUsage は usage ブロックを省く。chatCompressionService.ts に記載のある、ストリーミングのサイドクエリで usage を
  // 省略する OpenAI 互換プロバイダーを模す。usage を渡すと、モックが推定した prompt トークン数をもとに報告値を差し替える。
  function mockVllmBackend(
    window: number = WINDOW,
    hitCap = false,
    mockOpts: {
      omitUsage?: boolean;
      text?: string;
      usage?: (promptTokens: number) => {
        promptTokenCount: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    } = {},
  ) {
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      const contents = opts.contents as Content[];
      capturedContents = contents;
      const systemText =
        typeof opts.systemInstruction === 'string'
          ? opts.systemInstruction
          : '';
      capturedModel = opts.model;
      capturedPromptTokens =
        estimateContentTokens(contents) + Math.ceil(systemText.length / 4);
      capturedMaxOutputTokens = (
        opts.config as { maxOutputTokens?: number } | undefined
      )?.maxOutputTokens;
      if (
        capturedMaxOutputTokens !== undefined &&
        capturedPromptTokens + capturedMaxOutputTokens > window
      ) {
        throw new Error(
          `400 BadRequestError: {"error":{"message":"This model's maximum ` +
            `context length is ${window} tokens. However, you requested ` +
            `${capturedMaxOutputTokens} output tokens and your prompt ` +
            `contains at least ${capturedPromptTokens} input tokens, for a ` +
            `total of at least ${capturedPromptTokens + capturedMaxOutputTokens} ` +
            `tokens."}}`,
        );
      }
      return {
        text:
          mockOpts.text ??
          (hitCap
            ? '<state_snapshot>truncated mid-content...'
            : '<state_snapshot>summary</state_snapshot>'),
        usage: mockOpts.omitUsage
          ? undefined
          : (mockOpts.usage?.(capturedPromptTokens) ?? {
              promptTokenCount: capturedPromptTokens,
              candidatesTokenCount: hitCap ? capturedMaxOutputTokens : 2_000,
            }),
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** Force-compress a `chars`-long user turn plus a short model reply. （`chars` 文字のユーザーターンと短いモデル応答からなる履歴を強制圧縮する） */
  function compressChars(chars: number, originalTokenCount: number) {
    vi.mocked(mockChat.getHistory).mockReturnValue(
      turns('x'.repeat(chars), 'ok'),
    );
    return service.compress(mockChat, {
      promptId: 'test-prompt-id',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount,
    });
  }

  it('clamps maxOutputTokens so the request fits a 65K window with a ~45.5K prompt (manual /compress)', async () => {
    mockVllmBackend();

    // ~45,500 estimated tokens of history (chars/4), matching the issue's
    // real failed session ("Estimated prompt Tokens: 45512"). Before the fix
    // the fixed 20K budget overflowed the window and the backend 400 escaped
    // compress(). Now the budget is clamped and compression succeeds.
    // 日本語
    // 履歴は推定 ~45,500 トークン（文字数/4）で、issue の実際に失敗したセッション（"Estimated prompt Tokens: 45512"）に合わせている。
    // 修正前は固定の 20K 予算がウィンドウを超え、バックエンドの 400 が compress() の外へ漏れていた。
    // 現在は予算がクランプされ、圧縮が成功する。
    const result = await compressChars(182_000, 45_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

    // The budget was actually clamped below the fixed ceiling...
    // 予算は実際に固定上限より下にクランプされている…
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    // ...to window - prompt - safety margin (with a 2-token tolerance for
    // per-part vs combined ceil rounding between the service's estimate and
    // this mock's)...
    // 日本語
    // …ウィンドウ − prompt − 安全マージンまで（サービスの推定とこのモックの推定では、パーツごとの切り上げと
    // まとめての切り上げで丸め誤差が出るので 2 トークンの許容幅を持たせる）…
    expect(capturedMaxOutputTokens).toBeLessThanOrEqual(
      WINDOW - capturedPromptTokens! - COMPACTION_BUDGET_SAFETY_MARGIN,
    );
    expect(capturedMaxOutputTokens).toBeGreaterThanOrEqual(
      WINDOW - capturedPromptTokens! - COMPACTION_BUDGET_SAFETY_MARGIN - 2,
    );
    // ...and the request now satisfies the backend invariant.
    // …そしてリクエストはバックエンドの不変条件（prompt + max_tokens ≤ window）を満たすようになった。
    expect(
      capturedPromptTokens! + capturedMaxOutputTokens!,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('still requests the full 20K budget on a large window', async () => {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'test-model',
      contextWindowSize: 128_000,
    });
    mockVllmBackend(128_000);

    const result = await compressChars(182_000, 45_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(capturedMaxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('drops a summary truncated at the clamped budget instead of persisting it', async () => {
    // The truncation guard must compare against the budget actually
    // requested, not the fixed 20K ceiling: output can never exceed what
    // was requested, so against the ceiling the guard could never fire on a
    // clamped request and a truncated summary would be persisted.
    // 日本語
    // 切り詰めガードは、固定の 20K 上限ではなく「実際に要求した予算」と比較しなければならない。出力は要求した量を
    // 超えることがないので、上限と比べていてはクランプしたリクエストでガードが一度も発火せず、切り詰められた要約が保存されてしまう。
    mockVllmBackend(WINDOW, true);

    const result = await compressChars(182_000, 45_000);
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('keys the budget to the compaction model window when a distinct compaction model is kept', async () => {
    // Main window 65K, compaction model window 200K, ~60K history: the
    // guard keeps the compaction model, and the budget must clamp against
    // the receiving model's 200K window — not the main window, which would
    // needlessly shrink the summary ceiling to ~3.6K.
    // 日本語
    // メインのウィンドウ 65K、圧縮用モデルのウィンドウ 200K、履歴 ~60K: ガードは圧縮用モデルを維持し、
    // 予算は受け取るモデルの 200K ウィンドウを基準にクランプしなければならない。メインのウィンドウを基準にすると、
    // 要約の上限が不必要に ~3.6K まで縮んでしまう。
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue('compact-model');
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      { id: 'compact-model', contextWindowSize: 200_000 },
    ] as never[]);
    mockVllmBackend(200_000);

    const result = await compressChars(240_000, 60_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(capturedModel).toBe('compact-model');
    expect(capturedMaxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('reduces a window-filling turn instead of sending a floored budget of 1 (#9455)', async () => {
    // 257,900 chars (~64.5K tokens) fills the window, which used to floor the
    // budget at 1 and send a request that could only return a fragment.
    // 日本語
    // 257,900 文字（~64.5K トークン）でウィンドウが埋まる。以前はこれで予算が 1 まで切り下げられ、
    // 断片しか返せないリクエストを送っていた。現在は入力を縮小（reduce）して最低予算 MIN_COMPACTION_OUTPUT_TOKENS を確保する。
    const generateText = mockVllmBackend();

    const result = await compressChars(257_900, 65_000);
    // One request: the captured values are the first send's, not a retry's
    // after an overflow.
    // 日本語
    // リクエストは 1 回だけ: 記録された値は、超過後の再試行ではなく最初の送信のもの。
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(capturedMaxOutputTokens).toBeGreaterThanOrEqual(
      MIN_COMPACTION_OUTPUT_TOKENS,
    );
    // The reduction cuts the message to the payload-overflow cap.
    // 縮小では、メッセージをペイロード超過時の上限（PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP）まで切り詰める。
    const longestText = Math.max(
      ...capturedContents!
        .flatMap((entry) => entry.parts ?? [])
        .map((part) => part.text?.length ?? 0),
    );
    expect(longestText).toBeLessThanOrEqual(
      PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP +
        slimmingModule.SLIM_TEXT_TRUNCATION_MARKER.length,
    );
    expect(
      capturedPromptTokens! + capturedMaxOutputTokens!,
    ).toBeLessThanOrEqual(WINDOW);
    expectCompressed(result);
  });

  it('accepts a complete summary whose local estimate exceeds a clamped budget when usage is missing', async () => {
    // The estimated branch of the truncation guard keeps the fixed 20K
    // ceiling precisely so estimator error on the usage-missing path cannot
    // drop complete summaries. ~50K history clamps the budget to ~13.5K;
    // a complete summary locally estimated at ~17K (between the clamped
    // budget and 20K) must still be persisted. Pins the provenance split:
    // comparing estimates against the clamped budget would drop it.
    // 日本語
    // 切り詰めガードの「推定値」側の分岐は、あえて固定の 20K 上限を使い続ける。usage がない経路で推定誤差により
    // 完全な要約を捨てないようにするため。~50K の履歴で予算は ~13.5K にクランプされるが、ローカル推定で ~17K
    // （クランプ後の予算と 20K の間）の完全な要約は保存されなければならない。これは「値の出どころ（報告値か推定値か）」による
    // 分岐を固定するテストで、推定値をクランプ後の予算と比較する実装だとこの要約が捨てられてしまう。
    mockVllmBackend(WINDOW, false, {
      omitUsage: true,
      text: '<state_snapshot>' + 'x'.repeat(68_000) + '</state_snapshot>',
    });

    const result = await compressChars(200_000, 50_000);
    // The budget was actually clamped below the ceiling...
    // 予算は実際に上限より下にクランプされた…
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    // ...yet the complete summary survives the guard.
    // …それでも完全な要約はガードを通過する。
    expectCompressed(result);
  });

  it('drops a clamped-cap fragment lacking a closed snapshot when usage is missing', async () => {
    // With a clamped budget and a local estimate the threshold comparison
    // cannot detect cap-hits: output never exceeds the requested budget and
    // the estimator tops out at ~1.5x actual tokens, so below ~2/3 of the
    // ceiling the estimate never reaches the fixed threshold. The
    // well-formedness gate must drop the unclosed fragment instead of
    // persisting it as COMPRESSED.
    // ~55K history clamps the budget to ~8.6K on the 65K window.
    // 日本語
    // クランプされた予算とローカル推定の組み合わせでは、しきい値比較で上限到達を検出できない。出力が要求予算を超えることは
    // なく、推定器は実トークンの最大 ~1.5 倍程度にしかならないので、上限の ~2/3 未満では推定値が固定しきい値に届かない。
    // そこで整形式ゲートが、閉じていない断片を COMPRESSED として保存せずに捨てなければならない。
    // ~55K の履歴で、65K ウィンドウでは予算が ~8.6K にクランプされる。
    mockVllmBackend(WINDOW, true, { omitUsage: true });

    const result = await compressChars(220_000, 55_000);
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  /**
   * Usage from a server that counts the prompt above the local estimate and
   * stops the output where its window ends instead of rejecting the request:
   * the output stays below the budget requested, and the prompt and output
   * fill the window. The tests below that use it let the snapshot check alone
   * decide.
   *
   * 日本語
   * リクエストを拒否する代わりに、ウィンドウの終端で出力を止めるサーバーの usage。prompt はローカル推定より多く数えられ（×1.2）、
   * 出力は要求した予算未満に留まり、prompt と出力でウィンドウがちょうど埋まる。これを使う以下のテストでは、
   * スナップショットの検査だけで判定が決まるようにしている。
   */
  const windowFillingUsage = (promptTokens: number) => {
    const counted = Math.ceil(promptTokens * 1.2);
    return {
      promptTokenCount: counted,
      candidatesTokenCount: WINDOW - counted,
    };
  };

  it('drops a summary cut off mid-snapshot by a server that stopped at the end of its window', async () => {
    // The reported output stays below the budget requested, so the threshold
    // guard cannot fire; the unclosed snapshot at the end of the window is
    // the sign of the cut.
    // 日本語
    // 報告された出力は要求予算未満なので、しきい値ガードは発火できない。ウィンドウ終端で閉じていないスナップショットが、
    // 途中で切れたことの証拠になる。
    mockVllmBackend(WINDOW, false, {
      text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expect(capturedMaxOutputTokens).toBeGreaterThan(
      windowFillingUsage(capturedPromptTokens!).candidatesTokenCount,
    );
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('keeps a 1,024-token margin below the window', () => {
    // The boundary rows below are written against the constant, so they
    // pin the comparison, not its size.
    // 日本語
    // 下の境界値の行は定数を使って書かれているので、固定しているのは比較の仕方であって定数の大きさではない。
    // そのため大きさ自体をここで固定する。
    expect(COMPACTION_BUDGET_SAFETY_MARGIN).toBe(1_024);
  });

  it.each([
    ['inside', COMPACTION_BUDGET_SAFETY_MARGIN - 1, 'dropped'],
    ['exactly', COMPACTION_BUDGET_SAFETY_MARGIN, 'dropped'],
    ['just outside', COMPACTION_BUDGET_SAFETY_MARGIN + 1, 'kept'],
  ])(
    'treats a server that stopped %s the margin short of its window as having filled it',
    async (_label, shortBy, outcome) => {
      // A server can stop its output a few hundred tokens short of the
      // window; within the margin, the unclosed snapshot is still a cut
      // (#15936 R3-5).
      // 日本語
      // サーバーはウィンドウの数百トークン手前で出力を止めることがある。マージン以内なら、閉じていないスナップショットは
      // やはり途中切れとみなす（#15936 R3-5）。
      mockVllmBackend(WINDOW, false, {
        text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
        usage: (promptTokens: number) => {
          const counted = Math.ceil(promptTokens * 1.2);
          return {
            promptTokenCount: counted,
            candidatesTokenCount: WINDOW - shortBy - counted,
          };
        },
      });

      const result = await compressChars(182_000, 45_000);

      if (outcome === 'dropped') {
        expectNoNewHistory(
          result,
          CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        );
      } else {
        expectCompressed(result);
      }
    },
  );

  it('keeps an unclosed snapshot when the reported usage leaves the window room', async () => {
    // A model can end without closing the tag. Nothing capped this one: its
    // output is far below the budget and the window was not filled, so
    // dropping it would only trip the failure breaker.
    // 日本語
    // モデルはタグを閉じずに終わることもある。この例は何にも制限されていない: 出力は予算よりはるかに少なく、
    // ウィンドウも埋まっていないので、捨てても失敗ブレーカーのカウントを進めるだけになる。
    mockVllmBackend(WINDOW, false, {
      text: '<state_snapshot><overall_goal>port the parser</overall_goal>',
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it.each([
    [
      'only the prompt count is reported',
      { usage: () => ({ promptTokenCount: WINDOW - 100 }) },
    ],
    ['the usage is missing', { omitUsage: true }],
    // The reported prompt leaves the window room, but the output count is a
    // local estimate, which cannot show the output stopped short of the
    // window (#15936 R5-8).
    // 日本語
    // 報告された prompt はウィンドウに余裕を残すが、出力数はローカル推定なので、出力がウィンドウの手前で
    // 止まったことを示せない（#15936 R5-8）。
    [
      'only a small prompt count is reported',
      { usage: () => ({ promptTokenCount: 10_000 }) },
    ],
  ])('drops an unclosed snapshot when %s', async (_label, usageOpts) => {
    // The output count is then a local estimate, so nothing shows the
    // window had room left; the summary is kept only on that proof. The
    // budget is the full ceiling, so the clamped-budget check cannot catch
    // it either (#15936 R4-8).
    // 日本語
    // この場合出力数はローカル推定になるので、ウィンドウに余裕があったことを示すものがない。要約はその証明がある場合にだけ残す。
    // 予算は上限いっぱいなので、クランプ予算によるチェックでも検出できない（#15936 R4-8）。
    mockVllmBackend(WINDOW, false, {
      text: '<state_snapshot><overall_goal>port the parser</overall_goal>',
      ...usageOpts,
    });

    const result = await compressChars(40_000, 12_000);

    expect(capturedMaxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】対照: タグが閉じていれば（完全な要約なので）usage が不完全でも受理する。
  it('keeps a closed snapshot when only the prompt count is reported', async () => {
    mockVllmBackend(WINDOW, false, {
      usage: () => ({ promptTokenCount: WINDOW - 100 }),
    });

    const result = await compressChars(40_000, 12_000);

    expectCompressed(result);
  });

  it.each(
    [
      '\n<state_snap',
      '<',
      'Summary: <state_snap',
      'Summary: <state_snapshot>',
      'Summary: <state_snapshot>\n',
    ].flatMap((text) => [
      [text, 'filled the window', windowFillingUsage],
      [text, 'left the window room', undefined],
    ]),
  )(
    'drops a summary cut at or inside the snapshot opening tag (%j) when the usage %s',
    async (text, _label, usage) => {
      // A model does not stop at `<state_snap`, or right after opening the
      // snapshot; only a cut leaves either, so the usage cannot vouch for it.
      // The tag can follow prose on its line (#15936 R5-9, round 6).
      // 日本語
      // モデルは `<state_snap` の途中や、スナップショットを開いた直後で止まったりしない。そうなるのは途中切れのときだけなので、
      // usage がそれを保証することはできない。タグは同じ行の文章の後に続くこともある（#15936 R5-9、第 6 ラウンド）。
      mockVllmBackend(WINDOW, false, { text, usage });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  it.each(
    [
      // After prose on its line, where the snapshot check does not look.
      // 同じ行の文章の後（スナップショット検査が見ない位置）にある場合。
      'Here is the snapshot: <state_snapshot><overall_goal>port the parser</overall_goal><cur',
      '<state_snapshot><overall_goal>port the parser</overall_goal><cur',
      '<state_snapshot><overall_goal>port the parser</overall_go',
      '<state_snapshot><overall_goal>port the parser</',
      'Goal: port the parser. Next: <next_st',
    ].flatMap((text) => [
      [text, 'filled the window', windowFillingUsage],
      [text, 'left the window room', undefined],
    ]),
  )(
    'drops a summary that ends inside a tag (%j) when the usage %s',
    async (text, _label, usage) => {
      // A model does not stop halfway through a tag's name, whichever tag it
      // is and wherever it sits; only a cut leaves one (#15936 R8-2).
      // 日本語
      // モデルは、どのタグであれ、どこにあれ、タグ名の途中で止まったりしない。そうなるのは途中切れのときだけ（#15936 R8-2）。
      mockVllmBackend(WINDOW, false, { text, usage });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  // 【補足】誤検出の防止: `<5ms`、`a < b`、`Promise<void>` のように、タグに見えるだけの普通の文末は途中切れとみなさない。
  it.each([
    'Goal: port the parser. Latency stayed <5ms',
    'Goal: port the parser. Keep a < b',
    'Goal: port the parser. It returns Promise<void>',
  ])(
    'keeps a complete summary whose last words only look like a tag (%j)',
    async (text) => {
      mockVllmBackend(WINDOW, false, { text, usage: windowFillingUsage });

      const result = await compressChars(182_000, 45_000);

      expectCompressed(result);
    },
  );

  // 【補足】「ウィンドウに余裕が残っていたか」の判定で、推論（reasoning / thinking）トークンをどう数えるかを検証する。
  // プロバイダーによって、思考トークンを出力数（candidatesTokenCount）に含めて報告するか、別枠（thoughtsTokenCount）で
  // 報告するかが異なるため、認証タイプ（authType）を切り替えて確認する。
  describe('reasoning tokens in the room check (#15936 R8-2)', () => {
    const UNCLOSED =
      '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the';
    const withAuthType = (authType: AuthType) =>
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        model: 'test-model',
        contextWindowSize: WINDOW,
        authType,
      });

    it('drops an unclosed snapshot when reasoning reported apart from the output filled the window', async () => {
      // Gemini reports thoughts outside candidatesTokenCount, and both are
      // spent from the same output budget.
      // 日本語
      // Gemini は思考（thoughts）を candidatesTokenCount とは別に報告し、どちらも同じ出力予算から消費される。
      // そのため両者の合計でウィンドウが埋まっていれば途中切れとみなす。
      withAuthType(AuthType.USE_GEMINI);
      mockVllmBackend(WINDOW, false, {
        text: UNCLOSED,
        usage: (promptTokens) => ({
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
          thoughtsTokenCount: WINDOW - promptTokens - 2_000,
        }),
      });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    });

    it('keeps an unclosed snapshot when the output count already holds the reasoning', async () => {
      // Chat completions report reasoning inside the output count. Adding it
      // again would fill the window on paper and drop this summary.
      // 日本語
      // Chat Completions 形式（OpenAI 互換）は推論トークンを出力数の中に含めて報告する。それをさらに足すと
      // 計算上ウィンドウが埋まったことになり、この要約を捨ててしまう。
      withAuthType(AuthType.USE_OPENAI);
      mockVllmBackend(WINDOW, false, {
        text: UNCLOSED,
        usage: (promptTokens) => {
          const output = Math.floor((WINDOW - promptTokens) * 0.6);
          return {
            promptTokenCount: promptTokens,
            candidatesTokenCount: output,
            thoughtsTokenCount: output - 500,
          };
        },
      });

      const result = await compressChars(182_000, 45_000);

      expectCompressed(result);
    });

    it('reads the usage by the provider the compaction model is sent on, not the main one', async () => {
      // The session runs on a provider whose output count holds the
      // reasoning; the summary comes from one that reports it apart, on a
      // window large enough that the compaction model is kept.
      // 日本語
      // セッションは出力数に推論を含めるプロバイダーで動いているが、要約は推論を別枠で報告するプロバイダーから返る。
      // ウィンドウは圧縮用モデルが維持される程度に大きい。usage の読み方は「圧縮用モデルを送った先」のプロバイダーで決める。
      const compactionWindow = 200_000;
      withAuthType(AuthType.USE_OPENAI);
      vi.mocked(mockConfig.getCompactionModel).mockReturnValue(
        `${AuthType.USE_GEMINI}:compact-model`,
      );
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
        { id: 'compact-model', contextWindowSize: compactionWindow },
      ] as never[]);
      mockVllmBackend(compactionWindow, false, {
        text: UNCLOSED,
        usage: (promptTokens) => ({
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
          thoughtsTokenCount: compactionWindow - promptTokens - 2_000,
        }),
      });

      const result = await compressChars(182_000, 45_000);

      expect(capturedModel).toBe(`${AuthType.USE_GEMINI}:compact-model`);
      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    });

    it('reads a reported total over the provider’s convention', async () => {
      // The total shows the reasoning was spent on top of the output, so it
      // counts even on a provider whose output count usually holds it.
      // 日本語
      // 合計値（totalTokenCount）が報告されていれば、推論が出力に上乗せで使われたことが分かるので、
      // 通常は出力数に推論を含めるプロバイダーであっても、推論を加算して判定する。
      withAuthType(AuthType.USE_OPENAI);
      mockVllmBackend(WINDOW, false, {
        text: UNCLOSED,
        usage: (promptTokens) => ({
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
          thoughtsTokenCount: WINDOW - promptTokens - 2_000,
          totalTokenCount: WINDOW,
        }),
      });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    });

    // 【補足】ウィンドウではなく「要求した出力予算」を使い切ったかの判定でも、別枠報告の推論トークンを加算することを確認する。
    describe('in the output-budget check (#15936 R11-2)', () => {
      const CLOSED =
        '<state_snapshot><overall_goal>port the parser</overall_goal></state_snapshot>';
      const REASONING = 5_000;

      it.each([
        ['an unclosed snapshot', UNCLOSED],
        ['a closed snapshot', CLOSED],
      ])(
        'drops %s when output and reasoning reported apart spend the budget',
        async (_label, text) => {
          // The server counts the prompt below the local estimate, so the
          // window shows room; only the budget shows the cut.
          // 日本語
          // サーバーは prompt をローカル推定より少なく数えるので、ウィンドウには余裕があるように見える。途中切れを示すのは予算だけ。
          withAuthType(AuthType.USE_GEMINI);
          mockVllmBackend(WINDOW, false, {
            text,
            usage: (promptTokens) => ({
              promptTokenCount: Math.floor(promptTokens * 0.9),
              candidatesTokenCount: capturedMaxOutputTokens! - REASONING,
              thoughtsTokenCount: REASONING,
            }),
          });

          const result = await compressChars(182_000, 45_000);

          expectNoNewHistory(
            result,
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
          );
        },
      );

      it('keeps a closed snapshot when output and reasoning stop one token short of the budget', async () => {
        withAuthType(AuthType.USE_GEMINI);
        mockVllmBackend(WINDOW, false, {
          text: CLOSED,
          usage: (promptTokens) => ({
            promptTokenCount: Math.floor(promptTokens * 0.9),
            candidatesTokenCount: capturedMaxOutputTokens! - REASONING - 1,
            thoughtsTokenCount: REASONING,
          }),
        });

        const result = await compressChars(182_000, 45_000);

        expectCompressed(result);
      });

      it('does not add reasoning the output count already holds', async () => {
        // Adding it again would put this output over the budget on paper.
        // 日本語
        // （出力数に推論を含める OpenAI 互換で）さらに足すと、計算上この出力が予算を超えてしまう。
        withAuthType(AuthType.USE_OPENAI);
        mockVllmBackend(WINDOW, false, {
          text: CLOSED,
          usage: (promptTokens) => ({
            promptTokenCount: Math.floor(promptTokens * 0.9),
            candidatesTokenCount: capturedMaxOutputTokens! - 1,
            thoughtsTokenCount: REASONING,
          }),
        });

        const result = await compressChars(182_000, 45_000);

        expectCompressed(result);
      });
    });
  });

  it('keeps a complete summary that quotes the compression directive', async () => {
    // Real models list the directive among the user's messages, <analysis>
    // tag included. An unclosed-block strip would cut the snapshot at that
    // quote and hide its closing tag.
    // 日本語
    // 実際のモデルは、ユーザーメッセージの一覧に圧縮指示（<analysis> タグを含む）をそのまま引用することがある。
    // 閉じていないブロックを除去する処理がその引用でスナップショットを切ってしまうと、閉じタグが見えなくなる。
    mockVllmBackend(WINDOW, false, {
      text:
        '<analysis>The user asked to port the parser.</analysis>\n' +
        '<state_snapshot>\n<all_user_messages>\n' +
        '"First, reason in your <analysis> block. Then, produce the ' +
        '<state_snapshot> XML."\n</all_user_messages>\n' +
        '<next_step>Finish the port.</next_step>\n</state_snapshot>',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('keeps a complete summary that mentions the snapshot tag after closing it', async () => {
    // A trailing sentence that names the tag is not an open snapshot: the
    // first one opened was closed.
    // 日本語
    // 閉じた後の文でタグ名に触れているだけなら、開いたままのスナップショットではない（最初に開いたものは閉じている）。
    mockVllmBackend(WINDOW, false, {
      text:
        '<state_snapshot><next_step>x</next_step></state_snapshot>\n' +
        'As instructed, I produced the <state_snapshot> XML.',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('drops a summary cut off mid-snapshot after an analysis followed by a whole example snapshot mid-line', async () => {
    // Setting the closed analysis aside leaves the sentence after it, and the
    // example in that sentence reaches the check. Its tag is mid-line, so it
    // opens nothing: the real snapshot's line-start tag is the one checked.
    // An example inside the closed analysis never reached the check at all
    // (#15936 R3-12).
    // 日本語
    // 閉じた analysis を除外すると、その後ろの文が残り、文中の例が検査に届く。例のタグは行の途中にあるので
    // 何も開いていない扱いで、検査対象は本物のスナップショットの行頭タグになる。
    // 閉じた analysis の内側にある例は、そもそも検査に届かない（#15936 R3-12）。
    mockVllmBackend(WINDOW, false, {
      text:
        '<analysis>The user asked to port the parser.</analysis> The format is <state_snapshot>...</state_snapshot>.\n' +
        '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('drops a summary cut off mid-snapshot after an analysis that quotes a whole example snapshot on its own line', async () => {
    // Without setting closed <analysis> blocks aside, the example's
    // line-start tag would be the one checked, and its closing tag would
    // stand in for the one the real snapshot never wrote.
    // 日本語
    // 閉じた <analysis> ブロックを除外しなければ、例の行頭タグが検査対象になり、その閉じタグが、
    // 本物のスナップショットが書かなかった閉じタグの代わりとして扱われてしまう。
    mockVllmBackend(WINDOW, false, {
      text:
        '<analysis>The format is:\n<state_snapshot>...</state_snapshot>\n</analysis>\n' +
        '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it.each([
    ['filled the window', windowFillingUsage],
    ['left the window room', undefined],
  ])(
    'drops a snapshot that follows an unclosed analysis when the usage %s',
    async (_label, usage) => {
      // The snapshot check sets only closed <analysis> blocks aside, while
      // the summary itself drops an unclosed one to the end, snapshot
      // included. That leaves nothing to keep, whatever the usage says.
      // 日本語
      // スナップショットの検査は「閉じた」<analysis> ブロックだけを除外するが、要約本体の処理は閉じていない <analysis> を
      // 末尾まで（スナップショットごと）捨てる。そのため usage が何を示そうと、残すものがない（EMPTY_SUMMARY になる）。
      mockVllmBackend(WINDOW, false, {
        text:
          '<analysis>The user asked to port the parser.\n' +
          '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
        usage,
      });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      );
    },
  );

  it('drops a mid-snapshot cut whose prose example closes before the real opening', async () => {
    // The example's closing tag must not stand in for the real snapshot's:
    // the search for one starts at the line-start opening.
    // 日本語
    // 例の閉じタグを本物のスナップショットの閉じタグとして扱ってはならない: 閉じタグの探索は行頭の開始タグから始める。
    mockVllmBackend(WINDOW, false, {
      text:
        'The format is <state_snapshot>x</state_snapshot>.\n' +
        '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】スナップショットタグを使わない要約は、タグの開閉で途中切れを判定できないので、ここでは受理される。
  it('keeps a complete summary that uses no snapshot tags', async () => {
    mockVllmBackend(WINDOW, false, {
      text: 'Goal: port the parser. Done.',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('keeps a complete summary whose prose only mentions the snapshot tag', async () => {
    // A tag named mid-sentence opens no block; only one that starts a line
    // does.
    // 日本語
    // 文の途中で名前を出しただけのタグはブロックを開かない。ブロックを開くのは行頭のタグだけ。
    mockVllmBackend(WINDOW, false, {
      text: 'Goal: port the parser. The previous attempt died mid-<state_snapshot>.',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('drops a clamped-cap summary with no snapshot when usage is missing', async () => {
    // No tag opens, so only the clamped-budget clause can drop this: the
    // estimate cannot tell a complete summary from one the cap cut short.
    // 日本語
    // タグが開いていないので、これを捨てられるのはクランプ予算の条件だけ: 推定値では、完全な要約と上限で切られた要約を区別できない。
    mockVllmBackend(WINDOW, false, {
      omitUsage: true,
      text: 'Goal: port the parser. Next: finish the',
    });

    const result = await compressChars(220_000, 55_000);

    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】computeCompactionOutputBudget(推定入力トークン, ウィンドウ) の単体テスト。
  // 戻り値 = min(COMPACT_MAX_OUTPUT_TOKENS, ウィンドウ − 入力 − 安全マージン)、ただし最低 1。
  describe('computeCompactionOutputBudget', () => {
    it('returns the fixed ceiling when the window has ample room', () => {
      expect(computeCompactionOutputBudget(10_000, 128_000)).toBe(
        COMPACT_MAX_OUTPUT_TOKENS,
      );
    });

    it('clamps to the remaining room on the issue scenario', () => {
      // The issue's real numbers: ~45,537 prompt tokens in a 65,536 window.
      // issue の実際の数値: 65,536 ウィンドウで prompt ~45,537 トークン。
      const budget = computeCompactionOutputBudget(45_537, 65_536);
      expect(budget).toBe(65_536 - 45_537 - COMPACTION_BUDGET_SAFETY_MARGIN);
      expect(45_537 + budget).toBeLessThan(65_536);
    });

    it('floors at 1 when the estimate already exceeds the window', () => {
      expect(computeCompactionOutputBudget(70_000, 65_536)).toBe(1);
    });
  });
});

// 【補足】issue #9455: 圧縮リクエスト自体が受け取り側モデルのウィンドウに収まることを保証するスイート。
// 要約対象の履歴が大きすぎるときは、(1) テキストの切り詰め → (2) 古い部分の削減、と段階的に縮小（reduction）し、
// それでも収まらなければ送信せずにローカルで INPUT_TOO_LARGE として失敗させる。また、サーバーがコンテキスト長超過で
// 拒否した場合は、エラーメッセージに書かれた上限やトークン数を読み取って縮小し直す（vLLM / OpenAI / SGLang などの文面）。
// sent 配列には、モックのバックエンドに送られたリクエスト（内容・課金 prompt トークン数・maxOutputTokens）が順に記録される。
describe('issue #9455: compression requests fit the receiving window', () => {
  interface SentRequest {
    contents: Content[];
    promptTokens: number;
    maxOutputTokens: number;
  }
  let mockConfig: Config;
  let sent: SentRequest[];

  beforeEach(() => {
    sent = [];
    mockConfig = fakeConfig({
      contextWindowSize: WINDOW,
      extra: { getCompactionModel: vi.fn(), getFastModel: vi.fn() },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Counts each request at `ratio` times the local char/4 estimate (a real
   * tokenizer bills dense CJK text well above it) and rejects
   * `prompt + max_tokens > window` with `rejection(prompt, max_tokens)`.
   * `userTextRatio`, when set, bills the text of user turns at its own rate,
   * as a tokenizer does for CJK prose next to ASCII tool output. `window` is
   * the server's real window, which a self-hosted deployment can set below
   * the configured one.
   *
   * 日本語
   * 各リクエストをローカルの「文字数/4」推定の `ratio` 倍として数え（実際のトークナイザーは密な CJK テキストを
   * それよりかなり多く数える）、`prompt + max_tokens > window` なら `rejection(prompt, max_tokens)` で拒否するモックのバックエンド。
   * `userTextRatio` を指定すると、ユーザーターンのテキストだけを別のレートで数える（ASCII のツール出力の隣にある
   * CJK の文章をトークナイザーが数えるのと同様）。`window` はサーバーの実際のウィンドウで、セルフホスト環境では
   * 設定値より小さく設定されていることがある。
   */
  function mockBackend(
    o: {
      ratio?: number;
      userTextRatio?: number;
      window?: number;
      outputTokens?: number;
      /** A model output cap the transport applies to `max_tokens`. （トランスポート層が `max_tokens` に適用するモデルの出力上限） */
      outputCap?: number;
      rejection?: (promptTokens: number, maxOutputTokens: number) => Error;
      alwaysReject?: boolean;
      /** A cap on the prompt alone, below the window. （prompt 単体に対する、ウィンドウより小さい上限） */
      inputLimit?: number;
      /**
       * Serve a prompt that fits but leaves its output too little room by
       * stopping the output at the window, mid-snapshot, instead of
       * rejecting the request.
       *
       * 日本語
       * prompt は収まるが出力の余地が足りないリクエストを、拒否する代わりにウィンドウ終端（スナップショットの途中）で
       * 出力を止めて応答する。
       */
      stopAtWindow?: boolean;
    } = {},
  ) {
    const window = o.window ?? WINDOW;
    const isUserText = (entry: Content, part: Part) =>
      entry.role === 'user' && typeof part.text === 'string';
    const split = (contents: Content[], userText: boolean) =>
      contents.map((entry) => ({
        ...entry,
        parts: (entry.parts ?? []).filter(
          (part) => isUserText(entry, part) === userText,
        ),
      }));
    // The provider bills a thought signature whether or not the local
    // estimate counts one, so the bill sets signatures aside from the
    // estimate and adds them back at char/4 (#15936 R5-1).
    // 日本語
    // プロバイダーは、ローカル推定が数えるかどうかに関係なく思考署名（thought signature）を課金するので、
    // 課金計算では署名を推定から除外し、文字数/4 で足し戻す（#15936 R5-1）。
    const billed = (contents: Content[]) => {
      let signatureChars = 0;
      const unsigned = contents.map((entry) => ({
        ...entry,
        parts: (entry.parts ?? []).map((part) => {
          if (typeof part.thoughtSignature !== 'string') return part;
          signatureChars += part.thoughtSignature.length;
          const { thoughtSignature: _signature, ...rest } = part;
          return rest;
        }),
      }));
      return estimateContentTokens(unsigned) + Math.ceil(signatureChars / 4);
    };
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      const contents = opts.contents as Content[];
      const systemText =
        typeof opts.systemInstruction === 'string'
          ? opts.systemInstruction
          : '';
      const ratio = o.ratio ?? 1;
      const promptTokens =
        o.userTextRatio === undefined
          ? Math.ceil(
              (billed(contents) + Math.ceil(systemText.length / 4)) * ratio,
            )
          : Math.ceil(
              (billed(split(contents, false)) +
                Math.ceil(systemText.length / 4)) *
                ratio +
                billed(split(contents, true)) * o.userTextRatio,
            );
      const maxOutputTokens = Math.min(
        (opts.config as { maxOutputTokens?: number } | undefined)
          ?.maxOutputTokens ?? 0,
        o.outputCap ?? Infinity,
      );
      // A copy, so a later write into the caller's parts cannot show up here.
      // 日本語
      // コピーを保存する。後で呼び出し側の parts に書き込みがあっても、ここに記録した内容に影響しないように。
      sent.push({
        contents: structuredClone(contents),
        promptTokens,
        maxOutputTokens,
      });
      if (
        o.stopAtWindow &&
        promptTokens <= window &&
        promptTokens + maxOutputTokens > window
      ) {
        return {
          text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
          usage: {
            promptTokenCount: promptTokens,
            candidatesTokenCount: window - promptTokens,
          },
        };
      }
      if (
        o.alwaysReject ||
        promptTokens + maxOutputTokens > window ||
        promptTokens > (o.inputLimit ?? Infinity)
      ) {
        throw (
          o.rejection?.(promptTokens, maxOutputTokens) ??
          new Error(
            `prompt is too long: ${promptTokens} tokens > ${window} maximum`,
          )
        );
      }
      return {
        text: '<state_snapshot>summary</state_snapshot>',
        usage: {
          promptTokenCount: promptTokens,
          candidatesTokenCount: o.outputTokens ?? 2_000,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** The user's request, then `rounds` read_file calls of `outputChars`. （ユーザーの依頼の後に、出力が `outputChars` 文字の read_file 呼び出しを `rounds` 回並べた履歴） */
  function toolSession(
    rounds: number,
    outputChars: number,
    extra: Content[] = [],
  ): Content[] {
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < rounds; i++) {
      history.push(content('model', fnCall('read_file', { i }, `c${i}`)));
      history.push(
        content(
          'user',
          fnResponse('read_file', { output: 'r'.repeat(outputChars) }, `c${i}`),
        ),
      );
      if (i === 0) history.push(...extra);
    }
    history.push(modelText('done'));
    return history;
  }

  function configureWindow(contextWindowSize: number) {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'test-model',
      contextWindowSize,
    });
  }

  /** vLLM's wording when the prompt alone exceeds its window. （prompt 単体で vLLM のウィンドウを超えたときのエラー文面） */
  const vllmRejection = (window: number) => (promptTokens: number) =>
    new Error(
      `This model's maximum context length is ${window} tokens. However, ` +
        `your prompt contains ${promptTokens} input tokens, which exceeds ` +
        `this limit even without any output tokens.`,
    );

  /** vLLM's wording when tokenization stopped early: its window, no count. （トークン化が途中で打ち切られたときの vLLM の文面: ウィンドウは書かれるが、正確なトークン数はない） */
  const vllmCutOffRejection = (window: number) => () =>
    new Error(
      `This model's maximum context length is ${window} tokens. However, ` +
        `your prompt contains at least ${window + 1} input tokens, which ` +
        `exceeds this limit even without any output tokens.`,
    );

  /**
   * OpenAI's wording, shared by DeepSeek and older vLLM: the total counts
   * the requested output budget, and the parenthesis breaks it out.
   *
   * 日本語
   * OpenAI の文面（DeepSeek や古い vLLM も同じ）: 合計には要求した出力予算が含まれ、括弧内で内訳が示される。
   */
  const openAiRejection =
    (window: number) => (promptTokens: number, maxOutputTokens: number) =>
      new Error(
        `This model's maximum context length is ${window} tokens. However, ` +
          `you requested ${promptTokens + maxOutputTokens} tokens ` +
          `(${promptTokens} in the messages, ${maxOutputTokens} in the ` +
          `completion). Please reduce the length of the messages or completion.`,
      );

  /** SGLang's wording: the prompt's size, beside a limit it states as "of N". （SGLang の文面: prompt のサイズと、"of N" の形で書かれた上限） */
  const sglangRejection =
    (window: number) => (promptTokens: number, maxOutputTokens: number) =>
      new Error(
        `Requested token count exceeds the model's maximum context length ` +
          `of ${window} tokens. You requested a total of ` +
          `${promptTokens + maxOutputTokens} tokens: ${promptTokens} tokens ` +
          `from the input messages and ${maxOutputTokens} tokens for the ` +
          `completion.`,
      );

  // 【補足】このスイートの Config で、指定履歴を強制圧縮するヘルパー。
  function compressHistory(
    history: Content[],
    originalTokenCount: number,
    extra: Partial<CompressOptions> = {},
  ) {
    return new ChatCompressionService().compress(fakeChat(history), {
      promptId: 'p',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount,
      ...extra,
    });
  }

  /** Every response follows its call, and roles alternate. （すべてのレスポンスが対応する呼び出しの後にあり、role が交互になっていることを検証する） */
  function expectWellFormed(contents: Content[]) {
    const calls = new Set<string>();
    contents.forEach((entry, index) => {
      if (index > 0) expect(entry.role).not.toBe(contents[index - 1]!.role);
      for (const part of entry.parts ?? []) {
        if (part.functionCall?.id) calls.add(part.functionCall.id);
        if (part.functionResponse?.id) {
          expect(calls.has(part.functionResponse.id)).toBe(true);
        }
      }
      // ...and every call is answered by the turn after it.
      // …そしてすべての呼び出しが、直後のターンで応答されていること。
      const answered = new Set(
        (contents[index + 1]?.parts ?? []).flatMap((part) =>
          part.functionResponse?.id ? [part.functionResponse.id] : [],
        ),
      );
      for (const part of entry.parts ?? []) {
        if (part.functionCall?.id) {
          expect(answered.has(part.functionCall.id)).toBe(true);
        }
      }
    });
  }

  const textOf = (contents: Content[]) =>
    contents
      .flatMap((entry) => entry.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');

  // 【補足】既に収まるリクエストは、縮小せずそのまま（出力予算も満額で）1 回だけ送る。
  it('sends a request that already fits unchanged', async () => {
    mockBackend();
    const history = toolSession(4, 2_000);

    const result = await compressHistory(history, 3_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.contents.slice(0, -1)).toEqual(history);
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  // 【補足】テキスト（ツール出力）の切り詰めだけで収まるなら、それ以上削らない。最初のユーザー依頼は原文のまま残す。
  it('truncates the text to fit when that is enough', async () => {
    mockBackend();
    const history = toolSession(30, 12_000);

    const result = await compressHistory(history, 95_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    const request = sent[0]!.contents;
    expect(request[0]).toEqual(history[0]);
    expect(JSON.stringify(request)).toContain(
      slimmingModule.SLIM_TEXT_TRUNCATION_MARKER.trim(),
    );
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(
      sent[0]!.promptTokens + sent[0]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  // 【補足】縮小したリクエストの usage は元の履歴の大きさを表さないので、圧縮後トークン数の計算には使わない（推定で求める）。
  it('does not derive the post-compression count from a reduced request', async () => {
    mockBackend();
    const history = toolSession(30, 12_000);
    const originalTokenCount = estimateContentTokens(history) + 1_000;

    const result = await compressHistory(history, originalTokenCount);

    expectCompressed(result);
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  it('names a reduced request as the reason it estimates the post-compression count', async () => {
    // The provider's usage describes the reduced request, not the history
    // it replaces, so it is set aside on purpose; the log says so instead of
    // reporting it missing.
    // 日本語
    // プロバイダーの usage は、置き換え対象の履歴ではなく縮小後のリクエストを表すので、意図的に使わない。
    // ログには「usage がない」ではなく、その理由（縮小したリクエストだから）を書く。
    const logger = { warn: vi.fn(), debug: vi.fn() };
    (
      mockConfig as unknown as { getDebugLogger: () => typeof logger }
    ).getDebugLogger = () => logger;
    mockBackend();
    const history = toolSession(30, 12_000);

    await compressHistory(history, estimateContentTokens(history) + 1_000);

    const lines = logger.debug.mock.calls.map((args) => String(args[0]));
    expect(lines.some((l) => l.includes('reduced compression request'))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('usage metadata missing'))).toBe(false);
  });

  // 【補足】どう縮小しても収まらない場合は、無駄な API 呼び出しをせずローカルで INPUT_TOO_LARGE として失敗する。
  it('fails locally with INPUT_TOO_LARGE when nothing fits the window', async () => {
    const generateText = mockBackend();
    configureWindow(2_048);

    const result = await compressHistory(toolSession(10, 12_000), 40_000);

    expect(generateText).not.toHaveBeenCalled();
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('fails locally with INPUT_TOO_LARGE on a payload-overflow compaction too', async () => {
    // That path cuts the text before sizing, so the reduction has nothing
    // left to cut; a request still too large is not sent with a budget
    // clamped below the minimum.
    // 日本語
    // この経路はサイズ計算の前にテキストを切り詰めるので、縮小処理にはもう削るものがない。それでも大きすぎるリクエストを、
    // 最低値未満にクランプした予算で送ることはしない。
    const generateText = mockBackend();
    configureWindow(2_048);

    const result = await compressHistory(toolSession(10, 12_000), 40_000, {
      requestPayloadTooLarge: true,
    });

    expect(generateText).not.toHaveBeenCalled();
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it.each([
    ['an 8K window', 8_000, 6, 3_400],
    ['a 32K window', 32_000, 26, 4_000],
  ])(
    'sends a request that fits %s below the minimum with the room it leaves',
    async (_label, window, count, chars) => {
      // No part is long enough for the reduction to cut, so the request
      // leaves its summary less than the minimum. It still fits, so it is
      // sent with that room, as before the minimum (#15936 R3-7).
      // 日本語
      // 縮小処理で削れるほど長いパーツがないので、リクエストは要約に最低値未満の余地しか残さない。それでも収まってはいるので、
      // 最低値を導入する前と同様、その余地のまま送る（#15936 R3-7）。
      mockBackend({ window, outputTokens: 500 });
      configureWindow(window);
      const history: Content[] = [];
      for (let i = 0; i < count; i++) {
        history.push(
          i % 2 === 0
            ? userText(`u${i} ` + 'a'.repeat(chars))
            : modelText(`m${i} ` + 'b'.repeat(chars)),
        );
      }

      const result = await compressHistory(history, window - 100);

      expectCompressed(result);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.maxOutputTokens).toBe(
        window - sent[0]!.promptTokens - COMPACTION_BUDGET_SAFETY_MARGIN,
      );
      expect(sent[0]!.maxOutputTokens).toBeLessThan(
        Math.min(MIN_COMPACTION_OUTPUT_TOKENS, window / 4),
      );
      // The reduction cut nothing, so the provider's usage still describes
      // the history it replaces and sizes the new count.
      // 日本語
      // 縮小処理は何も削っていないので、プロバイダーの usage は置き換え対象の履歴をそのまま表しており、新しいトークン数の算出に使える。
      expect(result.info.newTokenCount).toBe(
        window - 100 - (sent[0]!.promptTokens - 1_000) + 500,
      );
    },
  );

  it('drops a summary whose reported output reaches a budget below the minimum', async () => {
    // A request sent with less room than the minimum can be cut at that
    // budget. The server's own output count shows it: the summary is not
    // kept (#15936 R5-7).
    // 日本語
    // 最低値より少ない余地で送ったリクエストは、その予算で切られている可能性がある。サーバー自身の出力数がそれを示しているので、
    // 要約は保持しない（#15936 R5-7）。
    mockBackend({ window: 8_000, outputTokens: 2_000 });
    configureWindow(8_000);
    const history: Content[] = [];
    for (let i = 0; i < 6; i++) {
      history.push(
        i % 2 === 0
          ? userText(`u${i} ` + 'a'.repeat(3_400))
          : modelText(`m${i} ` + 'b'.repeat(3_400)),
      );
    }

    const result = await compressHistory(history, 7_900);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBeLessThanOrEqual(2_000);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('sends a retry that fits below the minimum, as the first request is', async () => {
    // The rejection states a 32K window under the configured 40K. The
    // reduction cuts nothing and leaves the summary less than the minimum
    // in 32K, but the retry still fits and asks for less output than the
    // rejected request, so it is sent (#15936 R5-3).
    // 日本語
    // 拒否メッセージは、設定値 40K より小さい 32K のウィンドウを示している。縮小処理は何も削れず、32K では要約の余地が
    // 最低値未満になるが、再試行リクエストは収まっており、拒否されたリクエストより少ない出力を要求するので、送信される（#15936 R5-3）。
    configureWindow(40_000);
    mockBackend({ window: 32_768, rejection: vllmRejection(32_768) });
    const history: Content[] = [];
    for (let i = 0; i < 38; i++) {
      history.push(
        i % 2 === 0
          ? userText(`u${i} ` + 'a'.repeat(3_000))
          : modelText(`m${i} ` + 'b'.repeat(3_000)),
      );
    }

    const result = await compressHistory(history, 39_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.contents).toEqual(sent[0]!.contents);
    expect(sent[1]!.maxOutputTokens).toBeLessThan(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(32_768);
  });

  it('does not send a request whose estimate leaves no room past the margin', async () => {
    // No part is long enough to cut, and the estimate sits inside the safety
    // margin below the window: the request would not fit, so it is not sent.
    // 日本語
    // 削れるほど長いパーツがなく、推定値がウィンドウ手前の安全マージン内にある: リクエストは収まらないので送らない。
    const generateText = mockBackend({ window: 8_000 });
    configureWindow(8_000);
    const history: Content[] = [];
    for (let i = 0; i < 8; i++) {
      history.push(
        i % 2 === 0
          ? userText('a'.repeat(3_250))
          : modelText('b'.repeat(3_250)),
      );
    }

    const result = await compressHistory(history, 7_900);

    expect(generateText).not.toHaveBeenCalled();
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('sizes the first request for the thought signatures it replays', async () => {
    // Signed thought parts go out with their signatures: 30K tokens of text
    // plus 20K of signatures. Counting only the text leaves room for the full
    // output budget, and the provider rejects 50K + 20K against a 64K window
    // (#9455; #15936 R5-1).
    // 日本語
    // 署名付きの思考パーツは署名ごと送信される: テキスト 30K トークン + 署名 20K。テキストだけを数えると出力予算を満額取れる
    // ように見えるが、プロバイダーは 64K ウィンドウに対して 50K + 20K を拒否する（#9455、#15936 R5-1）。
    mockBackend();
    const signature = 's'.repeat(8_000);
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < 10; i++) {
      history.push({
        role: 'model',
        parts: [
          {
            text: 't'.repeat(2_000),
            thought: true,
            thoughtSignature: signature,
          },
          { text: 'm'.repeat(10_000) },
        ],
      });
      history.push(userText(`continue ${i}`));
    }
    history.push(modelText('done'));

    const result = await compressHistory(history, 50_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(
      sent[0]!.contents
        .flatMap((entry) => entry.parts ?? [])
        .filter((part) => part.thoughtSignature === signature),
    ).toHaveLength(10);
    expect(sent[0]!.maxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(
      sent[0]!.promptTokens + sent[0]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('retries when another attempt rides along in the error', async () => {
    // The error object also carries an earlier attempt's rejection. Read as a
    // count, its 310,000 once made the retry look hopeless (#15936 R3-2); no
    // count is read now, and its untyped limit sizes nothing.
    // 日本語
    // エラーオブジェクトは以前の試行の拒否内容も持っている。それをトークン数として読むと、その 310,000 によって
    // 再試行が絶望的に見えていた（#15936 R3-2）。現在はトークン数を読まず、型の付いていない上限で大きさを決めることもない。
    mockBackend({
      window: 32_768,
      ratio: 1.5,
      rejection: (promptTokens) =>
        Object.assign(
          new Error(
            `This model's maximum context length is 32768 tokens. However, your prompt contains ${promptTokens} input tokens, which exceeds this limit.`,
          ),
          {
            previousAttempt: {
              error: 'prompt is too long: 310000 tokens > 300000 maximum',
            },
          },
        ),
    });
    configureWindow(32_768);

    const result = await compressHistory(toolSession(8, 12_000), 30_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(32_768);
  });

  it('sends the reduced request when one rejection text also states an earlier attempt', async () => {
    // The text gives two sizes, so it gives none: the retry is sized from
    // the estimate inside the window the text states. Read first, the
    // earlier 310,000 made the retry look hopeless (#15936 R3-2).
    // 日本語
    // 文面に 2 つのサイズが書かれているので、どちらも当てにしない: 再試行は、文面が示すウィンドウの範囲内で推定値から大きさを決める。
    // 以前は最初に見つかった 310,000 を読んでしまい、再試行が絶望的に見えていた（#15936 R3-2）。
    mockBackend({
      window: 40_000,
      ratio: 1.5,
      rejection: (promptTokens, maxOutputTokens) =>
        new Error(
          `Previous attempt: prompt is too long: 310000 tokens. Current: ` +
            `maximum context length is 40000 tokens. However, you requested ` +
            `${promptTokens + maxOutputTokens} tokens.`,
        ),
    });
    configureWindow(40_000);

    const result = await compressHistory(toolSession(8, 12_000), 30_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(40_000);
  });

  it('leaves a small window a quarter of it for the summary', async () => {
    // A fixed 4,096-token minimum would take half of an 8K window, so the
    // minimum scales down to a quarter of the window. This request leaves
    // room between the two, so it goes out as it is: under a 4,096 minimum
    // its 8,000-character output would have been cut first.
    // 日本語
    // 固定の 4,096 トークンの最低値は 8K ウィンドウの半分を占めてしまうので、最低値はウィンドウの 1/4 まで縮める。
    // このリクエストはその 2 つの間の余地を残すので、そのまま送られる。4,096 の最低値だったら、8,000 文字の出力が先に切り詰められていた。
    mockBackend({ window: 8_000, outputTokens: 600 });
    configureWindow(8_000);
    const history = toolSession(1, 8_000);

    const result = await compressHistory(history, 4_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBeGreaterThanOrEqual(2_000);
    expect(sent[0]!.maxOutputTokens).toBeLessThan(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(
      sent[0]!.promptTokens + sent[0]!.maxOutputTokens,
    ).toBeLessThanOrEqual(8_000);
    expect(sent[0]!.contents.slice(0, -1)).toEqual(history);
    expect(JSON.stringify(sent[0]!.contents)).not.toContain(
      slimmingModule.SLIM_TEXT_TRUNCATION_MARKER.trim(),
    );
  });

  it('sizes the retry for the window the rejection reports', async () => {
    // A self-hosted server whose real window is below the configured one:
    // the rejection is the first place that window appears.
    // 日本語
    // 実際のウィンドウが設定値より小さいセルフホストのサーバー: そのウィンドウが初めて分かるのは拒否メッセージの中。
    mockBackend({ window: 16_384, rejection: vllmRejection(16_384) });

    const result = await compressHistory(toolSession(6, 12_000), 40_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(16_384);
    expect(textOf(sent[1]!.contents)).toContain(
      'original request: port the parser',
    );
  });

  it('sizes the retry for the window SGLang reports as "of N"', async () => {
    // Configured for 262,144 tokens, the retry keeps the full output budget,
    // and the reduced prompt overruns the server's window beside it. It fits
    // only with the quarter-window reserve the reported window gives.
    // 日本語
    // 設定は 262,144 トークンなので、再試行は出力予算を満額のまま要求し、縮小後の prompt と合わせてサーバーのウィンドウを超えてしまう。
    // 報告されたウィンドウから得られる「ウィンドウの 1/4」の予約分を使ったときだけ収まる。
    configureWindow(262_144);
    mockBackend({ window: WINDOW, rejection: sglangRejection(WINDOW) });

    const result = await compressHistory(toolSession(44, 5_200), 60_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.promptTokens + COMPACT_MAX_OUTPUT_TOKENS).toBeGreaterThan(
      WINDOW,
    );
    expect(sent[1]!.maxOutputTokens).toBe(WINDOW / 4);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  // 【補足】報告されたウィンドウがあまりに小さく再試行も収まらないなら、2 回目は送らずローカルで INPUT_TOO_LARGE とする。
  it('refuses locally when the reported window cannot hold a retry', async () => {
    mockBackend({ window: 2_048, rejection: vllmRejection(2_048) });

    const result = await compressHistory(toolSession(20, 6_000), 40_000);

    expect(sent).toHaveLength(1);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  // 【補足】CJK（中国語など）は 1 文字あたりのトークン数が多く、ローカル推定（文字数/4）とずれる。プロバイダーが受け付ける
  // リクエストなら、ローカル推定を理由に事前に縮小・拒否しないことを確認する回帰テスト。
  it('admits a CJK-dense session the provider accepts (#9541 regression)', async () => {
    mockBackend({ ratio: 2.4 });
    const history = turns(
      '请把解析器移植到新的接口上。'.repeat(2_000),
      '好的，开始处理。'.repeat(2_000),
    );

    const result = await compressHistory(history, 40_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    // `sent` holds structured clones, which drop the prompt-id mark `turns`
    // puts on user entries, so the history is compared the same way.
    // 日本語
    // `sent` は structuredClone したコピーを持っていて、`turns` がユーザーエントリに付けたプロンプト ID の印
    // （非列挙のメタデータ）が落ちている。そのため比較対象の履歴も同じようにクローンして比べる。
    expect(sent[0]!.contents.slice(0, -1)).toEqual(structuredClone(history));
  });

  // 【補足】拒否メッセージに数値が含まれない場合でも、縮小したリクエストで 1 回だけ再試行する。
  it('sends the reduced request when the rejection carries no counts', async () => {
    mockBackend({
      ratio: 2,
      rejection: () => new Error('400 context_length_exceeded'),
    });

    const result = await compressHistory(toolSession(20, 6_000), 60_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.promptTokens).toBeLessThan(sent[0]!.promptTokens);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
    // The reduction cuts text, not turns: the user's request survives and
    // every response still follows its call.
    // 日本語
    // 縮小はテキストを削るのであってターンを削るのではない: ユーザーの依頼は残り、すべてのレスポンスは対応する呼び出しの後に続く。
    expect(textOf(sent[1]!.contents)).toContain(
      'original request: port the parser',
    );
    expectWellFormed(sent[1]!.contents);
  });

  it('reports an API error when the one retry fails for another reason', async () => {
    // Only a second context-length rejection says the history is too large.
    // A 5xx on the retry is a plain API failure, which keeps the retry-able
    // advice instead of the new-session one (#15936 R3-4).
    // 日本語
    // 履歴が大きすぎることを示すのは、2 回目のコンテキスト長超過による拒否だけ。再試行で 5xx が返った場合は単なる API 失敗であり、
    // 「新しいセッションを始めて」という案内ではなく「再試行可能」という案内を保つ（#15936 R3-4）。
    let calls = 0;
    mockBackend({
      ratio: 2,
      alwaysReject: true,
      rejection: () =>
        ++calls === 1
          ? new Error('400 context_length_exceeded')
          : new Error('500 Internal Server Error'),
    });

    const result = await compressHistory(toolSession(20, 6_000), 60_000);

    expect(sent).toHaveLength(2);
    expectNoNewHistory(result, CompressionStatus.COMPRESSION_FAILED_API_ERROR);
  });

  it('holds the reserve on a large window to the output ceiling', async () => {
    // A quarter of a 131,072-token window is 32,768, past the ceiling a
    // compression request asks for (#15936 R3-6).
    // 日本語
    // 131,072 トークンのウィンドウの 1/4 は 32,768 で、圧縮リクエストが要求する出力上限を超えている。
    // そのため予約分は出力上限（COMPACT_MAX_OUTPUT_TOKENS）で頭打ちにする（#15936 R3-6）。
    mockBackend({
      window: 131_072,
      ratio: 1.5,
      rejection: (promptTokens) =>
        new Error(
          `prompt is too long: ${promptTokens} tokens > 131072 maximum`,
        ),
    });
    configureWindow(131_072);

    const result = await compressHistory(toolSession(26, 12_000), 120_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('leaves a retry no more than the reserve', async () => {
    // The rejection shows the estimate ran low. Sized from that estimate, the
    // retry asked for the full output budget and overran again; it is held
    // to the reserve, a quarter of the window.
    // 日本語
    // 拒否メッセージは、推定値が少なすぎたことを示している。その推定値から大きさを決めると、再試行は出力予算を満額要求して
    // また超えてしまっていた。そのため予約分（ウィンドウの 1/4）までに抑える。
    mockBackend({
      ratio: 1.5,
      window: 32_768,
      rejection: () =>
        new Error("This model's maximum context length is 32768 tokens."),
    });
    configureWindow(32_768);

    const result = await compressHistory(toolSession(8, 12_000), 30_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBe(8_192);
  });

  it('drops a retry cut off at the end of the smaller window the rejection reported', async () => {
    // The rejection states the server's window but no count, so the retry is
    // sized from the estimate, which runs so low that even the reserve it
    // leaves overruns. The server stops the output where its window ends:
    // the cut shows against that window, not the larger one configured.
    // 日本語
    // 拒否メッセージはサーバーのウィンドウを示すがトークン数は示さないので、再試行は推定値から大きさを決める。その推定が
    // 少なすぎて、残した予約分ですらはみ出す。サーバーはウィンドウの終端で出力を止めるので、途中切れの判定は設定上の大きなウィンドウではなく、
    // そのウィンドウに対して行われる。
    mockBackend({
      ratio: 2.6,
      window: 32_768,
      stopAtWindow: true,
      rejection: vllmCutOffRejection(32_768),
    });

    const result = await compressHistory(toolSession(10, 12_000), 60_000);

    expect(sent).toHaveLength(2);
    expect(sent[1]!.promptTokens + sent[1]!.maxOutputTokens).toBeGreaterThan(
      32_768,
    );
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】再試行は 1 回だけ。再試行もコンテキスト長超過で拒否されたら INPUT_TOO_LARGE として諦める（無限ループ防止）。
  it('gives up after one retry, as too large when the retry overflows too', async () => {
    mockBackend({ alwaysReject: true });

    const result = await compressHistory(toolSession(20, 6_000), 30_000);

    expect(sent).toHaveLength(2);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  // 【補足】コンテキスト長超過以外のエラー（5xx など）は縮小しても解決しないので、再試行せず API エラーとして返す。
  it('does not retry errors other than a context overflow', async () => {
    mockBackend({
      alwaysReject: true,
      rejection: () => new Error('500 Internal Server Error'),
    });

    const result = await compressHistory(toolSession(20, 6_000), 30_000);

    expect(sent).toHaveLength(1);
    expectNoNewHistory(result, CompressionStatus.COMPRESSION_FAILED_API_ERROR);
  });

  it('resends the same input with a smaller output budget when the reduction cuts nothing', async () => {
    // No part is long enough to cut, but the first request asked for the
    // full output budget, more than the reserve: the retry asks for less
    // (#15936 R5-4). It is the one retry, so a second rejection ends it.
    // 日本語
    // 削れるほど長いパーツはないが、最初のリクエストは予約分より多い出力予算（満額）を要求していたので、再試行ではそれより少なく要求する
    // （#15936 R5-4）。これが唯一の再試行なので、2 回目の拒否で終了する。
    mockBackend({ alwaysReject: true });

    const result = await compressHistory(turns('q', 'ok'), 2_000);

    expect(sent).toHaveLength(2);
    expect(sent[1]!.contents).toEqual(sent[0]!.contents);
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(sent[1]!.maxOutputTokens).toBe(WINDOW / 4);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('does not retry when neither the input nor the output budget can shrink', async () => {
    // Short messages leave nothing to cut, and the 8K window left the first
    // request less room than the reserve, so no retry asks for less.
    // 日本語
    // 短いメッセージばかりで削るものがなく、8K ウィンドウでは最初のリクエストの余地が既に予約分未満なので、
    // より少なく要求する再試行もできない。
    mockBackend({ window: 8_000, alwaysReject: true });
    configureWindow(8_000);
    const history: Content[] = [];
    for (let i = 0; i < 8; i++) {
      history.push(
        i % 2 === 0
          ? userText('a'.repeat(3_000))
          : modelText('b'.repeat(3_000)),
      );
    }

    const result = await compressHistory(history, 7_000);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBeLessThanOrEqual(8_000 / 4);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('sizes the retry for a compaction model smaller than the main one', async () => {
    // The admission check keeps the first request inside the compaction
    // model's window by the estimate; the denser real count overruns it.
    // The retry is sized for that window, not the main model's.
    // 日本語
    // 送信前の受け入れ判定は、推定値によって最初のリクエストを圧縮用モデルのウィンドウ内に収めるが、より密な実際のトークン数は
    // それを超えてしまう。再試行はメインモデルではなく、その（圧縮用モデルの）ウィンドウに合わせて大きさを決める。
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue('small-model');
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      { id: 'small-model', contextWindowSize: 32_768 },
    ] as never[]);
    mockBackend({ ratio: 1.5, window: 32_768 });

    const result = await compressHistory(toolSession(4, 9_600), 10_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBeLessThanOrEqual(32_768 / 4);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(32_768);
  });

  it('estimates the post-compression count after a reduced retry', async () => {
    // The usage of a reduced request describes the request, not the history
    // it replaces.
    // 日本語
    // 縮小したリクエストの usage はそのリクエスト自体を表し、置き換え対象の履歴を表さない。
    const logger = { warn: vi.fn(), debug: vi.fn() };
    (
      mockConfig as unknown as { getDebugLogger: () => typeof logger }
    ).getDebugLogger = () => logger;
    mockBackend({ ratio: 2 });
    const history = toolSession(20, 6_000);

    const result = await compressHistory(
      history,
      estimateContentTokens(history) + 1_000,
    );

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.contents).not.toEqual(sent[0]!.contents);
    const lines = logger.debug.mock.calls.map((args) => String(args[0]));
    expect(lines.some((l) => l.includes('reduced compression request'))).toBe(
      true,
    );
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  it('holds the retry to the configured window when the rejection states a larger one', async () => {
    // The message names a 131,072-token window the endpoint does not have. A
    // stated window only shrinks the retry: sized for 131,072, its reserve
    // would be the full 20,000; for the configured 65,536 it is 16,384.
    // 日本語
    // メッセージは、そのエンドポイントが実際には持たない 131,072 トークンのウィンドウを示している。示されたウィンドウは
    // 再試行を縮める方向にしか使わない: 131,072 で計算すれば予約分は満額の 20,000 になるが、設定値 65,536 なら 16,384。
    mockBackend({ ratio: 1.5, rejection: openAiRejection(131_072) });

    const result = await compressHistory(toolSession(16, 9_500), 60_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBe(WINDOW / 4);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  // 【補足】拒否と同時にユーザーの中断が入った場合は、再試行せずにそのまま例外を投げ直す。
  it('rethrows an abort that lands on a rejected request instead of retrying', async () => {
    const controller = new AbortController();
    mockBackend({
      alwaysReject: true,
      rejection: (promptTokens) => {
        controller.abort();
        return new Error(
          `prompt is too long: ${promptTokens} tokens > ${WINDOW} maximum`,
        );
      },
    });

    await expect(
      compressHistory(toolSession(20, 6_000), 30_000, {
        signal: controller.signal,
      }),
    ).rejects.toThrow('prompt is too long');
    expect(sent).toHaveLength(1);
  });

  it('compacts a session whose one user message is larger than the window', async () => {
    // The reduction cuts every text part, the user's messages included, so
    // one pasted message cannot keep the request over the window.
    // 日本語
    // 縮小処理はユーザーのメッセージを含むすべてのテキストパーツを削るので、貼り付けられた 1 つの巨大メッセージのせいで
    // リクエストがウィンドウを超えたままになることはない。
    mockBackend();
    const history = toolSession(10, 12_000, [
      modelText('noted'),
      userText('BEGIN ' + 'u'.repeat(500_000) + ' END?'),
    ]);
    const before = structuredClone(history);

    const result = await compressHistory(history, 200_000);

    expectCompressed(result);
    // The cut lands in the request, never in the chat's own history.
    // 切り詰めはリクエスト側だけに行い、チャット自身の履歴には決して反映しない。
    expect(history).toEqual(before);
    expect(sent).toHaveLength(1);
    const text = textOf(sent[0]!.contents);
    expect(text).toContain('BEGIN ');
    expect(text).not.toContain(
      'u'.repeat(PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + 1),
    );
  });

  it('strips unsigned historical thought parts on the cold path to preserve output budget', async () => {
    // Long reasoning sessions accumulate hundreds of thousands of unsigned
    // `thought: true` tokens. Cold compression does not share prompt cache, so
    // stripping them keeps the request well under the window and preserves the
    // full output budget while keeping visible turns intact.
    // 日本語
    // 長い推論セッションでは、署名のない `thought: true` のトークンが数十万たまる。cold 経路の圧縮はプロンプトキャッシュを
    // 共有しないので、それらを除去すればリクエストはウィンドウを大きく下回り、見えるターンはそのまま保ちつつ出力予算を満額確保できる。
    mockBackend();
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [
          { text: 'r'.repeat(16_000), thought: true },
          { text: `visible reply ${i}` },
        ],
      });
      history.push(userText(`follow up ${i}`));
    }
    history.push(modelText('done'));

    const result = await compressHistory(history, 55_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    const wireText = textOf(sent[0]!.contents);
    expect(wireText).not.toContain('r'.repeat(100));
    expect(wireText).toContain('visible reply 0');
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  it.each([
    {
      name: 'empty visible text with budget spent on thoughts',
      text: '',
      thoughtsTokenCount: 9_800,
    },
    {
      name: 'unclosed <analysis> block with no <state_snapshot>',
      text: '<analysis>still summarizing long history without closing tag',
      thoughtsTokenCount: 3,
    },
  ])(
    'reports OUTPUT_TRUNCATED when reported output exhausts the budget on $name',
    async ({ text, thoughtsTokenCount }) => {
      // Provider-reported usage reaching the requested budget means output was
      // cut off even when stripping <analysis> leaves an empty summary.
      // 日本語
      // プロバイダー報告の usage が要求予算に達していれば、<analysis> を除去した結果要約が空になる場合でも、
      // 出力は途中で切られたことを意味する（だから EMPTY_SUMMARY ではなく OUTPUT_TRUNCATED と報告する）。
      const generateText = vi.fn().mockImplementation(async (args) => {
        const maxOut =
          args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
        return {
          text,
          usage: {
            promptTokenCount: 30_000,
            candidatesTokenCount: maxOut,
            thoughtsTokenCount,
            totalTokenCount: 30_000 + maxOut,
          },
        };
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as BaseLlmClient);

      const result = await compressHistory(
        [userText('fix the bug'), modelText('investigating')],
        30_000,
      );

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  // 【補足】対照: 出力が予算よりはるかに少ないなら途中切れではないので、従来どおり EMPTY_SUMMARY と報告する。
  it('still reports EMPTY_SUMMARY for an unclosed <analysis> well below the output budget', async () => {
    const generateText = vi.fn().mockResolvedValue({
      text: '<analysis>only draft analysis, stopped early',
      usage: {
        promptTokenCount: 10_000,
        candidatesTokenCount: 120,
        totalTokenCount: 10_120,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(
      [userText('fix the bug'), modelText('investigating')],
      10_000,
    );

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
  });

  it('retries once with reduced input when a clamped output budget is exhausted before producing a summary', async () => {
    // Without thoughts, oversized tool outputs can clamp the cold budget below
    // COMPACT_MAX_OUTPUT_TOKENS (yet above MIN_COMPACTION_OUTPUT_TOKENS). If
    // the model spends that entire clamped budget inside <analysis> or
    // thinking, retrying once with reduced input restores the full output
    // budget and lets compression succeed.
    // 日本語
    // 思考がなくても、巨大なツール出力によって cold 経路の予算が COMPACT_MAX_OUTPUT_TOKENS 未満
    // （ただし MIN_COMPACTION_OUTPUT_TOKENS 以上）にクランプされることがある。モデルがそのクランプ済み予算を <analysis> や
    // 思考の中で使い切ってしまった場合、入力を縮小して 1 回だけ再試行すると出力予算が満額に戻り、圧縮が成功する。
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      if (budgets.length === 1) {
        return {
          text: '<analysis>exhausted clamped budget before snapshot...',
          usage: {
            promptTokenCount: 54_000,
            candidatesTokenCount: maxOut,
            totalTokenCount: 54_000 + maxOut,
          },
        };
      }
      return {
        text: '<state_snapshot><overall_goal>recovered after input reduction</overall_goal></state_snapshot>',
        usage: {
          promptTokenCount: 18_000,
          candidatesTokenCount: 600,
          totalTokenCount: 18_600,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(12, 17_500), 54_000);

    expectCompressed(result);
    expect(budgets).toHaveLength(2);
    expect(budgets[0]!).toBeGreaterThanOrEqual(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
  });

  // 【補足】クランプ予算を使い切った場合の縮小再試行は 1 回まで。2 回目も使い切ったら OUTPUT_TRUNCATED で終了する。
  it('caps the clamped-budget empty-truncation retry to one attempt', async () => {
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      return {
        text: '<analysis>still cut off even after reduction...',
        usage: {
          promptTokenCount: budgets.length === 1 ? 54_000 : 18_000,
          candidatesTokenCount: maxOut,
          totalTokenCount: (budgets.length === 1 ? 54_000 : 18_000) + maxOut,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(12, 17_500), 54_000);

    expect(budgets).toHaveLength(2);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】usage の一部しか報告されない（prompt や candidates が欠ける）プロバイダーでも、思考トークンが予算に達していれば
  // 使い切りとみなして再試行し、最終的に OUTPUT_TRUNCATED と報告することを確認する。
  it.each([
    {
      name: 'candidates=0 and thoughts=maxOut without promptTokenCount',
      buildUsage: (maxOut: number) => ({
        candidatesTokenCount: 0,
        thoughtsTokenCount: maxOut,
      }),
    },
    {
      name: 'thoughts=maxOut with promptTokenCount and no candidatesTokenCount or totalTokenCount',
      buildUsage: (maxOut: number) => ({
        promptTokenCount: 54_000,
        thoughtsTokenCount: maxOut,
      }),
    },
  ])(
    'retries clamped budget and reports OUTPUT_TRUNCATED when partial usage reports $name',
    async ({ buildUsage }) => {
      configureWindow(65_536);
      const budgets: number[] = [];
      const generateText = vi.fn().mockImplementation(async (args) => {
        const maxOut =
          args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
        budgets.push(maxOut);
        return {
          text: '',
          usage: buildUsage(maxOut),
        };
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as BaseLlmClient);

      const result = await compressHistory(toolSession(12, 17_500), 54_000);

      expect(budgets).toHaveLength(2);
      expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  it('retries once when the clamped budget is cut inside a started <state_snapshot>', async () => {
    // The visible summary is non-empty but incomplete: the model opened the
    // snapshot and ran out of the clamped budget mid-content. The retry must
    // fire for this shape too, not only for an empty-after-strip body.
    // 日本語
    // 見える要約は空ではないが不完全: モデルはスナップショットを開いた後、内容の途中でクランプ予算を使い切った。
    // 除去後に空になる本文だけでなく、この形でも再試行が発火しなければならない。
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      if (budgets.length === 1) {
        return {
          text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
          usage: {
            promptTokenCount: 54_000,
            candidatesTokenCount: maxOut,
            totalTokenCount: 54_000 + maxOut,
          },
        };
      }
      return {
        text: '<state_snapshot><overall_goal>recovered after partial-snapshot retry</overall_goal></state_snapshot>',
        usage: {
          promptTokenCount: 18_000,
          candidatesTokenCount: 600,
          totalTokenCount: 18_600,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(12, 17_500), 54_000);

    expectCompressed(result);
    expect(budgets).toHaveLength(2);
    expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
    expect(JSON.stringify(result.newHistory)).toContain(
      'recovered after partial-snapshot retry',
    );
  });

  it.each([
    {
      name: 'plain prose cut mid-sentence',
      cutText:
        'Summary of work so far: the user asked to port the parser and I',
    },
    {
      name: 'a closed snapshot followed by cut prose',
      cutText:
        '<state_snapshot><overall_goal>port the parser</overall_goal></state_snapshot> And then I continued to',
    },
  ])(
    'retries once when the clamped budget exhausts on $name (no shape predicate)',
    async ({ cutText }) => {
      // The retry keys off reported spend reaching the clamped budget — the
      // same condition the truncation guard drops on — not the visible shape,
      // so prose cuts and closed-snapshot-then-prose recover too.
      // 日本語
      // 再試行は見た目の形ではなく、「報告された消費量がクランプ予算に達したか」（切り詰めガードが破棄に使うのと同じ条件）で判定する。
      // そのため文章の途中切れや、閉じたスナップショットの後に続く文章の途中切れからも回復できる。
      configureWindow(65_536);
      const budgets: number[] = [];
      const generateText = vi.fn().mockImplementation(async (args) => {
        const maxOut =
          args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
        budgets.push(maxOut);
        if (budgets.length === 1) {
          return {
            text: cutText,
            usage: {
              promptTokenCount: 54_000,
              candidatesTokenCount: maxOut,
              totalTokenCount: 54_000 + maxOut,
            },
          };
        }
        return {
          text: '<state_snapshot><overall_goal>recovered prose cut</overall_goal></state_snapshot>',
          usage: {
            promptTokenCount: 18_000,
            candidatesTokenCount: 600,
            totalTokenCount: 18_600,
          },
        };
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as BaseLlmClient);

      const result = await compressHistory(toolSession(12, 17_500), 54_000);

      expectCompressed(result);
      expect(budgets).toHaveLength(2);
      expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
      expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
    },
  );

  it('drops non-empty prose cut at budget when usage reports only promptTokenCount and thoughtsTokenCount', async () => {
    // When a provider omits candidatesTokenCount and totalTokenCount but
    // reports thoughtsTokenCount hitting the requested output budget alongside
    // non-empty plain prose, the local text estimate fallback must not mask
    // the provider-reported budget exhaustion.
    // 日本語
    // プロバイダーが candidatesTokenCount と totalTokenCount を省き、空でない普通の文章とともに、要求した出力予算に達する
    // thoughtsTokenCount を報告した場合、ローカルのテキスト推定へのフォールバックが、プロバイダー報告の予算使い切りを覆い隠してはならない。
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      return {
        text: 'Summary of work so far: the user asked to port the parser and I',
        usage: {
          promptTokenCount: 10_000,
          thoughtsTokenCount: maxOut,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(
      [userText('fix the bug'), modelText('investigating')],
      10_000,
    );

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】対照: 思考トークンが予算よりはるかに少なければ、途中切れではないので受理する。
  it('still accepts non-empty prose when thoughtsTokenCount-only usage stays well below the output budget', async () => {
    const generateText = vi.fn().mockResolvedValue({
      text: 'Summary of work so far: parser ported and verified.',
      usage: {
        promptTokenCount: 10_000,
        thoughtsTokenCount: 250,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(
      [userText('fix the bug'), modelText('investigating')],
      10_000,
    );

    expectCompressed(result);
  });

  it('strips unsigned thoughts from the reduced retry payload (combined oversized-text + thought fixture)', async () => {
    // getColdInput strips the thoughts so the first budget is clamped but
    // sendable; reduceColdInput must strip them again on the retry, otherwise
    // the reduced estimate stays large and the retry never frees headroom.
    // 日本語
    // getColdInput は思考パーツを除去するので、最初の予算はクランプされるが送信は可能。reduceColdInput も再試行時に
    // 再び除去しなければならない。そうしないと縮小後の推定値が大きいままで、再試行しても余地が空かない。
    configureWindow(65_536);
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [
          { text: 'q'.repeat(16_000), thought: true },
          fnCall('read_file', { i }, `c${i}`),
        ],
      });
      history.push(
        content(
          'user',
          fnResponse('read_file', { output: 'r'.repeat(17_500) }, `c${i}`),
        ),
      );
    }
    history.push(modelText('done'));

    const budgets: number[] = [];
    const retryContents: Content[][] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      retryContents.push(args.contents as Content[]);
      if (budgets.length === 1) {
        return {
          text: '',
          usage: {
            promptTokenCount: 53_000,
            candidatesTokenCount: maxOut,
            totalTokenCount: 53_000 + maxOut,
          },
        };
      }
      return {
        text: '<state_snapshot><overall_goal>combined fixture recovered</overall_goal></state_snapshot>',
        usage: {
          promptTokenCount: 12_000,
          candidatesTokenCount: 500,
          totalTokenCount: 12_500,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(history, 53_000);

    expectCompressed(result);
    expect(budgets).toHaveLength(2);
    expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
    expect(textOf(retryContents[1]!)).not.toContain('q'.repeat(100));
    expect(textOf(retryContents[1]!)).not.toContain('r'.repeat(5_000));
  });

  it('does not retry a clamped-budget truncation when reduction cannot free any budget', async () => {
    // Every part is below PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP (4,000 chars),
    // so reduceColdInput() cannot shrink the request or raise the clamped
    // budget. The growth guards must stop a pointless (or unbounded) retry.
    // 日本語
    // すべてのパーツが PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP（4,000 文字）未満なので、reduceColdInput() ではリクエストを縮めることも
    // クランプ予算を増やすこともできない。増加ガードが、無意味な（あるいは際限のない）再試行を止めなければならない。
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      if (budgets.length > 5) {
        throw new Error('unbounded clamped-budget retry loop');
      }
      return {
        text: '<analysis>exhausted clamped budget without shrinking room',
        usage: {
          promptTokenCount: 54_000,
          candidatesTokenCount: maxOut,
          totalTokenCount: 54_000 + maxOut,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(60, 3_500), 54_000);

    expect(budgets).toHaveLength(1);
    expect(budgets[0]!).toBeGreaterThanOrEqual(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });
});
