/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { tokenPlanProvider, type Config } from '@qwen-code/qwen-code-core';
import { type CommandContext } from './types.js';
import { effortCommand } from './effort-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: スラッシュコマンド `/effort [tier]`（effort-command.ts）の単体テスト。
// `/effort` は推論対応モデルの推論強度（reasoning effort: low/medium/high/xhigh/max）を設定するコマンド。
// 検証の観点:
// - 引数なし: 対話モードはピッカーダイアログを開き、非対話モードは現在の状態を文章で返す。
// - 引数あり: 強度を正規化・検証し、Config に反映（setReasoningEffort）して設定ファイルに保存（settings.setValue）する。
// - モデルの能力（使える強度の一覧、トグル専用モデル、静的な上書き設定）に応じたメッセージの出し分け。
// Config と設定（settings）は必要なメソッドだけを持つモックで代用している。

// t() returns the key verbatim so assertions can match on the key text.
// 日本語: t()（i18n の翻訳関数）はキーをそのまま返すようにし、アサーションでキーの文字列に一致させられるようにする。
vi.mock('../../i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));

describe('effortCommand', () => {
  // 【補足】ReturnType<typeof vi.fn> は「vi.fn() の戻り値の型」を取り出す型演算。モック関数を変数に保持するための型指定。
  let setReasoningEffort: ReturnType<typeof vi.fn>;
  let getReasoningEffort: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let context: CommandContext;

  beforeEach(() => {
    // Stateful by default so the read-back in the success path mirrors the real
    // Config: setReasoningEffort lands the tier, getReasoningEffort reflects it.
    // 日本語
    // 既定では状態を持つモックにして、成功経路での読み戻しが本物の Config と同じ挙動になるようにする:
    // setReasoningEffort で強度が設定され、getReasoningEffort がそれを返す。
    let currentEffort: string | undefined;
    setReasoningEffort = vi.fn((effort?: string) => {
      currentEffort = effort;
    });
    getReasoningEffort = vi.fn(() => currentEffort);
    setValue = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getReasoningEffort,
          setReasoningEffort,
          getModelPreferenceKey: () => undefined,
          getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
        } as unknown as Config,
        settings: {
          setValue,
          isTrusted: true,
          user: { settings: {} },
          workspace: { settings: {} },
        } as never,
      },
    });
  });

  // 【補足】対話モードで引数なしなら、強度を変更せずにピッカーダイアログ（dialog: 'effort'）を開くことを確認する。
  it('opens the picker dialog when called with no args interactively', async () => {
    const res = await effortCommand.action!(context, '');
    expect(res).toMatchObject({ type: 'dialog', dialog: 'effort' });
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  // 【補足】「思考の ON/OFF しかできない（toggleOnly）」モデルでは選べる強度が無いため、空のピッカーを開かずに
  // info メッセージで説明することを確認する。Object.assign で既存のモック Config にメソッドを追加・上書きしている。
  it('does not open an empty picker for a toggle-only model', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'toggle-model',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'enable_thinking',
          },
        },
      }),
    });
    const res = await effortCommand.action!(context, '');
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
  });

  // 【補足】トグル専用モデルに強度を明示指定した場合も、「次から選んで:（Choose one of:）」と空の選択肢を出すエラーにはせず、
  // info で説明し、強度も変更しないことを確認する。
  it('does not answer an explicit tier with an empty choice list', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'toggle-model',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'enable_thinking',
          },
        },
      }),
    });
    const res = await effortCommand.action!(context, 'medium');
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
    expect(res).not.toMatchObject({ messageType: 'error' });
    expect(JSON.stringify(res)).not.toContain('Choose one of:');
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  // 【補足】非対話モードで引数なしなら、ダイアログではなく現在値と選択肢を info メッセージで返すことを確認する。
  // `{ ...context, executionMode: ... }` はスプレッド構文によるオブジェクトのコピーと一部上書き。
  it('lists tiers when called with no args non-interactively', async () => {
    const nonInteractive = { ...context, executionMode: 'non_interactive' };
    const res = await effortCommand.action!(
      nonInteractive as typeof context,
      '',
    );
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
    expect(getReasoningEffort).toHaveBeenCalled();
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  // 【補足】保存済みの強度がモデルで使えるかどうかで、表示が変わることを it.each で 3 パターン確認する（設定は変更しない）。
  it.each(['low', 'high', 'max'] as const)(
    'reports the effective state for saved %s without changing settings',
    async (effort) => {
      // deepseek-v4-pro on Token Plan offers only high/max, so a saved low
      // falls back to the provider default.
      // 日本語
      // Token Plan（プロバイダー）の deepseek-v4-pro は high/max しか提供しないので、保存済みの low は
      // プロバイダーの既定値にフォールバックする（「model/provider default を使用中」と表示される）。
      const spec = tokenPlanProvider.models!.find(
        (m) => m.id === 'deepseek-v4-pro',
      )!;
      Object.assign(context.services.config!, {
        getModel: () => spec.id,
        getAuthType: () => 'openai',
        getResolvedModelConfig: () => spec,
      });
      getReasoningEffort.mockReturnValue(effort);
      const res = await effortCommand.action!(
        { ...context, executionMode: 'non_interactive' },
        '',
      );
      expect((res as { content: string }).content).toContain(
        effort === 'low'
          ? 'using the model/provider default'
          : 'Current reasoning effort:',
      );
      expect(setValue).not.toHaveBeenCalled();
      expect(setReasoningEffort).not.toHaveBeenCalled();
    },
  );

  // 【補足】有効な強度を指定すると、Config に反映され、設定キー model.reasoningEffort に保存されることを確認する。
  it('sets and persists a valid tier', async () => {
    const res = await effortCommand.action!(context, 'high');
    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'high',
    );
    expect(res).toMatchObject({ messageType: 'info' });
  });

  // 【補足】モデルごとの設定（model.preferences）が有効な場合: 強度はグローバルな model.reasoningEffort ではなく、
  // 現在のモデル経路（route。例: 'openai/model.v2'）ごとの設定 model.preferences.<route>.reasoning.effort に保存される。
  // 保存後は setModelPreferences() で Config に反映し、setReasoningEffort は直接呼ばないことを確認する。
  // 書き込み失敗を検知するため throwOnWriteFailure: true を指定していることも検証している。
  it('persists effort for the active model route when preferences are enabled', async () => {
    const route = 'openai/model.v2';
    const settings = context.services.settings!;
    const preferences = { [route]: { reasoning: { effort: 'high' } } };
    const setModelPreferences = vi.fn();
    Object.assign(settings, {
      forScope: () => ({ settings: {} }),
      merged: { model: { preferences } },
    });
    Object.assign(context.services.config!, {
      getModelPreferenceKey: () => route,
      setModelPreferences,
    });

    await effortCommand.action!(context, 'high');

    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      ['model', 'preferences', route, 'reasoning', 'effort'],
      'high',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(setModelPreferences).toHaveBeenCalledWith(preferences, 'reasoning');
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  // 【補足】実行ポリシーで persistModelSelection: false の場合（例: 設定ファイルへの書き込みを許さない埋め込み実行環境）、
  // 強度はこのセッション内だけで有効にし、設定ファイルへは保存しないことを確認する。
  it('keeps a valid tier session-local when persistence is disabled', async () => {
    const res = await effortCommand.action!(
      {
        ...context,
        executionPolicy: {
          allowSessionReset: false,
          allowWorkspaceSettingsWrite: false,
          persistModelSelection: false,
          blockedBuiltinCommandNames: [],
        },
      },
      'high',
    );

    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValue).not.toHaveBeenCalled();
    expect(res).toMatchObject({ messageType: 'info' });
  });

  it('reports thinking is disabled when setReasoningEffort is a no-op', async () => {
    // Simulate `reasoning: false`: setReasoningEffort no-ops, so the tier never
    // lands. The command must still persist it but report it has not taken
    // effect rather than a misleading "Reasoning effort: high".
    // 日本語
    // `reasoning: false`（推論無効）の状態を模擬する: setReasoningEffort は何もしないので強度は反映されない。
    // それでもコマンドは強度を保存しなければならないが、誤解を招く「Reasoning effort: high」ではなく、
    // まだ効いていない（思考が無効になっている）と報告すること。
    setReasoningEffort.mockImplementation(() => {});
    getReasoningEffort.mockReturnValue(undefined);
    const res = await effortCommand.action!(context, 'high');
    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    // Still persisted for future sessions.
    // 日本語: 将来のセッションのために保存はしておく。
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'high',
    );
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain(
      'thinking is currently disabled',
    );
  });

  // 【補足】思考が無効な状態で、さらに設定（extra_body の thinking_budget など）で静的な上書きがある場合、
  // 「思考は無効」に加えて「静的な設定の方が優先される」ことも伝えることを確認する。
  // Record<string, unknown> へのキャストは、モックオブジェクトにメソッドを動的に差し込むため。
  it('reports a static override while thinking is disabled', async () => {
    setReasoningEffort.mockImplementation(() => {});
    getReasoningEffort.mockReturnValue(undefined);
    const getReasoningEffortOverride = vi.fn().mockReturnValue({
      source: 'extra_body',
      field: 'thinking_budget',
    });
    (context.services.config as unknown as Record<string, unknown>)[
      'getReasoningEffortOverride'
    ] = getReasoningEffortOverride;

    const res = await effortCommand.action!(context, 'high');

    expect((res as { content: string }).content).toContain(
      'thinking is currently disabled',
    );
    expect((res as { content: string }).content).toContain(
      'will still have higher priority',
    );
  });

  // 【補足】優先度の高い静的な思考設定（extra_body.thinking_budget）がある場合、強度は保存・反映するが、
  // 「静的な設定の方が優先され、そちらが有効なまま」という注意を返すことを確認する。
  it('reports a higher-priority static thinking knob', async () => {
    const getReasoningEffortOverride = vi.fn().mockReturnValue({
      source: 'extra_body',
      field: 'thinking_budget',
    });
    (context.services.config as unknown as Record<string, unknown>)[
      'getReasoningEffortOverride'
    ] = getReasoningEffortOverride;

    const res = await effortCommand.action!(context, 'max');

    expect(setReasoningEffort).toHaveBeenCalledWith('max');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'max',
    );
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain('higher priority');
    expect((res as { content: string }).content).toContain(
      'will remain effective',
    );
  });

  // 【補足】別名（'x-high'）が正規の名前（'xhigh'）に正規化されることを確認する。
  it('normalizes aliases such as x-high', async () => {
    await effortCommand.action!(context, 'x-high');
    expect(setReasoningEffort).toHaveBeenCalledWith('xhigh');
  });

  // 【補足】未知の強度（'turbo'）はエラーにし、Config も設定も変更しないことを確認する。
  it('rejects an unknown tier without mutating config or settings', async () => {
    const res = await effortCommand.action!(context, 'turbo');
    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(res).toMatchObject({ messageType: 'error' });
  });

  // 【補足】解決済みのモデル設定で宣言された強度一覧（efforts: high/max）に無い強度（low）はエラーにすることを確認する。
  it('rejects a tier outside the resolved model capability', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['high', 'max'],
            defaultEffort: 'high',
            disableField: 'thinking',
          },
        },
      }),
    });
    const res = await effortCommand.action!(context, 'low');
    expect(res).toMatchObject({ messageType: 'error' });
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  // 【補足】モデル設定に宣言が無くても、組み込みの対応表（モデル名ごとに使える強度）で除外される強度はエラーにすることを確認する。
  it('rejects a tier the built-in table rules out, with no declaration', async () => {
    // gpt-5-pro accepts only `high`, and the wire path already re-tiers anything
    // else, so the command must not offer or persist it (#17411).
    // 日本語
    // gpt-5-pro は `high` しか受け付けず、送信経路はそれ以外を既に別の強度に付け替えている。
    // そのためコマンドはそれを選択肢に出したり保存したりしてはならない（#17411）。
    Object.assign(context.services.config!, {
      getModel: () => 'gpt-5-pro',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => undefined,
    });
    const res = await effortCommand.action!(context, 'low');
    expect(res).toMatchObject({ messageType: 'error' });
    expect((res as { content: string }).content).toContain('Choose one of:');
    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】補完関数（completion）を定義していないこと、引数ヒント（argumentHint）で強度を示していることを確認する。
  it('does not offer tier autocompletion (tiers are hinted via argumentHint)', () => {
    // No completion so bare `/effort` opens the picker instead of auto-picking
    // the first tier; `/effort <tier>` still parses in the action above.
    // 日本語
    // 補完を用意しないことで、引数なしの `/effort` が先頭の強度を自動選択せずにピッカーを開く。
    // `/effort <tier>` は上の action でそのまま解釈される。
    expect(effortCommand.completion).toBeUndefined();
    expect(effortCommand.argumentHint).toBe('[low|medium|high|xhigh|max]');
  });
});
