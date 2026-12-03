/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: prompt_suggestion 機能ゲート（./promptSuggestion.ts）のテスト。
// プロンプト提案（ターン完了後に「次にユーザーが入力しそうな文」を予測して表示する機能）について、次の 3 点を設定から決める:
// - enabled: 機能の有効/無効（値が無い・不正なら既存動作を保つため true）
// - mode: 予測プロンプトの規則。'legacy'（従来）か 'shared'（統一ルール）
// - forkEnabled: 要約ではなく完了した親ターンそのもの（fork）を元に予測するか
// 新形式（unifiedRulesEnabled / forkEnabled）と旧形式（mode: 'shared' / 'fork'）の両方を受け付ける移行期の解釈ルールを網羅的に検証する。
// 利用元は services/promptSuggestionService.ts や CLI 側の useLocalTuiSessionOrchestrator.ts など。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROMPT_SUGGESTION_FEATURE_GATE,
  isPromptSuggestionFeatureGateEnabled,
  getPromptSuggestionFeatureConfig,
  registerPromptSuggestionFeature,
  subscribePromptSuggestionFeatureGate,
} from './promptSuggestion.js';

// 【補足】設定サービス（../index.js）の getConfigValue / getConfigService / subscribeConfigValue とログをモック化する。
// getConfigService は subscribePromptSuggestionFeatureGate() がソースの onValueChange() を直接呼ぶ経路の検証に使う。
const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  getConfigService: vi.fn(),
  subscribeConfigValue: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  getConfigService: mocks.getConfigService,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: { log: mocks.log },
}));

// 【補足】各テストの前にすべてのモックの戻り値・呼び出し記録を初期化する（getConfigService は undefined を返す状態になる）。
beforeEach(() => vi.resetAllMocks());

describe('prompt_suggestion feature gate', () => {
  // 【補足】値が無い・壊れている・enabled が boolean でない場合は、提案機能を止めずに有効のまま（既存動作を維持）であることを確認する。
  it.each([
    undefined,
    null,
    {},
    [],
    'invalid',
    '{',
    { enabled: 'invalid' },
    { enabled: null },
  ])(
    'preserves existing behavior for missing or malformed values: %j',
    (value) => {
      mocks.getConfigValue.mockReturnValue(value);
      expect(isPromptSuggestionFeatureGateEnabled()).toBe(true);
      expect(mocks.getConfigValue).toHaveBeenCalledWith(
        PROMPT_SUGGESTION_FEATURE_GATE,
      );
    },
  );

  // 【補足】true / 'true' / '1' / { enabled: true } / JSON 文字列はすべて有効。
  it.each([true, 'true', '1', { enabled: true }, '{"enabled":true}'])(
    'accepts enabled rollout values: %j',
    (value) => {
      mocks.getConfigValue.mockReturnValue(value);
      expect(isPromptSuggestionFeatureGateEnabled()).toBe(true);
    },
  );

  // 【補足】false / 'false' / '0' / 空文字 / { enabled: false } / JSON 文字列の false は明示的な無効として扱う。
  it.each([false, 'false', '0', '', { enabled: false }, '{"enabled":false}'])(
    'disables explicit rollout values: %j',
    (value) => {
      mocks.getConfigValue.mockReturnValue(value);
      expect(isPromptSuggestionFeatureGateEnabled()).toBe(false);
    },
  );

  // 【補足】旧形式の mode: 'shared' は統一ルール（'shared'）として読まれ、fork は既定で無効であることを確認する。
  it.each([
    { enabled: true, mode: 'shared' },
    '{"enabled":true,"mode":"shared"}',
    { mode: 'shared' },
  ])('still accepts the original shared mode: %j', (value) => {
    mocks.getConfigValue.mockReturnValue(value);
    expect(getPromptSuggestionFeatureConfig()).toEqual({
      enabled: true,
      mode: 'shared',
      forkEnabled: false,
    });
  });

  // 【補足】mode が無い、または 'legacy'・未知の値・null・大文字の 'SHARED' などは 'legacy' に落ちる（大文字小文字は区別する）。
  it.each([
    undefined,
    {},
    true,
    { mode: 'legacy' },
    { mode: 'unknown' },
    { mode: null },
    { mode: 'SHARED' },
  ])('defaults missing or unsupported modes to legacy: %j', (value) => {
    mocks.getConfigValue.mockReturnValue(value);
    expect(getPromptSuggestionFeatureConfig()).toEqual({
      enabled: true,
      mode: 'legacy',
      forkEnabled: false,
    });
  });

  // 【補足】shared モードの指定があっても、enabled: false（明示的な停止）が優先されることを確認する。
  it('keeps explicit disabling authoritative in shared mode', () => {
    mocks.getConfigValue.mockReturnValue({ enabled: false, mode: 'shared' });
    expect(getPromptSuggestionFeatureConfig()).toEqual({
      enabled: false,
      mode: 'shared',
      forkEnabled: false,
    });
  });

  // 【補足】[入力値, 期待する mode, 期待する forkEnabled] の表。ルールは次のとおり:
  // 1. unifiedRulesEnabled が boolean ならそれで mode を決め（true → 'shared'）、旧形式の mode は無視する。
  //    boolean でない（'true' 文字列や null）場合は旧形式の mode を見る。
  // 2. 旧形式では mode が 'shared' または 'fork' なら 'shared'。
  // 3. forkEnabled が指定されていれば === true のときだけ有効（'true' 文字列は無効）。未指定なら mode === 'fork' のとき有効。
  it.each([
    [{ unifiedRulesEnabled: true }, 'shared', false],
    [{ unifiedRulesEnabled: true, forkEnabled: true }, 'shared', true],
    ['{"unifiedRulesEnabled":true,"forkEnabled":true}', 'shared', true],
    [{ unifiedRulesEnabled: false, forkEnabled: true }, 'legacy', true],
    [{ unifiedRulesEnabled: false, mode: 'shared' }, 'legacy', false],
    [{ unifiedRulesEnabled: true, mode: 'legacy' }, 'shared', false],
    [{ unifiedRulesEnabled: false, mode: 'fork' }, 'legacy', true],
    [{ unifiedRulesEnabled: 'true' }, 'legacy', false],
    [{ unifiedRulesEnabled: null, mode: 'shared' }, 'shared', false],
    [{ mode: 'shared', forkEnabled: true }, 'shared', true],
    ['{"mode":"shared","forkEnabled":true}', 'shared', true],
    [{ mode: 'shared', forkEnabled: false }, 'shared', false],
    [{ mode: 'legacy', forkEnabled: true }, 'legacy', true],
    [{ forkEnabled: true }, 'legacy', true],
    [{ mode: 'shared', forkEnabled: 'true' }, 'shared', false],
    [{ mode: 'fork' }, 'shared', true],
    [{ mode: 'fork', forkEnabled: false }, 'shared', false],
  ] as const)(
    'selects prompt rules and fork independently for %j',
    (value, mode, forkEnabled) => {
      mocks.getConfigValue.mockReturnValue(value);
      expect(getPromptSuggestionFeatureConfig()).toEqual({
        enabled: true,
        mode,
        forkEnabled,
      });
    },
  );

  // 【補足】統一ルールや fork の設定があっても、enabled: false（キルスイッチ）が最優先されることを確認する。
  it('keeps the kill switch authoritative with shared rules and fork both configured', () => {
    mocks.getConfigValue.mockReturnValue({
      unifiedRulesEnabled: true,
      enabled: false,
      forkEnabled: true,
    });
    expect(isPromptSuggestionFeatureGateEnabled()).toBe(false);
  });

  // 【補足】値をキャッシュしないので、ある利用者（identity）向けの shared 展開が、値が消えた後に残らないことを確認する。
  // （ログインユーザーが切り替わった場合などを想定）
  it('does not retain another identity’s shared rollout', () => {
    mocks.getConfigValue.mockReturnValue({ mode: 'shared' });
    expect(getPromptSuggestionFeatureConfig().mode).toBe('shared');
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(getPromptSuggestionFeatureConfig()).toEqual({
      enabled: true,
      mode: 'legacy',
      forkEnabled: false,
    });
  });

  // 【補足】同様に、無効化の値も保持されず、毎回現在のソースの値で判定されることを確認する。
  it('reads the current source instead of retaining another identity’s switch', () => {
    mocks.getConfigValue.mockReturnValue({ enabled: false });
    expect(isPromptSuggestionFeatureGateEnabled()).toBe(false);
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(isPromptSuggestionFeatureGateEnabled()).toBe(true);
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(isPromptSuggestionFeatureGateEnabled()).toBe(true);
  });

  // 【補足】registerPromptSuggestionFeature() は値を受け取るたびに解析結果を診断ログに出す。削除（undefined）も既定値として記録されることを確認する。
  it('registers rollout diagnostics including removals', () => {
    registerPromptSuggestionFeature();
    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      PROMPT_SUGGESTION_FEATURE_GATE,
      expect.any(Function),
    );
    const listener = mocks.subscribeConfigValue.mock.calls[0][1];
    listener({ enabled: false });
    expect(mocks.log).toHaveBeenLastCalledWith(
      '[config-service] prompt_suggestion feature gate value received',
      { enabled: false, mode: 'legacy', forkEnabled: false },
    );
    listener(undefined);
    expect(mocks.log).toHaveBeenLastCalledWith(
      '[config-service] prompt_suggestion feature gate value received',
      { enabled: true, mode: 'legacy', forkEnabled: false },
    );
  });

  // 【補足】subscribePromptSuggestionFeatureGate() はソースの onValueChange() に直接登録し、その解除関数をそのまま返すこと、
  // 利用側のリスナーには生の値ではなく解析済みの設定が届くことを確認する。
  it('subscribes consumers to parsed changes and returns source cleanup', () => {
    const unsubscribe = vi.fn();
    const onValueChange = vi.fn().mockReturnValue(unsubscribe);
    mocks.getConfigService.mockReturnValue({ onValueChange });
    const listener = vi.fn();
    expect(subscribePromptSuggestionFeatureGate(listener)).toBe(unsubscribe);
    expect(onValueChange).toHaveBeenCalledWith(
      PROMPT_SUGGESTION_FEATURE_GATE,
      expect.any(Function),
    );
    const onChange = onValueChange.mock.calls[0][1];
    onChange({ enabled: false });
    onChange('{"enabled":true}');
    onChange('{"enabled":true,"mode":"shared"}');
    onChange({ enabled: true, unifiedRulesEnabled: true, forkEnabled: true });
    onChange(undefined);
    expect(listener.mock.calls).toEqual([
      [{ enabled: false, mode: 'legacy', forkEnabled: false }],
      [{ enabled: true, mode: 'legacy', forkEnabled: false }],
      [{ enabled: true, mode: 'shared', forkEnabled: false }],
      [{ enabled: true, mode: 'shared', forkEnabled: true }],
      [{ enabled: true, mode: 'legacy', forkEnabled: false }],
    ]);
  });

  // 【補足】設定ソースが未導入（getConfigService() が undefined）でも例外にならず、判定は有効・購読は undefined（購読なし）を返すことを確認する。
  it('works before a configuration source is installed', () => {
    expect(isPromptSuggestionFeatureGateEnabled()).toBe(true);
    expect(subscribePromptSuggestionFeatureGate(vi.fn())).toBeUndefined();
  });
});
