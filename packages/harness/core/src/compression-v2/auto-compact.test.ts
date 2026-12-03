/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動圧縮ステージ runAutoCompactStage()（./auto-compact.ts）の単体テスト。
// runAutoCompactStage() は CompressionPipeline.compress()（./pipeline.ts）から呼ばれ、
//   1. プロンプトのトークン数が自動圧縮の閾値を超えたか判定する（強制実行なら判定を飛ばす）
//   2. 連続失敗によるサーキットブレーカーやブロック理由を確認する
//   3. 圧縮に使うモデルを選び、PreCompact フックを発火する
//   4. runForkCompact() で会話を要約し、[境界マーカー, 要約, ...] の新しい履歴を返す
// ここでは LLM 呼び出し（runForkedAgent）をモックし、閾値・サーキットブレーカー・フック・
// 進捗イベント・リモート設定（QCS）によるモデル別閾値上限の挙動を検証する。
import { ENV_AUTOCOMPACT_WINDOW } from "../config/brand.js";

import {
  testProviderModelResolution,
  testCompressionConfig,
  testModelProviderManager,
} from './provider-test-helpers.js';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompressionStatus } from '../core/turn-events.js';
import { DEFAULT_COMPRESSION_CONFIG } from './config.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import { runAutoCompactStage } from './auto-compact.js';
import type { CompressionStageContext } from './types.js';
import type { TextBlock } from '../protocol/transcript/message.js';
import { getContentBlocks } from './message-types.js';
import { makeUser, makeAssistant } from './test-helpers.js';
import { getConfigValue } from '../config-service/index.js';
import { getAutoCompactThreshold } from './thresholds.js';
import { coreEvents } from '../utils/events.js';

/**
 * Drive the auto-compact threshold below the test history's token count so
 * the threshold gate never short-circuits the runs we care about. Tests that
 * need the production threshold (e.g. ones that exercise the post-compact
 * production threshold) intentionally do NOT call this. The global
 * test-setup afterEach unstubs envs between tests.
 *
 * 日本語
 * 自動圧縮の閾値をテスト用履歴のトークン数より低く下げ、閾値判定で処理が打ち切られない
 * ようにする。本番の閾値を必要とするテスト（例: 圧縮後の本番閾値を検証するもの）は
 * 意図的にこれを呼ばない。グローバルなテストセットアップの afterEach がテスト間で
 * 環境変数のスタブを元に戻す。
 * 【補足】vi.stubEnv() は process.env をテスト中だけ一時的に書き換える vitest の機能。
 */
function forceLowAutoCompactThreshold(): void {
  vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '100');
}

// 【補足】以下のモック群の意図:
// - prompts.js: 圧縮用プロンプトを固定文字列にし、実プロンプトの変更にテストが左右されないようにする
//   （importOriginal で元モジュールの他のエクスポートはそのまま残す）
// - environmentContext.js: 初期チャット履歴（環境情報など）を生成せず、渡された履歴をそのまま返す
// - forkedAgent.js: 要約用のサブエージェント実行を、固定の <analysis>/<summary> 応答を返すモックにする
// - config-service: QCS（リモート設定）の値をテストごとに差し替えられるようにする
vi.mock('../core/prompts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/prompts.js')>()),
  getCompressionPrompt: () => 'compression prompt',
  getCompactSummaryUserMessage: (summary: string) => summary,
}));

vi.mock('../utils/environmentContext.js', () => ({
  getInitialChatHistory: async (
    _config: unknown,
    extraHistory?: CompressionStageContext['workingHistory'],
  ) => extraHistory ?? [],
}));

vi.mock('../utils/tokenCalculation.js', async () => {
  const actual = await vi.importActual('../utils/tokenCalculation.js');
  return { ...actual };
});

vi.mock('../core/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(async () => ({
    messages: [],
    totalUsage: { input_tokens: 0, output_tokens: 0 },
    textContent:
      '<analysis>internal reasoning</analysis>\n<summary>generated compact snapshot</summary>',
  })),
}));

vi.mock('../config-service/index.js', () => ({
  getConfigValue: vi.fn(),
}));

// 【補足】各テストで作る一時ディレクトリ。プロジェクトの一時領域・ルートとして config に渡す。
let tmpRoot: string;

// 【補足】テスト用ステージコンテキストを作る。引数は「連続失敗の上限」と「現在の連続失敗回数」。
// 例: createContext(3, 3) は上限に達した＝サーキットブレーカーが開いた状態を表す。
// workingHistory には user → assistant → user の 3 メッセージを入れ、要約対象を用意しておく。
function createContext(
  maxConsecutiveFailures = 3,
  consecutiveFailures = 0,
): CompressionStageContext {
  const manager = testModelProviderManager();
  return {
    input: {
      modelProviderManager: manager,
      modelResolution: testProviderModelResolution('test-model'),
      history: [],
      requestPrefixMessages: [],
      promptTokenCount: 123,
      systemPrompt: undefined,
      tools: [],
      promptId: 'prompt-1',
      force: false,
      trigger: 'auto',
      autoCompactTracking: { consecutiveFailures },
      config: {
        ...testCompressionConfig(manager),
        getCompressionConfig: () => ({
          ...DEFAULT_COMPRESSION_CONFIG,
          autoCompact: {
            ...DEFAULT_COMPRESSION_CONFIG.autoCompact,
            maxConsecutiveFailures,
          },
        }),
        getToolRegistry: () => ({ getAllTools: () => [] }),
        getApprovedPlanPath: () => undefined,
        getMemoryContextManager: () => undefined,
        getParentToolSchemas: () => [],
        getWorkspaceContext: () => ({ getDirectories: () => [] }),
        storage: {
          getProjectTempDir: () => tmpRoot,
          getProjectRoot: () => tmpRoot,
        },
      } as unknown as CompressionStageContext['input']['config'],
      target: 'main',
      rootSessionId: 'root-session-main',
      sessionScopeId: 'session-main',
    },
    state: createEmptyCompressionPipelineState(),
    boundary: {
      startIndex: 0,
      prefixContents: [],
      contents: [],
      source: 'initial_history',
    },
    fullHistory: [],
    workingHistory: [
      makeUser([{ type: 'text' as const, text: 'history content' }]),
      makeAssistant([{ type: 'text' as const, text: 'model reply' }]),
      makeUser([{ type: 'text' as const, text: 'follow up' }]),
    ],
  };
}

describe('runAutoCompactStage', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    // Clear any inherited ENV_AUTOCOMPACT_WINDOW so getAutoCompactThreshold
    // uses the full model context window rather than a reduced test/dev value.
    // （外部から引き継いだ ENV_AUTOCOMPACT_WINDOW を空にし、getAutoCompactThreshold が
    //   テスト／開発用に縮めた値ではなくモデル本来のコンテキストウィンドウを使うようにする。）
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '');
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'test-auto-compact-'));
  });

  // The global test-setup afterEach should unstub envs between tests, but
  // a leaked `ENV_AUTOCOMPACT_WINDOW=100` from forceLowAutoCompactThreshold()
  // drops the auto-compact threshold into negative territory and shifts
  // downstream tests into branches they weren't written for. Belt-and-
  // suspenders cleanup here.
  //
  // 日本語
  // 本来はグローバルなテストセットアップの afterEach が環境変数のスタブを戻すはずだが、
  // forceLowAutoCompactThreshold() による `ENV_AUTOCOMPACT_WINDOW=100` が漏れると
  // 自動圧縮の閾値が負の値になり、後続テストが想定外の分岐に入ってしまう。
  // 念のため（belt-and-suspenders）ここでも後始末する。
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 【補足】連続失敗が上限（3/3）に達していると、閾値を超えていても圧縮せず NOOP を返し、
  // 進捗イベント（UI の「圧縮中…」表示）も出さないこと。失敗し続ける圧縮で
  // API 呼び出しを浪費しないための仕組み。
  it('skips auto-compact when the circuit breaker is tripped', async () => {
    forceLowAutoCompactThreshold();
    const context = createContext(3, 3);
    const progressSpy = vi.spyOn(coreEvents, 'emitCompressionProgress');

    const result = await runAutoCompactStage(context);

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(result.info.originalTokenCount).toBeGreaterThan(0);
    expect(progressSpy).not.toHaveBeenCalled();
  });

  // 【補足】閾値未満（123 トークン）なら NOOP で、進捗イベントも出さないこと。
  it('does not announce progress before the automatic threshold is reached', async () => {
    const context = createContext();
    const progressSpy = vi.spyOn(coreEvents, 'emitCompressionProgress');

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(progressSpy).not.toHaveBeenCalled();
  });

  // 【補足】'auto' のようなルーティング用の別名モデルでは、モデル定義からはウィンドウ長が分からない。
  // その場合でもリクエストに解決済みのコンテキストウィンドウ（128,000）を使って閾値
  // （128,000 − 余裕分 = 95,000）を計算し、100,000 トークンで圧縮が走ること。
  it('uses the request context window when the model is a routing alias', async () => {
    const context = createContext();
    const thresholdObserver = vi.fn();
    context.input.modelResolution = testProviderModelResolution(
      'auto',
      context.input.modelResolution.config,
    );
    context.input.modelResolution = {
      ...context.input.modelResolution,
      config: {
        ...context.input.modelResolution.config,
        context: { contextWindow: 128_000 },
      },
    };
    context.input.promptTokenCount = 100_000;
    context.input.onAutoCompactThresholdResolved = thresholdObserver;

    const result = await runAutoCompactStage(context);

    expect(thresholdObserver).toHaveBeenCalledExactlyOnceWith(95_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  // 【補足】圧縮実行が確定した後に、stage: 'starting' の進捗イベントがセッション ID 等付きで出ること。
  it('announces progress only after automatic compaction is accepted', async () => {
    forceLowAutoCompactThreshold();
    const context = createContext();
    const progressSpy = vi.spyOn(coreEvents, 'emitCompressionProgress');

    await runAutoCompactStage(context);

    expect(progressSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'starting',
        trigger: 'auto',
        sessionScopeId: 'session-main',
        target: 'main',
      }),
    );
  });

  // 【補足】サーキットブレーカーは「自動」圧縮だけを止める。ユーザーの手動圧縮や、
  // コンテキスト超過エラー後のリアクティブ（reactive）圧縮は強制実行なので通ること。
  it.each(['manual', 'reactive'] as const)(
    'allows forced %s compaction through an open auto circuit',
    async (trigger) => {
      forceLowAutoCompactThreshold();
      const context = createContext(3, 3);
      context.input.force = true;
      context.input.trigger = trigger;

      const result = await runAutoCompactStage(context);

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    },
  );

  // 【補足】ただしクォータ切れ（quota_exhausted）などの前提条件ブロック中は、
  // リアクティブ圧縮でも再試行しない（どうせ失敗するため）。
  it('does not retry reactive compaction while a prerequisite is blocked', async () => {
    forceLowAutoCompactThreshold();
    const context = createContext(3, 0);
    context.input.force = true;
    context.input.trigger = 'reactive';
    context.input.autoCompactTracking.blockedReason = 'quota_exhausted';

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
  });

  // 【補足】通常の圧縮経路: 新しい履歴の先頭が system/compact_boundary マーカー、
  // 2 番目がモック LLM の <summary> から取り出した要約テキストになること
  // （<analysis> 部分は除去される）。
  it('runs the fork snapshot compactor', async () => {
    forceLowAutoCompactThreshold();
    const context = createContext(3, 2);

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    // Pipeline prepends a system/compact_boundary marker; snapshot now sits
    // at index 1.
    // （パイプラインが先頭に system/compact_boundary マーカーを付けるので、要約は index 1 にある。）
    expect(result.newHistory![0].type).toBe('system');
    expect((result.newHistory![0] as { subtype?: string }).subtype).toBe(
      'compact_boundary',
    );
    expect(
      (getContentBlocks(result.newHistory![1])[0] as TextBlock)?.text,
    ).toContain('generated compact snapshot');
  });

  // 【補足】圧縮用モデルの選択は PreCompact フックより前に 1 回だけ行い、その結果
  // （compact-model）をフックにも伝え、結果の hookModel にも返すこと。
  // フックが知るモデルと実際に要約するモデルが食い違わないようにするため。
  it('freezes compact routing before PreCompact and reports that model', async () => {
    forceLowAutoCompactThreshold();
    const context = createContext();
    const selectCompactModel = vi.fn().mockResolvedValue(
      testProviderModelResolution('compact-model', {
        reasoning: { effort: 'low' },
      }),
    );
    vi.mocked(context.input.modelProviderManager.select).mockImplementation(
      selectCompactModel,
    );
    context.input.abortSignal = new AbortController().signal;
    const firePreCompactEvent = vi.fn().mockResolvedValue(undefined);
    (
      context.input.config as unknown as {
        getHookSystem: () => unknown;
      }
    ).getHookSystem = () => ({ firePreCompactEvent });

    const result = await runAutoCompactStage(context);

    expect(selectCompactModel).toHaveBeenCalledTimes(1);
    expect(firePreCompactEvent).toHaveBeenCalledWith(
      'auto',
      '',
      undefined,
      'compact-model',
    );
    expect(result.hookModel).toBe('compact-model');
  });

  // 【補足】PreCompact フックが decision: 'block' を返したら圧縮を中止し、PostCompact フックも
  // 発火しないこと。ブロック理由は結果の blockReason に入り、UI に表示できる。
  it('short-circuits when a PreCompact hook returns decision:block', async () => {
    forceLowAutoCompactThreshold();
    const context = createContext(3, 2);
    const firePreCompactEvent = vi.fn().mockResolvedValue({
      success: true,
      allOutputs: [],
      errors: [],
      totalDuration: 0,
      finalOutput: {
        decision: 'block',
        reason: 'critical operation in progress',
        isBlockingDecision: () => true,
        getEffectiveReason: () => 'critical operation in progress',
      },
    });
    const firePostCompactEvent = vi.fn();
    (
      context.input.config as unknown as {
        getHookSystem: () => unknown;
      }
    ).getHookSystem = () => ({
      firePreCompactEvent,
      firePostCompactEvent,
    });

    const result = await runAutoCompactStage(context);

    expect(firePreCompactEvent).toHaveBeenCalledTimes(1);
    expect(firePostCompactEvent).not.toHaveBeenCalled();
    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
    );
    expect(result.info.blockReason).toBe('critical operation in progress');
  });
});

// 【補足】QCS（リモート設定サービス）の model_threshold_caps で、特定モデルの自動圧縮閾値に
// 上限を設ける機能のテスト。実際の閾値は min(本来の閾値, 上限) になる。
// 上限は「自動かつ非強制」の判定にだけ適用され、閾値を下げるだけで上げることはない。
describe('QCS automatic threshold cap', () => {
  beforeEach(() => {
    vi.mocked(getConfigValue).mockReturnValue({
      enabled: true,
      model_threshold_caps: { qmodel_38max: 600000, qfmodel: 600000 },
    });
  });
  afterEach(() => vi.mocked(getConfigValue).mockReset());

  // 【補足】ウィンドウ 1,000,000 のモデルで上限 600,000 を設定した場合:
  //   1. 599,999 トークンでは NOOP。モデル選択（select）も呼ばれず、ポリシー通知には
  //      本来の閾値・上限・評価したトークン数が渡る
  //   2. ちょうど 600,000 で閾値を超え、圧縮処理に進む（PreCompact フックで止めて確認）
  // 「上限適用のために余計なモデル解決をしない」ことも併せて検証する。
  it.each(['qmodel_38max', 'qfmodel'])(
    'starts compaction at exactly 600K for %s without extra routing',
    async (model) => {
      const ctx = createContext();
      ctx.input.modelResolution = testProviderModelResolution(
        model,
        ctx.input.modelResolution.config,
      );
      ctx.input.modelResolution = {
        ...ctx.input.modelResolution,
        config: {
          ...ctx.input.modelResolution.config,
          context: {
            ...ctx.input.modelResolution.config.context,
            contextWindow: 1000000,
          },
        },
      };
      ctx.input.promptTokenCount = 599999;
      const resolve = vi
        .fn()
        .mockResolvedValue(
          testProviderModelResolution(model, {
            context: { contextWindow: 1000000 },
          }),
        );
      vi.mocked(ctx.input.modelProviderManager.select).mockImplementation(
        resolve,
      );
      const observe = vi.fn();
      ctx.input.onAutoCompactPolicyResolved = observe;
      expect((await runAutoCompactStage(ctx)).info.compressionStatus).toBe(
        CompressionStatus.NOOP,
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(observe).toHaveBeenLastCalledWith(
        {
          model,
          base_threshold_tokens: getAutoCompactThreshold(
            ctx.input.modelResolution.model,
            1000000,
          ),
          qcs_cap_tokens: 600000,
          evaluated_tokens: 599999,
        },
        600000,
      );

      ctx.input.promptTokenCount = 600000;
      // Stop at the existing hook, proving the threshold fired without a model call.
      // （既存のフックで止めることで、モデルを呼ばずに閾値判定が発火したことを示す。）
      ctx.input.config.getHookSystem = vi.fn().mockReturnValue({
        firePreCompactEvent: vi.fn().mockResolvedValue({
          finalOutput: {
            shouldStopExecution: () => true,
            getEffectiveReason: () => 'test stop',
          },
        }),
      });
      expect((await runAutoCompactStage(ctx)).info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
      );
      expect(resolve).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】上限が適用されないケース（対象外のモデル、設定なし、不正な値 0、無効化）では
  // 本来の閾値（600,000 より大きい）がそのまま使われ、qcs_cap_tokens は null になること。
  it.each([
    [
      'unconfigured model',
      'cmodel',
      { enabled: true, model_threshold_caps: { qfmodel: 600000 } },
    ],
    ['missing config', 'qfmodel', undefined],
    [
      'invalid cap',
      'qfmodel',
      { enabled: true, model_threshold_caps: { qfmodel: 0 } },
    ],
    [
      'disabled config',
      'qfmodel',
      { enabled: false, model_threshold_caps: { qfmodel: 600000 } },
    ],
  ] as const)(
    'uses the original threshold for %s',
    async (_reason, model, value) => {
      vi.mocked(getConfigValue).mockReturnValue(value);
      const ctx = createContext();
      ctx.input.modelResolution = testProviderModelResolution(
        model,
        ctx.input.modelResolution.config,
      );
      ctx.input.modelResolution = {
        ...ctx.input.modelResolution,
        config: {
          ...ctx.input.modelResolution.config,
          context: {
            ...ctx.input.modelResolution.config.context,
            contextWindow: 1000000,
          },
        },
      };
      ctx.input.promptTokenCount = 600000;
      const observe = vi.fn();
      const resolve = vi.fn();
      ctx.input.onAutoCompactPolicyResolved = observe;
      vi.mocked(ctx.input.modelProviderManager.select).mockImplementation(
        resolve,
      );
      const base = getAutoCompactThreshold(
        ctx.input.modelResolution.model,
        1000000,
      );
      expect(base).toBeGreaterThan(600000);
      expect((await runAutoCompactStage(ctx)).info.compressionStatus).toBe(
        CompressionStatus.NOOP,
      );
      expect(observe).toHaveBeenCalledWith(
        {
          model,
          base_threshold_tokens: base,
          qcs_cap_tokens: null,
          evaluated_tokens: 600000,
        },
        base,
      );
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  // 【補足】ウィンドウが 200,000 しかなく本来の閾値が上限 600,000 より小さい場合は、
  // 上限で閾値が引き上げられないこと。また連続失敗 3/3 のサーキットブレーカーも維持されること。
  it('never raises a smaller original threshold and preserves failure blocking', async () => {
    const ctx = createContext(3, 3);
    ctx.input.modelResolution = testProviderModelResolution(
      'qfmodel',
      ctx.input.modelResolution.config,
    );
    ctx.input.modelResolution = {
      ...ctx.input.modelResolution,
      config: {
        ...ctx.input.modelResolution.config,
        context: {
          ...ctx.input.modelResolution.config.context,
          contextWindow: 200000,
        },
      },
    };
    ctx.input.promptTokenCount = 600000;
    const observe = vi.fn();
    ctx.input.onAutoCompactPolicyResolved = observe;
    const resolve = vi.fn();
    vi.mocked(ctx.input.modelProviderManager.select).mockImplementation(
      resolve,
    );
    const base = getAutoCompactThreshold(
      ctx.input.modelResolution.model,
      200000,
    );
    expect((await runAutoCompactStage(ctx)).info.compressionStatus).toBe(
      CompressionStatus.NOOP,
    );
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        base_threshold_tokens: base,
        qcs_cap_tokens: 600000,
      }),
      base,
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  // 【補足】強制実行（force: true）では trigger が何であれ上限を適用せず、自動圧縮ポリシーの
  // 通知（onAutoCompactPolicyResolved）も出さないこと。閾値通知は本来の閾値で出る。
  it.each(['manual', 'reactive', 'auto'] as const)(
    'does not apply the cap or report automatic policy for forced %s',
    async (trigger) => {
      const ctx = createContext();
      ctx.input.modelResolution = testProviderModelResolution(
        'qfmodel',
        ctx.input.modelResolution.config,
      );
      ctx.input.modelResolution = {
        ...ctx.input.modelResolution,
        config: {
          ...ctx.input.modelResolution.config,
          context: {
            ...ctx.input.modelResolution.config.context,
            contextWindow: 1000000,
          },
        },
      };
      ctx.input.trigger = trigger;
      ctx.input.force = true;
      ctx.input.autoCompactTracking.blockedReason = 'quota_exhausted';
      const observe = vi.fn();
      const threshold = vi.fn();
      ctx.input.onAutoCompactPolicyResolved = observe;
      ctx.input.onAutoCompactThresholdResolved = threshold;
      await runAutoCompactStage(ctx);
      expect(threshold).toHaveBeenCalledWith(
        getAutoCompactThreshold(ctx.input.modelResolution.model, 1000000),
      );
      expect(observe).not.toHaveBeenCalled();
    },
  );
});
