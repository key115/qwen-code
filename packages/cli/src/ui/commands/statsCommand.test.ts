/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { statsCommand } from './statsCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';
import { setLanguageAsync } from '../../i18n/index.js';
import {
  ApiResponseEvent,
  AuthType,
  type Config,
  MAIN_SOURCE,
  type ModelMetrics,
  type ModelMetricsCore,
  Storage,
  getTokenUsageFilePath,
  recordTokenUsageFromApiResponse,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `/stats` スラッシュコマンド（statsCommand.ts）の単体テスト。
// /stats はセッションの利用統計を表示するコマンドで、主に次を検証する:
//   - 対話モード: 引数なしで統計ダイアログを開く、model/tools/skills サブコマンドで履歴に統計を追加
//   - 非対話モード: 同じ情報をテキスト（type: 'message'）で返す（生成速度 TTFT/TPS を含む）
//   - `/stats model` の推定コスト計算（settings の modelPricing に基づく。OpenAI 型の使用量の
//     数え方や、呼び出し元（source）ごとの計算など、過去の不具合 #15444 の回帰テストを含む）
//   - daily / monthly: ディスクに永続化されたトークン使用量の集計表示
//   - export: 使用量を CSV/JSON に書き出す。作業ディレクトリ外への書き込みやシンボリックリンク・
//     ハードリンク経由の書き換えを拒否するなど、ファイル書き込みの安全性を重点的に検証
// トークン使用量の保存先は環境変数 QWEN_RUNTIME_DIR で一時ディレクトリに向けている。

// 【補足】node:fs/promises の open と rename だけをスパイに差し替える部分モック。
// 既定では本物の実装に委譲し、特定のテスト（一時ファイル名の衝突やリネーム後のファイル消失など）
// でだけ失敗を注入する。vi.mock ファクトリから参照するため vi.hoisted() で先に作る。
const fsPromisesMock = vi.hoisted(() => ({
  open: vi.fn<typeof import('node:fs/promises').open>(),
  rename: vi.fn<typeof import('node:fs/promises').rename>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsPromisesMock.open.mockImplementation(actual.open);
  fsPromisesMock.rename.mockImplementation(actual.rename);
  return {
    ...actual,
    open: fsPromisesMock.open,
    rename: fsPromisesMock.rename,
  };
});

// 【補足】モデルごとの集計値（ModelMetricsCore）を、メインエージェント（MAIN_SOURCE）だけが
// 使ったものとして呼び出し元別内訳（bySource）付きの ModelMetrics に包むヘルパー。
// 【補足】bySource は「メイン会話」「サブエージェント」など、どこからの呼び出しかで分けた集計。
const toModelMetrics = (core: ModelMetricsCore): ModelMetrics => ({
  ...core,
  bySource: { [MAIN_SOURCE]: core },
});

describe('statsCommand', () => {
  let mockContext: CommandContext;
  const startTime = new Date('2025-07-14T10:00:00.000Z');
  const endTime = new Date('2025-07-14T10:00:30.000Z');
  let tempDir: string;
  let originalRuntimeDir: string | undefined;

  // 【補足】各テストの前準備:
  //   - 偽タイマーで現在時刻を endTime に固定（セッション開始から 30 秒経過した状態）
  //   - open / rename のモックを本物の実装に戻す（前のテストで注入した失敗を消す）
  //   - QWEN_RUNTIME_DIR を一時ディレクトリにして、使用量ファイルの読み書きを隔離
  // afterEach では言語設定・環境変数・Storage のランタイムディレクトリを元に戻して後始末する。
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(endTime);
    const actualFs =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    fsPromisesMock.open.mockReset();
    fsPromisesMock.open.mockImplementation(actualFs.open);
    fsPromisesMock.rename.mockReset();
    fsPromisesMock.rename.mockImplementation(actualFs.rename);
    originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    tempDir = await mkdtemp(path.join(tmpdir(), 'qwen-stats-command-'));
    process.env['QWEN_RUNTIME_DIR'] = tempDir;

    // 1. Create the mock context with all default values
    // 1. すべて既定値でモックのコンテキストを作る
    mockContext = createMockCommandContext();

    // 2. Directly set the property on the created mock context
    // 2. 作成したモックコンテキストのプロパティを直接設定する
    mockContext.session.stats.sessionStartTime = startTime;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await setLanguageAsync('en');
    if (originalRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntimeDir;
    }
    Storage.setRuntimeBaseDir(null);
    await rm(tempDir, { recursive: true, force: true });
  });

  function createUsageConfig(): Config {
    return {
      getSessionId: () => 'session-1',
      getProjectRoot: () => tempDir,
      getWorkingDir: () => tempDir,
    } as unknown as Config;
  }

  // 【補足】履歴系サブコマンド（daily/monthly/export）用に、2 件の API 応答の使用量を本物の
  // recordTokenUsageFromApiResponse() でディスク（一時ディレクトリ）に記録しておくヘルパー。
  // model-a（Gemini, 10:00）と model-b（Vertex AI, 11:00）の 2 件で、集計結果を検証できるようにする。
  // `first['event.timestamp']` はドットを含むプロパティ名なのでブラケット記法で設定している。
  async function seedUsage() {
    const config = createUsageConfig();
    const first = new ApiResponseEvent(
      'response-1',
      'model-a',
      100,
      'prompt-1',
      AuthType.USE_GEMINI,
      {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        cachedContentTokenCount: 5,
        thoughtsTokenCount: 2,
        totalTokenCount: 32,
      },
    );
    first['event.timestamp'] = '2025-07-14T10:00:00.000Z';
    const second = new ApiResponseEvent(
      'response-2',
      'model-b',
      200,
      'prompt-2',
      AuthType.USE_VERTEX_AI,
      {
        promptTokenCount: 7,
        candidatesTokenCount: 8,
        cachedContentTokenCount: 1,
        thoughtsTokenCount: 0,
        totalTokenCount: 15,
      },
    );
    second['event.timestamp'] = '2025-07-14T11:00:00.000Z';

    await recordTokenUsageFromApiResponse(config, first);
    await recordTokenUsageFromApiResponse(config, second);

    mockContext.services.config = config;
  }

  it('should open stats dialog when run with no subcommand in interactive mode', () => {
    if (!statsCommand.action) throw new Error('Command has no action');

    const result = statsCommand.action(mockContext, '') as {
      type: string;
      dialog: string;
    };

    expect(result).toEqual({ type: 'dialog', dialog: 'stats' });
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】対話モードのサブコマンドは、統計の中身を自分で作らず「MODEL_STATS などの種類だけを持つ
  // 履歴アイテム」を追加する。実際の表示は UI コンポーネント側がセッション統計を読んで描画する。
  it('should display model stats when using the "model" subcommand', () => {
    const modelSubCommand = statsCommand.subCommands?.find(
      (sc) => sc.name === 'model',
    );
    if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

    modelSubCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.MODEL_STATS,
      },
      expect.any(Number),
    );
  });

  it('should display tool stats when using the "tools" subcommand', () => {
    const toolsSubCommand = statsCommand.subCommands?.find(
      (sc) => sc.name === 'tools',
    );
    if (!toolsSubCommand?.action) throw new Error('Subcommand has no action');

    toolsSubCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.TOOL_STATS,
      },
      expect.any(Number),
    );
  });

  it('should display skill stats when using the "skills" subcommand', () => {
    const skillsSubCommand = statsCommand.subCommands?.find(
      (sc) => sc.name === 'skills',
    );
    if (!skillsSubCommand?.action) throw new Error('Subcommand has no action');

    skillsSubCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.SKILL_STATS,
      },
      expect.any(Number),
    );
  });

  // 【補足】非対話モード（`qwen -p` などの単発実行）では UI 部品で描画できないため、
  // 統計をテキストにして message アクションとして返す。addItem（履歴への追加）は呼ばない。
  describe('non-interactive mode', () => {
    let nonInteractiveContext: ReturnType<typeof createMockCommandContext>;

    beforeEach(() => {
      nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      nonInteractiveContext.session.stats.sessionStartTime = startTime;
    });

    it('should return text stats without calling addItem', async () => {
      if (!statsCommand.action) throw new Error('Command has no action');

      // The visible Prompts statistic reads userPromptCount, not the mint
      // counter (promptCount); distinct values pin that the right one renders.
      // 表示される Prompts の統計は userPromptCount を読むもので、採番用カウンター（promptCount）ではない。
      // 2 つに異なる値を入れておくことで、正しい方が表示されていることを固定して検証する。
      nonInteractiveContext.session.stats.userPromptCount = 7;
      nonInteractiveContext.session.stats.promptCount = 9;

      const result = (await statsCommand.action(nonInteractiveContext, '')) as {
        type: string;
        messageType: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('Session duration');
      expect(result.content).toContain('Prompts: 7');
      expect(nonInteractiveContext.ui.addItem).not.toHaveBeenCalled();
    });

    // 【補足】ストリーミング応答の生成速度メトリクスの表示を検証する。
    // TTFT（Time To First Token: 最初のトークンが届くまでの時間）と TPS（Tokens Per Second）を、
    // 直近のリクエスト（last）とセッション全体の平均の両方で表示する。
    it('includes live generation timing when a streamed response is available', async () => {
      if (!statsCommand.action) throw new Error('Command has no action');
      nonInteractiveContext.session.stats.metrics.generation = {
        timedRequests: 2,
        totalTtftMs: 300,
        totalGenerationDurationMs: 2000,
        totalThroughputOutputTokens: 92,
        totalTimedGenerationDurationMs: 2000,
        totalOutputSpeedTokens: 92,
        totalOutputSpeedDurationMs: 2300,
        last: {
          model: 'qwen3-coder',
          ttftMs: 250,
          generationDurationMs: 1250,
          outputTokens: 60,
        },
      };

      const result = (await statsCommand.action(nonInteractiveContext, '')) as {
        type: string;
        content: string;
      };

      expect(result.content).toContain('Generation Metrics');
      expect(result.content).toContain('Generation Metrics (Latest Request)');
      expect(result.content).toContain('Model: qwen3-coder');
      expect(result.content).toContain('TTFT: 250ms');
      expect(result.content).toContain('Generation Time: 1.3s');
      expect(result.content).toContain('Output (incl. Reasoning): 60');
      // TTFT counts: 60 tokens over 250 ms + 1250 ms, 92 over 300 + 2000 ms.
      // TPS の分母には TTFT も含める: 直近は 60 トークン ÷ (250 + 1250) ms、
      // セッション全体は 92 トークン ÷ (300 + 2000) ms で、どちらも 40.0 tok/s になる。
      // 平均 TTFT は 300 ms ÷ 2 リクエスト = 150 ms。
      expect(result.content).toContain('TPS: 40.0 tok/s');
      expect(result.content).toContain('Average TTFT: 150ms');
      expect(result.content).toContain('Session TPS: 40.0 tok/s');
    });

    it('should return skill stats in text mode', async () => {
      const skillsSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'skills',
      );
      if (!skillsSubCommand?.action)
        throw new Error('Subcommand has no action');
      nonInteractiveContext.session.stats.metrics.skills = {
        totalCalls: 3,
        totalSuccess: 2,
        totalFail: 1,
        byName: {
          review: { count: 2, success: 1, fail: 1 },
          testing: { count: 1, success: 1, fail: 0 },
        },
      };

      const result = (await skillsSubCommand.action(
        nonInteractiveContext,
        '',
      )) as {
        type: string;
        messageType: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('Skill calls: 3 (2 ok, 1 fail)');
      expect(result.content).toContain('review');
      expect(result.content).toContain('testing');
    });

    // 【補足】セッション開始時刻が無い場合でも例外にならず、経過時間 0s として表示する。
    // 型上は必須のプロパティに undefined を入れるため、Record 型へ二段キャストして代入している。
    it('should return info with zero duration if sessionStartTime is not available', async () => {
      if (!statsCommand.action) throw new Error('Command has no action');

      (
        nonInteractiveContext.session.stats as unknown as Record<
          string,
          unknown
        >
      )['sessionStartTime'] = undefined;

      const result = (await statsCommand.action(nonInteractiveContext, '')) as {
        type: string;
        messageType: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('Session duration: 0s');
    });

    it('stats model subcommand should return text in non-interactive mode', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const result = (await modelSubCommand.action(
        nonInteractiveContext,
        '',
      )) as { type: string; content: string };

      expect(result.type).toBe('message');
      expect(nonInteractiveContext.ui.addItem).not.toHaveBeenCalled();
    });

    it('stats tools subcommand should return text in non-interactive mode', async () => {
      const toolsSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'tools',
      );
      if (!toolsSubCommand?.action) throw new Error('Subcommand has no action');

      const result = (await toolsSubCommand.action(
        nonInteractiveContext,
        '',
      )) as { type: string; content: string };

      expect(result.type).toBe('message');
      expect(nonInteractiveContext.ui.addItem).not.toHaveBeenCalled();
    });

    // 【補足】ここから `/stats model` の推定コスト表示のテスト。料金は settings.json の
    // modelPricing（100 万トークンあたりの入力/出力単価）で設定し、未設定のモデルにはコスト行を出さない。
    // settings.merged は読み取り専用の型なので、Record 型にキャストしてテスト用の値を差し込んでいる。
    // ここでは 1M 入力 × $0.30 + 0.5M 出力 × $1.20 = $0.30 + $0.60 = $0.90。
    it('stats model shows cost when pricing is configured', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const contextWithPricing = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      // Set up settings with modelPricing
      // modelPricing を含む設定を用意する
      (
        contextWithPricing.services.settings as unknown as Record<
          string,
          unknown
        >
      )['merged'] = {
        modelPricing: {
          'test-model': {
            inputPerMillionTokens: 0.3,
            outputPerMillionTokens: 1.2,
          },
        },
      };
      // Set up model metrics
      // モデルごとの集計値を用意する
      contextWithPricing.session.stats.metrics.models = {
        'test-model': toModelMetrics({
          tokens: {
            prompt: 1_000_000,
            candidates: 500_000,
            cached: 0,
            total: 1_500_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 10,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
      };

      const result = (await modelSubCommand.action(contextWithPricing, '')) as {
        type: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.content).toContain('test-model');
      expect(result.content).toContain('prompt=1000000');
      expect(result.content).toContain('Estimated cost: $0.9000');
    });

    it('stats model does not show cost when pricing is not configured', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const contextWithoutPricing = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      // Set up model metrics without pricing
      // 料金設定なしでモデルの集計値だけを用意する
      contextWithoutPricing.session.stats.metrics.models = {
        'test-model': toModelMetrics({
          tokens: {
            prompt: 1_000_000,
            candidates: 500_000,
            cached: 0,
            total: 1_500_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 10,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
      };

      const result = (await modelSubCommand.action(
        contextWithoutPricing,
        '',
      )) as { type: string; content: string };

      expect(result.type).toBe('message');
      expect(result.content).toContain('test-model');
      expect(result.content).not.toContain('Estimated cost');
    });

    it('stats model shows cost per model when multiple models have pricing', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const context = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      // Set up settings with multiple model pricing
      // 複数モデルの料金を含む設定を用意する
      (context.services.settings as unknown as Record<string, unknown>)[
        'merged'
      ] = {
        modelPricing: {
          'model-a': {
            inputPerMillionTokens: 0.5,
            outputPerMillionTokens: 1.5,
          },
          'model-b': {
            inputPerMillionTokens: 0.1,
            outputPerMillionTokens: 0.5,
          },
        },
      };
      // Set up multiple model metrics
      // 複数モデルの集計値を用意する
      context.session.stats.metrics.models = {
        'model-a': toModelMetrics({
          tokens: {
            prompt: 2_000_000,
            candidates: 1_000_000,
            cached: 0,
            total: 3_000_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 20,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
        'model-b': toModelMetrics({
          tokens: {
            prompt: 500_000,
            candidates: 200_000,
            cached: 0,
            total: 700_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 5,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
      };

      const result = (await modelSubCommand.action(context, '')) as {
        type: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.content).toContain('model-a');
      expect(result.content).toContain('model-b');
      // model-a: 2M * $0.50 + 1M * $1.50 = $1.00 + $1.50 = $2.50
      // model-b: 500K * $0.10 + 200K * $0.50 = $0.05 + $0.10 = $0.15
      // （計算式は上記のとおり: トークン数 × 100 万トークンあたり単価。モデルごとに別々の行で表示される）
      expect(result.content).toContain('Estimated cost: $2.5000');
      expect(result.content).toContain('Estimated cost: $0.1500');
    });

    // 【補足】不具合 #15444 の回帰テスト。OpenAI 互換 API の使用量では、推論（reasoning）トークンが
    // 既に出力（candidates）に含まれている。そこへ thoughts を足すと二重計上になるため、
    // 課金対象の出力は「total − prompt」（= 250,000 − 100,000 = 150,000）で数える。
    it('stats model bills total - prompt for OpenAI-shaped usage (#15444)', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const context = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      (context.services.settings as unknown as Record<string, unknown>)[
        'merged'
      ] = {
        // Output at $1/M makes the printed figure exactly output / 1M.
        // 出力単価を $1/100 万トークンにすると、表示額がちょうど「出力トークン数 ÷ 100 万」になる。
        modelPricing: {
          'qwen3-max-001': { outputPerMillionTokens: 1 },
        },
      };
      // Reasoning already sits inside `candidates`, so summing `thoughts` on
      // top of it would print $0.2700 instead of the provider's $0.1500.
      // 推論トークンは既に `candidates` の中に含まれているので、その上に `thoughts` を足すと、
      // プロバイダーの請求額 $0.1500 ではなく $0.2700 と表示されてしまう。
      context.session.stats.metrics.models = {
        'qwen3-max-001': toModelMetrics({
          tokens: {
            prompt: 100_000,
            candidates: 150_000,
            cached: 0,
            total: 250_000,
            thoughts: 120_000,
          },
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 0 },
        }),
      };

      const result = (await modelSubCommand.action(context, '')) as {
        type: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.content).toContain('Estimated cost: $0.1500');
      expect(result.content).not.toContain('$0.2700');
    });

    // 【補足】プロバイダーが課金対象の出力トークン数を明示的に返している場合
    // （billableOutputTokens: 信頼できる＝authoritative な値）は、推計よりそちらを優先する。
    // 0 の場合も「値なし」と扱わず 0 として使うことを、0 と 180,000 の 2 パターンで確認する。
    it.each([0, 180_000])(
      'stats model prefers authoritative output %i',
      async (output) => {
        const modelSubCommand = statsCommand.subCommands?.find(
          (sc) => sc.name === 'model',
        );
        if (!modelSubCommand?.action)
          throw new Error('Subcommand has no action');
        const context = createMockCommandContext({
          executionMode: 'non_interactive',
        });
        (context.services.settings as unknown as Record<string, unknown>)[
          'merged'
        ] = {
          modelPricing: { model: { outputPerMillionTokens: 1 } },
        };
        context.session.stats.metrics.models = {
          model: toModelMetrics({
            api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 0 },
            tokens: {
              prompt: 120_000,
              candidates: 60_000,
              thoughts: 120_000,
              cached: 0,
              total: 270_000,
            },
          }),
        };
        context.session.stats.metrics.billableOutputTokens = {
          model: { total: output, bySource: { main: output } },
        };
        const result = (await modelSubCommand.action(context, '')) as {
          content: string;
        };
        expect(result.content).toContain(
          `Estimated cost: $${(output / 1_000_000).toFixed(4)}`,
        );
      },
    );

    it('stats model bills each source bucket, not the model aggregate (#15444)', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const context = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      (context.services.settings as unknown as Record<string, unknown>)[
        'merged'
      ] = {
        modelPricing: { 'qwen3-max-001': { outputPerMillionTokens: 1 } },
      };
      // The clamp is per record, so it is not additive over bySource:
      // `researcher` cached its whole prompt, its derived 52_000 lands above
      // its band [10_000, 12_000] and falls back to 12_000, while the same
      // tokens summed into the aggregate give an in-band 202_000.
      // 範囲への切り詰め（clamp）はレコード単位なので、bySource（呼び出し元別）の合計とは一致しない:
      // `researcher` はプロンプト全体がキャッシュされており、導出値（total − prompt = 52_000）が
      // 許容範囲 [10_000, 12_000]（candidates 〜 candidates + thoughts）を超えるため 12_000 に戻される。
      // 一方、同じトークンをモデル全体の合計で計算すると、範囲内の 202_000 になってしまう。
      // 【補足】つまりコストは呼び出し元ごとに計算してから足し合わせる必要がある、という検証。
      const api = { totalRequests: 1, totalErrors: 0, totalLatencyMs: 0 };
      context.session.stats.metrics.models = {
        'qwen3-max-001': {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 0 },
          tokens: {
            prompt: 100_000,
            candidates: 160_000,
            cached: 40_000,
            total: 302_000,
            thoughts: 122_000,
          },
          bySource: {
            [MAIN_SOURCE]: {
              api,
              tokens: {
                prompt: 100_000,
                candidates: 150_000,
                cached: 0,
                total: 250_000,
                thoughts: 120_000,
              },
            },
            researcher: {
              api,
              tokens: {
                prompt: 0,
                candidates: 10_000,
                cached: 40_000,
                total: 52_000,
                thoughts: 2_000,
              },
            },
          },
        },
      };

      const result = (await modelSubCommand.action(context, '')) as {
        type: string;
        content: string;
      };

      // 150_000 + 12_000. The aggregate would print $0.2020.
      // メイン 150_000 + researcher 12_000 = 162_000 → $0.1620。合計値で計算すると $0.2020 になってしまう。
      expect(result.content).toContain('Estimated cost: $0.1620');
      expect(result.content).not.toContain('$0.2020');
    });

    it('stats model shows cost only for models with pricing', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const context = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      // Only model-a has pricing
      // 料金設定があるのは model-a だけ
      (context.services.settings as unknown as Record<string, unknown>)[
        'merged'
      ] = {
        modelPricing: {
          'model-a': {
            inputPerMillionTokens: 0.3,
            outputPerMillionTokens: 1.2,
          },
          // model-b has no pricing
          // model-b には料金設定がない
        },
      };
      context.session.stats.metrics.models = {
        'model-a': toModelMetrics({
          tokens: {
            prompt: 1_000_000,
            candidates: 1_000_000,
            cached: 0,
            total: 2_000_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 10,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
        'model-b': toModelMetrics({
          tokens: {
            prompt: 1_000_000,
            candidates: 1_000_000,
            cached: 0,
            total: 2_000_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 10,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
      };

      const result = (await modelSubCommand.action(context, '')) as {
        type: string;
        content: string;
      };

      expect(result.type).toBe('message');
      // model-a has pricing
      // model-a は料金設定あり
      expect(result.content).toContain('model-a');
      // model-b has no pricing
      // model-b は料金設定なし（モデル名は表示されるがコスト行は出ない）
      expect(result.content).toContain('model-b');
      // Count occurrences of "Estimated cost"
      // "Estimated cost" の出現回数を数える（model-a の 1 回だけのはず）
      const costMatches = result.content.match(/Estimated cost/g);
      expect(costMatches).toBeTruthy();
      expect(costMatches!.length).toBe(1);
    });

    it('stats model handles zero tokens with pricing', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const context = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      (context.services.settings as unknown as Record<string, unknown>)[
        'merged'
      ] = {
        modelPricing: {
          'test-model': {
            inputPerMillionTokens: 0.3,
            outputPerMillionTokens: 1.2,
          },
        },
      };
      context.session.stats.metrics.models = {
        'test-model': toModelMetrics({
          tokens: {
            prompt: 0,
            candidates: 0,
            cached: 0,
            total: 0,
            thoughts: 0,
          },
          api: {
            totalRequests: 0,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
      };

      const result = (await modelSubCommand.action(context, '')) as {
        type: string;
        content: string;
      };

      expect(result.type).toBe('message');
      expect(result.content).toContain('test-model');
      // Zero tokens mean zero cost, so no cost line should appear
      // トークン 0 ならコストも 0 なので、コスト行は表示されないはず
      expect(result.content).not.toContain('Estimated cost');
    });

    it('stats model handles partial pricing (input only)', async () => {
      const modelSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'model',
      );
      if (!modelSubCommand?.action) throw new Error('Subcommand has no action');

      const context = createMockCommandContext({
        executionMode: 'non_interactive',
      });
      (context.services.settings as unknown as Record<string, unknown>)[
        'merged'
      ] = {
        modelPricing: {
          'test-model': {
            inputPerMillionTokens: 0.3,
            // No output pricing
            // 出力の単価は未設定（入力分だけ課金計算される）
          },
        },
      };
      context.session.stats.metrics.models = {
        'test-model': toModelMetrics({
          tokens: {
            prompt: 1_000_000,
            candidates: 1_000_000,
            cached: 0,
            total: 2_000_000,
            thoughts: 0,
          },
          api: {
            totalRequests: 10,
            totalErrors: 0,
            totalLatencyMs: 0,
          },
        }),
      };

      const result = (await modelSubCommand.action(context, '')) as {
        type: string;
        content: string;
      };

      expect(result.type).toBe('message');
      // 1M input tokens * $0.30/M = $0.30
      // 入力 100 万トークン × $0.30/100 万 = $0.30
      expect(result.content).toContain('Estimated cost: $0.3000');
    });
  });

  // 【補足】ディスクに永続化されたトークン使用量（月ごとのファイル）を扱うサブコマンドのテスト。
  // seedUsage() で 2 件（合計 47 トークン = 32 + 15、キャッシュ 6 = 5 + 1）を記録してから実行する。
  //   - daily / monthly: 日・月単位の集計をモデル別・認証方式別・呼び出し元別に表示
  //   - export: 集計を CSV / JSON ファイルに書き出す
  // export のテストの多くはセキュリティ（作業ディレクトリ外・シンボリックリンク・ハードリンク・
  // Windows の代替データストリームへの書き込み防止）と、一時ファイル経由の安全な書き込みの検証。
  describe('historical token usage subcommands', () => {
    // 【補足】日次集計の表示内容を確認する。合計・キャッシュ（入力に含まれる分）・モデル別・
    // 認証方式別（vertex-ai）・呼び出し元別（main）が並び、生成速度（TTFT/TPS）は別の指標で
    // 扱う旨の注記が出る。
    it('stats daily returns persisted token usage in non-interactive mode', async () => {
      await seedUsage();
      const dailySubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'daily',
      );
      if (!dailySubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await dailySubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        '2025-07-14',
      )) as { type: string; messageType: string; content: string };

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('Daily token usage for 2025-07-14');
      expect(result.content).toContain('Total: 47 tokens');
      expect(result.content).toContain('Cached (included in Input): 6');
      expect(result.content).toContain('model-a: 32 tokens');
      expect(result.content).toContain('model-b: 15 tokens');
      expect(result.content).toContain('vertex-ai: 15 tokens');
      expect(result.content).toContain('main: 47 tokens');
      expect(result.content).not.toContain('API response duration only');
      expect(result.content).toContain('TTFT/TPS');
    });

    it('stats monthly writes persisted token usage to the interactive history', async () => {
      await seedUsage();
      const monthlySubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'monthly',
      );
      if (!monthlySubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      await monthlySubCommand.action(mockContext, '2025-07');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: expect.stringContaining('Monthly token usage for 2025-07'),
        },
        expect.any(Number),
      );
    });

    // 【補足】使用量ファイルの位置に同名のディレクトリを置いて読み込みを失敗させ、
    // 「0 トークン」と誤って表示せずにエラーとして報告することを確認する。
    it('stats daily surfaces usage file read failures', async () => {
      await seedUsage();
      const dailySubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'daily',
      );
      if (!dailySubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const usageFile = getTokenUsageFilePath('2025-07');
      await rm(usageFile, { force: true });
      await mkdir(usageFile);

      const result = (await dailySubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        '2025-07-14',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain('Failed to load token usage stats');
      expect(result.content).not.toContain('Total: 0 tokens');
    });

    // 【補足】--output を省略すると、作業ディレクトリに既定名（qwen-token-usage-month-2025-07.csv）で
    // CSV を書く。ヘッダー行と合計行（2 リクエスト・入力 17・出力 28・キャッシュ 6・思考 2・
    // 合計 47・API 時間 300ms）の内容まで確認する。
    it('stats export writes CSV with a default filename', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --format csv',
      )) as { type: string; messageType: string; content: string };

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
      expect(result.content).toContain(
        'Token usage exported to CSV: qwen-token-usage-month-2025-07.csv',
      );
      const csv = await readFile(
        path.join(tempDir, 'qwen-token-usage-month-2025-07.csv'),
        'utf-8',
      );
      expect(csv).toContain(
        'period,value,group_type,group_key,model,auth_type,source,requests,input_tokens,output_tokens,cached_tokens,thoughts_tokens,total_tokens,api_duration_ms',
      );
      expect(csv).toContain('month,2025-07,total,total,,,,2,17,28,6,2,47,300');
    });

    // 【補足】対話モードでは結果を返り値ではなく addItem で履歴に追加する（返り値は undefined）。
    // 成功時は INFO、作業ディレクトリ外への出力指定などの失敗時は ERROR の履歴アイテムになる。
    it('stats export adds interactive info and error messages', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const infoResult = await exportSubCommand.action(
        mockContext,
        'monthly 2025-07 --format csv',
      );

      expect(infoResult).toBeUndefined();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: expect.stringContaining('Token usage exported to CSV'),
        },
        expect.any(Number),
      );

      const errorContext = createMockCommandContext({
        services: { config: mockContext.services.config },
      });
      const errorResult = await exportSubCommand.action(
        errorContext,
        'monthly 2025-07 --output ../outside.csv',
      );

      expect(errorResult).toBeUndefined();
      expect(errorContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: expect.stringContaining('within the project working directory'),
        },
        expect.any(Number),
      );
    });

    // 【補足】JSON 形式・出力先指定（サブディレクトリは自動作成）の検証。以下 2 つは同じ機能を
    // `--format=json` の等号形式や `-f` / `-o` の短縮形でも受け付けることを確認する。
    it('stats export writes JSON to an explicit output path', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'daily 2025-07-14 --format json --output usage/day.json',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      expect(result.content).toContain('usage');
      const json = JSON.parse(
        await readFile(path.join(tempDir, 'usage', 'day.json'), 'utf-8'),
      ) as {
        totals: { totalTokens: number };
        byModel: Array<{ key: string }>;
        coordination?: unknown;
      };
      expect(json.totals.totalTokens).toBe(47);
      expect(json.coordination).toBeUndefined();
      expect(json.byModel.map((group) => group.key)).toEqual([
        'model-a',
        'model-b',
      ]);
    });

    it('stats export accepts equals syntax for format and output', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'daily 2025-07-14 --format=json --output=usage/day-equals.json',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      const json = JSON.parse(
        await readFile(path.join(tempDir, 'usage', 'day-equals.json'), 'utf-8'),
      ) as { totals: { totalTokens: number } };
      expect(json.totals.totalTokens).toBe(47);
    });

    it('stats export accepts short format and output flags', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 -f csv -o usage/month-short.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      await expect(
        readFile(path.join(tempDir, 'usage', 'month-short.csv'), 'utf-8'),
      ).resolves.toContain('month,2025-07,total,total');
    });

    // 【補足】引数の解析でバックスラッシュをエスケープ文字として消費しないこと。Windows では
    // `usage\month.csv` は usage フォルダ内のファイルになり、Linux/macOS ではバックスラッシュを
    // 含む 1 つのファイル名になる。どちらの OS でも入力どおりのパスに書かれることを確認する。
    it('stats export preserves Windows-style backslashes in output paths', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output usage\\month.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      const expectedPath =
        process.platform === 'win32'
          ? path.join(tempDir, 'usage', 'month.csv')
          : path.join(tempDir, 'usage\\month.csv');
      const csv = await readFile(expectedPath, 'utf-8');
      expect(csv).toContain('month,2025-07,total,total');
    });

    it('stats export preserves quoted Windows-style backslashes in output paths', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output "usage\\\\quoted month.csv"',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      const expectedPath =
        process.platform === 'win32'
          ? path.join(tempDir, 'usage', 'quoted month.csv')
          : path.join(tempDir, 'usage\\\\quoted month.csv');
      const csv = await readFile(expectedPath, 'utf-8');
      expect(csv).toContain('month,2025-07,total,total');
    });

    // 【補足】ここから出力先の安全性チェック。`../outside.csv` のように作業ディレクトリの外を
    // 指すパスは拒否する（パストラバーサル: 任意の場所のファイルを上書きされる攻撃の防止）。
    it('stats export rejects paths outside the working directory', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output ../outside.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain('within the project working directory');
    });

    // 【補足】作業ディレクトリ内に「外部ディレクトリへのシンボリックリンク」を置き、その中への
    // 書き込みを拒否することを確認する。見かけのパスではなく実体のパス（realpath）で判定する必要がある。
    // Windows ではディレクトリのリンクにジャンクション（junction）を使う。
    it('stats export rejects symlinked directories that resolve outside the working directory', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const outsideDir = await mkdtemp(
        path.join(tmpdir(), 'qwen-stats-outside-'),
      );
      try {
        const linkPath = path.join(tempDir, 'linked-outside');
        await symlink(
          outsideDir,
          linkPath,
          process.platform === 'win32' ? 'junction' : 'dir',
        );

        const result = (await exportSubCommand.action(
          createMockCommandContext({
            executionMode: 'non_interactive',
            services: { config: mockContext.services.config },
          }),
          `monthly 2025-07 --output ${path.join('linked-outside', 'usage.csv')}`,
        )) as { type: string; messageType: string; content: string };

        expect(result.messageType).toBe('error');
        expect(result.content).toContain(
          'within the project working directory',
        );
        await expect(
          access(path.join(outsideDir, 'usage.csv')),
        ).rejects.toThrow();
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】出力ファイル自体が外部ファイルへのシンボリックリンクの場合も、書き込む前に拒否し、
    // リンク先の内容が変わらないことを確認する。シンボリックリンク作成に権限が必要な環境
    // （Windows の EPERM）ではテストを実質スキップする。
    it('stats export rejects symlinked output files before writing', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const outsideDir = await mkdtemp(
        path.join(tmpdir(), 'qwen-stats-outside-'),
      );
      try {
        const outsideFile = path.join(outsideDir, 'usage.csv');
        await writeFile(outsideFile, 'outside-original', 'utf-8');

        try {
          await symlink(outsideFile, path.join(tempDir, 'linked-file.csv'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EPERM') {
            return;
          }
          throw error;
        }

        const result = (await exportSubCommand.action(
          createMockCommandContext({
            executionMode: 'non_interactive',
            services: { config: mockContext.services.config },
          }),
          'monthly 2025-07 --output linked-file.csv',
        )) as { type: string; messageType: string; content: string };

        expect(result.messageType).toBe('error');
        expect(result.content).toContain(
          'within the project working directory',
        );
        await expect(readFile(outsideFile, 'utf-8')).resolves.toBe(
          'outside-original',
        );
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('stats export writes through the real output directory after validation', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output nested/real.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      await expect(
        readFile(path.join(tempDir, 'nested', 'real.csv'), 'utf-8'),
      ).resolves.toContain('month,2025-07,total,total');
    });

    // 【補足】ハードリンクは実体（inode）を共有するので、既存ファイルをその場で上書きすると
    // 外部の同じ実体まで書き換わってしまう。export は一時ファイルに書いてから rename で置き換えるため、
    // 作業ディレクトリ側のファイルだけが新しい内容になり、外部ファイルは元のまま残ることを確認する。
    it('stats export replaces existing hardlinks without mutating the linked outside file', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const outsideDir = await mkdtemp(
        path.join(tmpdir(), 'qwen-stats-outside-'),
      );
      try {
        const outsideFile = path.join(outsideDir, 'usage.csv');
        const hardlinkPath = path.join(tempDir, 'hardlink.csv');
        await writeFile(outsideFile, 'outside-original', 'utf-8');
        await link(outsideFile, hardlinkPath);

        const result = (await exportSubCommand.action(
          createMockCommandContext({
            executionMode: 'non_interactive',
            services: { config: mockContext.services.config },
          }),
          'monthly 2025-07 --output hardlink.csv',
        )) as { type: string; messageType: string; content: string };

        expect(result.messageType).toBe('info');
        await expect(readFile(outsideFile, 'utf-8')).resolves.toBe(
          'outside-original',
        );
        await expect(readFile(hardlinkPath, 'utf-8')).resolves.toContain(
          'month,2025-07,total,total',
        );
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】rename を「本物の rename の直後にファイルを消す」実装に 1 回だけ差し替え、
    // 書き込み後の存在確認で失敗を検出してエラーを報告することを確認する（成功と誤報告しない）。
    it('stats export reports a missing final target after rename', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const { rename: realRename } =
        await vi.importActual<typeof import('node:fs/promises')>(
          'node:fs/promises',
        );
      fsPromisesMock.rename.mockImplementationOnce(async (oldPath, newPath) => {
        await realRename(oldPath, newPath);
        await rm(newPath, { force: true });
      });

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output missing-after-rename.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain('Export target does not exist:');
      expect(result.content).toContain('missing-after-rename.csv');
    });

    // 【補足】一時ファイルは排他作成（既に存在すれば EEXIST で失敗）で開く。名前が衝突したら
    // 別の名前で再試行し、2 回目で成功すること。次のテストでは毎回衝突させ、10 回で諦めて
    // エラーを返すこと（無限ループにならないこと）を確認する。
    it('stats export retries temporary file name collisions', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }
      fsPromisesMock.open.mockClear();
      fsPromisesMock.open.mockRejectedValueOnce(
        Object.assign(new Error('exists'), { code: 'EEXIST' }),
      );

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output retry.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('info');
      expect(fsPromisesMock.open).toHaveBeenCalledTimes(2);
      await expect(
        readFile(path.join(tempDir, 'retry.csv'), 'utf-8'),
      ).resolves.toContain('month,2025-07,total,total');
    });

    it('stats export reports temporary file collision exhaustion', async () => {
      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }
      fsPromisesMock.open.mockClear();
      fsPromisesMock.open.mockRejectedValue(
        Object.assign(new Error('exists'), { code: 'EEXIST' }),
      );

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output exhausted.csv',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain(
        'Could not create a temporary export file.',
      );
      expect(fsPromisesMock.open).toHaveBeenCalledTimes(10);
    });

    // 【補足】Windows（NTFS）では `usage.csv:stream` という名前で、ファイルの「代替データストリーム」
    // （ADS: ファイルに付随する隠れたデータ領域）に書き込めてしまう。これを拒否することを確認する。
    // Windows 以外では意味がないので早期 return している。
    it('stats export rejects Windows alternate data stream output paths', async () => {
      if (process.platform !== 'win32') {
        return;
      }

      await seedUsage();
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output usage.csv:stream',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain('within the project working directory');
      await expect(access(path.join(tempDir, 'usage.csv'))).rejects.toThrow();
    });

    // 【補足】以下 3 つは引数解析のエラー報告: 未対応の形式（xml）、余分な位置引数
    // （引用符内の二重バックスラッシュもそのまま表示される）、閉じられていない引用符。
    it('stats export reports invalid arguments', async () => {
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --format xml',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain(
        'Expected --format csv or --format json',
      );
    });

    it('stats export preserves doubled backslashes inside quoted arguments', async () => {
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 out.csv "usage\\\\extra.csv"',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain(
        'Unexpected argument: usage\\\\extra.csv',
      );
    });

    it('stats export reports unclosed quotes', async () => {
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      const result = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --format "json',
      )) as { type: string; messageType: string; content: string };

      expect(result.messageType).toBe('error');
      expect(result.content).toContain('Unclosed quote in arguments');
    });

    // 【補足】UI 言語を中国語にしたとき、サブコマンドの説明文・集計表示・エラーメッセージが
    // 翻訳されることを確認する（言語は afterEach で英語に戻される）。
    it('uses locale translations for historical token usage output', async () => {
      await seedUsage();
      await setLanguageAsync('zh');
      const dailySubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'daily',
      );
      const exportSubCommand = statsCommand.subCommands?.find(
        (sc) => sc.name === 'export',
      );
      if (!dailySubCommand?.action || !exportSubCommand?.action) {
        throw new Error('Subcommand has no action');
      }

      expect(dailySubCommand.description).toBe('显示每日 token 使用统计信息');
      expect(exportSubCommand.description).toBe(
        '将 token 使用统计信息导出为 CSV 或 JSON',
      );

      const dailyResult = (await dailySubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        '2025-07-14',
      )) as { type: string; messageType: string; content: string };

      expect(dailyResult.content).toContain('2025-07-14 的每日 token 使用情况');
      expect(dailyResult.content).toContain('总计：47 个 token');
      expect(dailyResult.content).toContain('model-a：32 个 token（1 个请求）');
      expect(dailyResult.content).toContain('缓存（已包含在输入中）：6');
      expect(dailyResult.content).toContain('按来源：');
      expect(dailyResult.content).toContain(
        '生成耗时（TTFT/TPS）归属于生成指标',
      );

      const exportResult = (await exportSubCommand.action(
        createMockCommandContext({
          executionMode: 'non_interactive',
          services: { config: mockContext.services.config },
        }),
        'monthly 2025-07 --output ../outside.csv',
      )) as { type: string; messageType: string; content: string };

      expect(exportResult.messageType).toBe('error');
      expect(exportResult.content).toContain(
        'Token 使用导出路径必须位于项目工作目录内',
      );
    });
  });
});
