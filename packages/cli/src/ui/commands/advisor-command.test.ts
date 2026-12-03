/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import { advisorCommand } from './advisor-command.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { CommandKind } from './types.js';
import { MessageType } from '../types.js';
// 【補足】このファイルの役割: `/advisor` スラッシュコマンド（advisor-command.ts）のテスト。
// /advisor には 2 つの機能がある:
//   1. Advisor（助言役）モデルの設定: `/advisor <model-id>` で設定・永続化、`/advisor off` で無効化、
//      引数なしならモデル選択ダイアログを開く（非対話モードでは現在の設定と使用回数を表示）。
//   2. `/advisor review [focus]`: ここまでの会話を別モデルにフォーク（複製）して渡し、
//      判定（verdict）・リスク・検証不足・推奨の 4 項目を JSON で返させ、Markdown に整形して表示する。
// LLM 呼び出し（runForkedAgent）と会話履歴からのパラメーター構築（buildBtwCacheSafeParams）は
// モックにして、渡す引数・表示内容・エラー/中断時の挙動を検証する。
// 【補足】Advisor モデルが設定済みモデルの中に存在するかを確認する関数のモック（設定系テストで戻り値を切り替える）。
const mockCheckAvailability = vi.hoisted(() => vi.fn());

// 【補足】設定スコープ（保存先）の列挙はユーザースコープだけあれば十分なので簡易版にする。
vi.mock('../../config/settings.js', () => ({
  SettingScope: { User: 'User' },
}));

// 【補足】Advisor モデル判定のモック。画像専用モデルは Advisor に使えない（isAdvisorModelEligible が false）。
vi.mock('../../config/advisor-model.js', () => ({
  checkAdvisorModelAvailability: mockCheckAvailability,
  isAdvisorModelEligible: (model: { imageOnly?: boolean }) => !model.imageOnly,
}));

// 【補足】翻訳関数 t() を、キーをそのまま返し {{param}} だけ置換する簡易版にする（期待値を英語で書ける）。
vi.mock('../../i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (params) {
      return Object.entries(params).reduce(
        (str, [k, v]) => str.replace(`{{${k}}}`, v),
        key,
      );
    }
    return key;
  },
}));

// 【補足】runForkedAgent はメイン会話を複製した別エージェントで 1 回だけ LLM を呼ぶ関数（コア側）。
// buildBtwCacheSafeParams は、その呼び出しに渡す「キャッシュを効かせられるパラメーター」
// （生成設定・会話履歴・モデル）を作る関数で、/btw と共通。どちらもモック化する。
const mockRunForkedAgent = vi.hoisted(() => vi.fn());
const mockBuildBtwCacheSafeParams = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    generationConfig: {},
    history: [{ role: 'user', parts: [{ text: 'hello' }] }],
    model: 'test-model',
    version: 0,
  }),
);

// 【補足】コアパッケージ全体をこの 3 つのエクスポートだけに差し替える（importOriginal を使わない完全置換）。
vi.mock('@qwen-code/qwen-code-core', () => ({
  BTW_MAX_INPUT_LENGTH: 4096,
  runForkedAgent: mockRunForkedAgent,
  buildBtwCacheSafeParams: mockBuildBtwCacheSafeParams,
}));

// 【補足】Advisor が返す構造化出力（JSON）の正常例と、それを模した runForkedAgent の戻り値を作るヘルパー。
const ADVISOR_REVIEW = {
  verdict: 'Sound.',
  risks: 'None found.',
  missingEvidence: 'None.',
  recommendation: 'Proceed.',
};

const advisorResult = (model = 'test-model') => ({
  text: JSON.stringify(ADVISOR_REVIEW),
  jsonResult: ADVISOR_REVIEW,
  model,
  usage: { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 },
});

// 【補足】上の JSON がユーザー向けに整形された結果（見出し付きの Markdown）の期待値。
const ADVISOR_MARKDOWN = [
  '## Verdict',
  ADVISOR_REVIEW.verdict,
  '## Risks',
  ADVISOR_REVIEW.risks,
  '## Missing evidence',
  ADVISOR_REVIEW.missingEvidence,
  '## Recommendation',
  ADVISOR_REVIEW.recommendation,
].join('\n\n');

describe('advisorCommand', () => {
  let mockContext: CommandContext;
  // 【補足】setAdvisorModel（実行時の Advisor 設定）と setValue（設定ファイルへの保存）の呼び出しを検証するモック。
  const setAdvisorModel = vi.fn();
  const setValue = vi.fn();

  // 【補足】Config のモック。会話履歴は user メッセージ 1 件、Advisor モデルは未設定、
  // 使用回数 0・上限 0、設定済みモデルとして通常モデルと画像専用モデルを持つ。必要に応じて上書きできる。
  const createConfig = (overrides: Record<string, unknown> = {}) => ({
    getLlmClient: () => ({
      getHistoryForForkWindow: () => [
        { role: 'user', parts: [{ text: 'hello' }] },
      ],
    }),
    getModel: () => 'test-model',
    getSessionId: () => 'test-session-id',
    getApprovalMode: () => 'default',
    getAdvisorModel: () => undefined,
    getAdvisorUseCount: () => 0,
    getAdvisorMaxUses: () => 0,
    getAllConfiguredModels: () => [
      { id: 'advisor-model' },
      { id: 'image-model', imageOnly: true },
    ],
    setAdvisorModel,
    ...overrides,
  });

  // 【補足】各テストの前にモックの状態をリセットし、既定値（Advisor モデルは利用可能など）を入れ直す。
  beforeEach(() => {
    vi.clearAllMocks();
    mockBuildBtwCacheSafeParams.mockReturnValue({
      generationConfig: {},
      history: [{ role: 'user', parts: [{ text: 'hello' }] }],
      model: 'test-model',
      version: 0,
    });
    setAdvisorModel.mockResolvedValue(undefined);
    mockCheckAvailability.mockReturnValue({
      available: true,
      availableModelIds: ['advisor-model'],
    });
    mockContext = createMockCommandContext({
      services: {
        config: createConfig(),
        settings: { setValue },
      },
    });
  });

  // 【補足】非対話モードで引数なしの場合はダイアログを出せないので、設定中の Advisor モデルと
  // このセッションでの使用回数 / 上限をテキストで返すこと。
  it('reports the configured model and session budget without a picker', async () => {
    mockContext.executionMode = 'non_interactive';
    mockContext.services.config = createConfig({
      getAdvisorModel: () => 'advisor-model',
      getAdvisorUseCount: () => 1,
      getAdvisorMaxUses: () => 2,
    }) as unknown as Config;
    const result = await advisorCommand.action!(mockContext, '');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('Session calls: 1 / 2'),
    });
    expect(result).toMatchObject({
      content: expect.stringContaining('Advisor: advisor-model'),
    });
  });

  // 【補足】コマンド名・種別・引数ヒント・対応モード（3 モードすべて）の確認。
  it('should have correct metadata', () => {
    expect(advisorCommand.name).toBe('advisor');
    expect(advisorCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(advisorCommand.description).toBeTruthy();
    expect(advisorCommand.argumentHint).toBe('[<model-id>|off|review [focus]]');
    expect(advisorCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // 【補足】対話モードで引数なしならモデル選択ダイアログを開く。
  it('opens the model picker when no argument is provided', async () => {
    await expect(advisorCommand.action!(mockContext, '')).resolves.toEqual({
      type: 'dialog',
      dialog: 'advisor-model',
    });
  });

  // 【補足】モデル ID を指定すると、存在確認 → 実行時設定（setAdvisorModel）→ ユーザー設定への保存が行われる。
  it('persists and enables a configured model', async () => {
    await expect(
      advisorCommand.action!(mockContext, 'advisor-model'),
    ).resolves.toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Advisor set to advisor-model',
    });
    expect(mockCheckAvailability).toHaveBeenCalledWith(
      expect.anything(),
      'advisor-model',
    );
    expect(setValue).toHaveBeenCalledWith(
      'User',
      'advisorModel',
      'advisor-model',
    );
    expect(setAdvisorModel).toHaveBeenCalledWith('advisor-model');
  });

  // 【補足】'off' では存在確認をせず、設定を空文字で保存し、実行時の Advisor ツールを外す（undefined）。
  it('persists off and removes the runtime tool', async () => {
    await expect(advisorCommand.action!(mockContext, 'off')).resolves.toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Advisor disabled',
    });
    expect(mockCheckAvailability).not.toHaveBeenCalled();
    expect(setValue).toHaveBeenCalledWith('User', 'advisorModel', '');
    expect(setAdvisorModel).toHaveBeenCalledWith(undefined);
  });

  // 【補足】設定されていないモデル ID はエラーにし、設定は一切変更しないこと。
  it('rejects an unavailable model without changing settings', async () => {
    mockCheckAvailability.mockReturnValue({
      available: false,
      availableModelIds: ['advisor-model'],
    });

    const result = await advisorCommand.action!(mockContext, 'missing-model');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Advisor model 'missing-model' is not configured.",
      ),
    });
    expect(setValue).not.toHaveBeenCalled();
    expect(setAdvisorModel).not.toHaveBeenCalled();
  });

  // 【補足】setAdvisorModel が false を返した（Advisor ツールが無効化されている）場合は保存しない。
  it('does not persist a model when the Advisor tool is disabled', async () => {
    setAdvisorModel.mockResolvedValueOnce(false);

    const result = await advisorCommand.action!(mockContext, 'advisor-model');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】review の focus（重点的に見てほしい点）が最大長 4096 文字を超えるとエラーになる。
  it('should return error when focus exceeds max length', async () => {
    const result = await advisorCommand.action!(
      mockContext,
      `review ${'x'.repeat(4097)}`,
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      // The identity t() mock substitutes {{max}}, so pin the fully
      // interpolated text: a mismatched parameter name at the call site
      // would otherwise leave the raw '{{max}}' token invisible here.
      // 恒等関数的な t() のモックは {{max}} を置換するので、補間後の完全な文字列で固定している。
      // そうしないと、呼び出し側でパラメーター名を間違えたとき、生の '{{max}}' が残っても気づけない。
      content: 'Focus too long (max 4096 chars)',
    });
  });

  // 【補足】ちょうど最大長ならエラーにならず、レビューが実行される（境界値テスト）。
  it('should accept a focus at exactly the max length', async () => {
    mockRunForkedAgent.mockResolvedValue(advisorResult());

    const result = await advisorCommand.action!(
      mockContext,
      `review ${'x'.repeat(4096)}`,
    );

    expect(result).toBeUndefined();
    expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
  });

  // 【補足】Config 未ロード、モデル未設定のときはエラーを返し、LLM は呼ばない。
  it('should return error when config is not loaded', async () => {
    const noConfigContext = createMockCommandContext({
      services: { config: null },
    });

    const result = await advisorCommand.action!(noConfigContext, 'review');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Config not loaded.',
    });
  });

  it('should return error when no model is configured', async () => {
    const noModelContext = createMockCommandContext({
      services: {
        config: createConfig({ getModel: () => null }),
      },
    });

    const result = await advisorCommand.action!(noModelContext, 'review');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No model configured.',
    });
    expect(mockRunForkedAgent).not.toHaveBeenCalled();
  });

  // 【補足】対話モードの review の検証。「Advisor に相談中...」の保留表示（pendingItem）を出し、
  // 結果を ADVISOR 型の履歴項目として追加し、保留表示を消す。
  describe('interactive mode', () => {
    it('should show pending item, add an advisor review item, then clear pending', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult('resolved-model'));

      const result = await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.setPendingItem).toHaveBeenNthCalledWith(1, {
        type: MessageType.INFO,
        text: 'Consulting advisor...',
      });
      // The indicator must be raised before the forked model call starts —
      // 表示はフォークしたモデル呼び出しの開始前に出さなければならない。
      // 保留状態が存在するのは、その呼び出しの間だけだからである。
      // 【補足】invocationCallOrder は各モック呼び出しの通し番号。小さいほど先に呼ばれたことを意味する。
      // that call is the only window the pending state exists for.
      expect(
        (mockContext.ui.setPendingItem as Mock).mock.invocationCallOrder[0],
      ).toBeLessThan(mockRunForkedAgent.mock.invocationCallOrder[0]);
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ADVISOR,
          text: ADVISOR_MARKDOWN,
          model: 'resolved-model',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.addItem).toHaveBeenCalledTimes(1);
      expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
      expect(result).toBeUndefined();
    });

    // 【補足】focus がプロンプトに含まれ、構造化出力の JSON スキーマ（4 項目必須）が渡され、
    // モデルのフォールバック（失敗時に別モデルへ切り替える仕組み）が無効化されていることを確認する。
    // プロンプトには「ツールは一切使えない」旨と 4 項目名が含まれていなければならない。
    it('should pass focus into the advisor prompt', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(
        mockContext,
        'review check the error handling',
      );

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheSafeParams: expect.objectContaining({ model: 'test-model' }),
          userMessage: expect.stringContaining('check the error handling'),
          jsonSchema: expect.objectContaining({
            type: 'object',
            required: ['verdict', 'risks', 'missingEvidence', 'recommendation'],
          }),
          disableModelFallbacks: true,
        }),
      );
      const prompt = mockRunForkedAgent.mock.calls[0][0].userMessage;
      for (const required of [
        'You have NO tools',
        'verdict',
        'risks',
        'missingEvidence',
        'recommendation',
      ]) {
        expect(prompt).toContain(required);
      }
      // The forked chat is built from exactly this object, so a gutted or
      // substituted copy would make the advisor review nothing.
      // フォークしたチャットはまさにこのオブジェクトから作られるので、中身を抜いたり別物に差し替えたりした
      // コピーを渡すと、Advisor は何もレビューできなくなる。
      expect(mockRunForkedAgent.mock.calls[0][0].cacheSafeParams).toBe(
        mockBuildBtwCacheSafeParams.mock.results.at(-1)?.value,
      );
    });

    // 【補足】focus の前後の空白はトリムしてからプロンプトに入れる。
    it('should trim padding around the focus before building the prompt', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, ' review check the padding ');

      expect(mockRunForkedAgent.mock.calls[0][0].userMessage).toContain(
        'check the padding',
      );
    });

    // 【補足】`review off` の off は Advisor 無効化ではなく、レビューの focus の文字列として扱われる。
    it('should allow off as manual review focus', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, 'review off');

      expect(mockRunForkedAgent.mock.calls[0][0].userMessage).toContain('off');
    });

    // 【補足】Advisor モデルが未設定なら model を渡さない（＝メインのモデルでレビューする）。
    it('should not pass model override when advisorModel is unset', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, 'review');

      const callArgs = mockRunForkedAgent.mock.calls[0][0];
      expect(callArgs).not.toHaveProperty('model');
      expect(callArgs.disableModelFallbacks).toBe(true);
    });

    // 【補足】Advisor モデルが設定されていれば、それを model として上書き指定する。
    it('should pass the configured Advisor model as model override', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult('stronger-model'));
      const contextWithModel = createMockCommandContext({
        services: {
          config: createConfig({ getAdvisorModel: () => 'stronger-model' }),
        },
      });

      await advisorCommand.action!(contextWithModel, 'review');

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'stronger-model',
          disableModelFallbacks: true,
        }),
      );
    });

    // 【補足】フォークしたエージェントからはツールを外す（preserveTools を渡さない）。/btw と同じ方針で、
    // レビュー役がファイル操作などの副作用を起こさないようにするため。
    it('should strip tools (never preserve) on the default path, matching /btw', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, 'review');

      const callArgs = mockRunForkedAgent.mock.calls[0][0];
      expect(callArgs).not.toHaveProperty('preserveTools');
    });

    it('should strip tools even when advisorModel is set', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult('stronger-model'));
      const contextWithModel = createMockCommandContext({
        services: {
          config: createConfig({ getAdvisorModel: () => 'stronger-model' }),
        },
      });

      await advisorCommand.action!(contextWithModel, 'review');

      const callArgs = mockRunForkedAgent.mock.calls[0][0];
      expect(callArgs).not.toHaveProperty('preserveTools');
    });

    // 【補足】コマンドの中断シグナル（AbortSignal）が LLM 呼び出しに渡され、Esc などでキャンセルできること。
    it('should forward abortSignal to runForkedAgent', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());
      const abortController = new AbortController();
      const contextWithSignal = createMockCommandContext({
        services: { config: createConfig() },
        abortSignal: abortController.signal,
      });

      await advisorCommand.action!(contextWithSignal, 'review');

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({ abortSignal: abortController.signal }),
      );
    });

    // 【補足】会話の文脈が取得できない（buildBtwCacheSafeParams が null）場合は LLM を呼ばずにエラー表示する。
    it('should error when no conversation context is available', async () => {
      mockBuildBtwCacheSafeParams.mockReturnValue(null);

      await advisorCommand.action!(mockContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: expect.stringContaining('No conversation context'),
        }),
        expect.any(Number),
      );
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
    });

    // 【補足】起動直後の初期履歴しかない（ユーザーとのやり取りがまだない）場合も、レビュー対象がないのでエラーにする。
    it('should ignore startup-only history', async () => {
      mockContext = createMockCommandContext({
        services: {
          config: createConfig({
            getLlmClient: () => ({
              getHistoryForForkWindow: () => [],
            }),
          }),
        },
      });

      await advisorCommand.action!(mockContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: expect.stringContaining('No conversation context'),
        }),
        expect.any(Number),
      );
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
    });

    // 【補足】LLM 呼び出しの失敗はエラー項目として表示し、保留表示を消す。Error 以外の値で reject された場合も
    // 文字列化（null なら Unknown error）して表示できることを確認する。
    it('should add error item on failure and clear pending', async () => {
      mockRunForkedAgent.mockRejectedValue(new Error('API error'));

      const result = await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: API error',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
      expect(result).toBeUndefined();
    });

    it('should format non-Error rejections with a fallback', async () => {
      mockRunForkedAgent.mockRejectedValue(null);

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: Unknown error',
        },
        expect.any(Number),
      );
    });

    it('should preserve truthy non-Error rejection text', async () => {
      mockRunForkedAgent.mockRejectedValue('string error');

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: string error',
        },
        expect.any(Number),
      );
    });

    // 【補足】他の処理の保留表示が出ている、またはメインのターンが実行中のときは、表示が衝突しないよう
    // レビューを開始せずにエラーを返す。
    it('should block when another pendingItem exists', async () => {
      const busyContext = createMockCommandContext({
        services: { config: createConfig() },
        ui: { pendingItem: { type: 'info' } },
      });

      const result = await advisorCommand.action!(busyContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(busyContext.ui.addItem).not.toHaveBeenCalled();
      expect(busyContext.ui.setPendingItem).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Another operation is in progress'),
      });
    });

    it('should block when the main turn is still in flight', async () => {
      const busyContext = createMockCommandContext({
        services: { config: createConfig() },
        ui: { isIdleRef: { current: false }, pendingItem: null },
      });

      const result = await advisorCommand.action!(busyContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(busyContext.ui.addItem).not.toHaveBeenCalled();
      expect(busyContext.ui.setPendingItem).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Another operation is in progress'),
      });
    });

    // 【補足】LLM 呼び出し中にユーザーが中断した場合、結果が返ってきても（または例外になっても）
    // 履歴には何も追加しない。中断時は finally でも setPendingItem(null) を呼ばない実装なので、そのことも確認する
    // （【推測】保留表示の後始末は中断を処理する UI 側に任せる設計）。
    it('should not add items after abort', async () => {
      const abortController = new AbortController();
      mockRunForkedAgent.mockImplementation(async () => {
        abortController.abort();
        return advisorResult();
      });
      const abortableContext = createMockCommandContext({
        services: { config: createConfig() },
        abortSignal: abortController.signal,
      });

      await advisorCommand.action!(abortableContext, 'review');

      expect(abortableContext.ui.addItem).not.toHaveBeenCalled();
      expect(abortableContext.ui.setPendingItem).toHaveBeenCalledWith({
        type: MessageType.INFO,
        text: 'Consulting advisor...',
      });
      expect(abortableContext.ui.setPendingItem).not.toHaveBeenLastCalledWith(
        null,
      );
    });

    it('should not add items when the forked agent rejects on abort', async () => {
      const abortController = new AbortController();
      mockRunForkedAgent.mockImplementation(async () => {
        abortController.abort();
        throw new Error('aborted');
      });
      const abortableContext = createMockCommandContext({
        services: { config: createConfig() },
        abortSignal: abortController.signal,
      });

      await advisorCommand.action!(abortableContext, 'review');

      expect(abortableContext.ui.addItem).not.toHaveBeenCalled();
      expect(abortableContext.ui.setPendingItem).toHaveBeenCalledWith({
        type: MessageType.INFO,
        text: 'Consulting advisor...',
      });
      expect(abortableContext.ui.setPendingItem).not.toHaveBeenLastCalledWith(
        null,
      );
    });

    // 【補足】必須項目が欠けた不正な構造化出力はエラーとして扱う。
    it('should reject malformed advisor output', async () => {
      mockRunForkedAgent.mockResolvedValue({
        text: '{"verdict":"Sound."}',
        jsonResult: { verdict: 'Sound.' },
        model: 'test-model',
        usage: { inputTokens: 1, outputTokens: 0, cacheHitTokens: 0 },
      });

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: Advisor returned invalid structured output.',
        },
        expect.any(Number),
      );
    });

    // 【補足】jsonResult が無くても、テキスト中の ```json フェンスで囲まれた JSON を取り出して解析できること。
    // モデルが説明文付きで JSON を返すケースへの対策。
    it('should parse structured output wrapped in text and a JSON fence', async () => {
      mockRunForkedAgent.mockResolvedValue({
        text: `Here is the review:\n\`\`\`json\n${JSON.stringify(ADVISOR_REVIEW)}\n\`\`\``,
        jsonResult: undefined,
        model: 'test-model',
        usage: { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 },
      });

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ADVISOR,
          text: ADVISOR_MARKDOWN,
          model: 'test-model',
        },
        expect.any(Number),
      );
    });
  });

  // 【補足】ACP モードでは保留表示を使わず、整形済みのレビュー結果（またはエラー）をメッセージとして返す。
  describe('acp mode', () => {
    it('should return message result with review on success', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());
      const acpContext = createMockCommandContext({
        executionMode: 'acp',
        services: { config: createConfig() },
      });

      const result = await advisorCommand.action!(acpContext, 'review');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: ADVISOR_MARKDOWN,
      });
      expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
      expect(acpContext.ui.setPendingItem).not.toHaveBeenCalled();
    });

    it('should return error message on failure', async () => {
      mockRunForkedAgent.mockRejectedValue(new Error('Model error'));
      const acpContext = createMockCommandContext({
        executionMode: 'acp',
        services: { config: createConfig() },
      });

      const result = await advisorCommand.action!(acpContext, 'review');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Advisor review failed: Model error',
      });
    });
  });
});
