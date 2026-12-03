/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: prompt_policy 機能ゲート（./promptPolicy.ts）のテスト。
// prompt_policy はシステムプロンプトの組み立て方針をリモート設定で切り替えるもので、次の 4 項目を持つ:
// - bundleByModel: モデルごとのプロンプトの分量（'full' 全文 / 'lean' 簡潔版）
// - sectionGates: 特定のプロンプトセクションを強制的に 'enable' / 'disable' する
// - behaviorByModel: モデルごとの振る舞いフラグ（mitigations など）
// - behaviorFlags: モデルに依らない振る舞いフラグ（autonomyEnabled など）
// 利用元は prompts/turn-prompt-resolver.ts などのプロンプト組み立て処理。ここでは解析の厳密さ、
// プロトタイプ汚染（prototype pollution）への耐性、不変（freeze）なスナップショットの再利用、直前の有効値の保持を検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));

import {
  _resetPromptPolicyForTesting,
  getPromptPolicySnapshot,
  parsePromptPolicyValue,
  PROMPT_POLICY_FEATURE_GATE,
  registerPromptPolicyFeature,
} from './promptPolicy.js';

describe('prompt_policy', () => {
  // 【補足】各テストの前にモックとモジュール内のスナップショット（直前の有効値）を初期化する。
  beforeEach(() => {
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    _resetPromptPolicyForTesting();
  });

  // 【補足】同じ内容ならオブジェクトでも JSON 文字列でも同じ解析結果になることを確認する。
  it('parses equivalent object and JSON payloads', () => {
    const payload = {
      bundleByModel: { ultimate: 'full' },
      sectionGates: {
        'communication.turn_updates': 'enable',
        'behavior.verified_vs_assumed': 'enable',
        'behavior.act_dont_rederive': 'disable',
        'behavior.delivering_work': 'enable',
        'behavior.overcorrection': 'enable',
        'behavior.tool_argument_json': 'enable',
        'behavior.autonomy': 'enable',
      },
    };
    expect(parsePromptPolicyValue(payload)).toEqual(
      parsePromptPolicyValue(JSON.stringify(payload)),
    );
  });

  // 【補足】不正なバンドル値（'invalid'）や 'inherit'（継承の指定は受け付けない）を含むと、ポリシー全体が不正（undefined）になる。
  // 一方、モデル名は任意のキーを受け付ける（unknown: 'lean' は残る）が、未知のセクション名は黙って捨てられる（sectionGates: {}）。
  it('rejects invalid bundle modes and accepts arbitrary model keys', () => {
    expect(
      parsePromptPolicyValue({ bundleByModel: { ultimate: 'invalid' } }),
    ).toBeUndefined();
    expect(
      parsePromptPolicyValue({ bundleByModel: { ultimate: 'inherit' } }),
    ).toBeUndefined();
    expect(
      parsePromptPolicyValue({
        sectionGates: { 'behavior.delivering_work': 'inherit' },
      }),
    ).toBeUndefined();
    expect(
      parsePromptPolicyValue({
        bundleByModel: { unknown: 'lean' },
        sectionGates: { unknown: 'enable' },
      }),
    ).toEqual({ bundleByModel: { unknown: 'lean' }, sectionGates: {} });
  });

  // 【補足】プロトタイプ汚染対策の確認。Object.create() でプロトタイプに ultimate を持たせたオブジェクトを渡しても、
  // 継承されたプロパティは読まず（自前のプロパティだけを読む）、'__proto__' という名前の自前プロパティは普通のデータとして扱い、
  // 結果オブジェクトのプロトタイプが書き換えられない（Object.prototype のまま）ことを確認する。
  // 素朴に obj[key] = value でコピーすると '__proto__' キーでプロトタイプが差し替わる危険がある。
  it('reads only own model properties without prototype pollution', () => {
    const inherited = Object.create({ ultimate: 'lean' }) as Record<
      string,
      unknown
    >;
    Object.defineProperty(inherited, '__proto__', {
      value: 'lean',
      enumerable: true,
    });
    const parsed = parsePromptPolicyValue({ bundleByModel: inherited });
    expect(parsed!.bundleByModel['ultimate']).toBeUndefined();
    expect(parsed!.bundleByModel['__proto__']).toBe('lean');
    expect(Object.getPrototypeOf(parsed!.bundleByModel)).toBe(Object.prototype);
  });

  // 【補足】購読で受け取った値が直前の有効値（last-known-good）として保持され、getConfigValue() が undefined でも使われること。
  // 新しい有効値（空オブジェクト {} を含む）は部分マージせず丸ごと置き換え、不正値（'bad'）では直前の有効値を保持することを確認する。
  it('fully replaces last-known-good and preserves it on invalid updates', () => {
    registerPromptPolicyFeature();
    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      PROMPT_POLICY_FEATURE_GATE,
      expect.any(Function),
    );
    const onChange = mocks.subscribeConfigValue.mock.calls[0][1];
    onChange({
      bundleByModel: { ultimate: 'lean' },
      sectionGates: { 'behavior.delivering_work': 'enable' },
    });
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(getPromptPolicySnapshot()).toMatchObject({
      bundleByModel: { ultimate: 'lean' },
      sectionGates: { 'behavior.delivering_work': 'enable' },
    });

    onChange({});
    expect(getPromptPolicySnapshot()).toEqual({
      bundleByModel: {},
      sectionGates: {},
    });

    onChange({ bundleByModel: { ultimate: 'bad' } });
    expect(getPromptPolicySnapshot()).toEqual({
      bundleByModel: {},
      sectionGates: {},
    });
  });

  // 【補足】undefined（キーの明示的な削除）が届いたら、前のポリシーを保持せず空のポリシーに戻すことを確認する。
  // 不正値（保持）と削除（クリア）で扱いが異なる点に注意。
  it('clears the previous identity policy on explicit removal', () => {
    registerPromptPolicyFeature();
    const onChange = mocks.subscribeConfigValue.mock.calls[0][1];
    onChange({ sectionGates: { 'behavior.act_dont_rederive': 'enable' } });
    expect(getPromptPolicySnapshot().sectionGates['behavior.act_dont_rederive']).toBe('enable');
    onChange(undefined);
    expect(getPromptPolicySnapshot()).toEqual({ bundleByModel: {}, sectionGates: {} });
  });

  // 【補足】値が変わらない限り同じスナップショットのオブジェクト（toBe＝参照が同一）を返し、
  // そのオブジェクトと入れ子のオブジェクトがすべて Object.freeze 済み（変更不可）であることを確認する。
  // 利用側が誤って書き換えても他の利用側に影響しないようにするため。
  it('reuses one deeply frozen snapshot while the gate value is unchanged', () => {
    mocks.getConfigValue.mockReturnValue({
      bundleByModel: { ultimate: 'full' },
    });
    const first = getPromptPolicySnapshot();
    const second = getPromptPolicySnapshot();
    expect(first).toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.bundleByModel)).toBe(true);
    expect(Object.isFrozen(first.sectionGates)).toBe(true);
  });

  // 【補足】behaviorByModel / behaviorFlags の false も含めた明示値が保持されること、解析結果は凍結されていること、
  // 元の入力オブジェクトを後から書き換えても解析結果には影響しない（コピーされている）ことを確認する。
  it('parses and freezes explicit model behavior and false flags', () => {
    const payload = {
      behaviorByModel: {
        custom: {
          mitigations: true,
          modernDefaults: false,
          skillApplicabilityGuidance: true,
        },
        disabled: { skillApplicabilityGuidance: false },
      },
      behaviorFlags: { autonomyEnabled: false, brief: true },
    };
    const parsed = parsePromptPolicyValue(payload)!;
    expect(parsed).toEqual({ bundleByModel: {}, sectionGates: {}, ...payload });
    expect(parsed).toEqual(parsePromptPolicyValue(JSON.stringify(payload)));
    expect(Object.isFrozen(parsed.behaviorByModel)).toBe(true);
    expect(Object.isFrozen(parsed.behaviorByModel?.['custom'])).toBe(true);
    expect(Object.isFrozen(parsed.behaviorFlags)).toBe(true);
    payload.behaviorByModel.custom.mitigations = false;
    expect(parsed.behaviorByModel?.['custom']?.mitigations).toBe(true);
  });

  // 【補足】behaviorByModel が配列・文字列、フラグの値が boolean でない（'true' / 'false' の文字列）、behaviorFlags が null などは
  // ポリシー全体を不正とみなすことを確認する。
  it.each([
    { behaviorByModel: [] },
    { behaviorByModel: { custom: 'invalid' } },
    { behaviorByModel: { custom: { mitigations: 'true' } } },
    { behaviorByModel: { custom: { skillApplicabilityGuidance: 'true' } } },
    { behaviorFlags: { autonomyEnabled: 'false' } },
    { behaviorFlags: null },
  ])('rejects invalid behavior policy %j', (value) => {
    expect(parsePromptPolicyValue(value)).toBeUndefined();
  });

  // 【補足】JSON.parse で作った '__proto__' キーは自前のデータプロパティになる。それがプロトタイプを変えずにモデル名として保持されることを確認する。
  it('keeps model profile keys as own data properties', () => {
    const parsed = parsePromptPolicyValue(
      JSON.parse('{"behaviorByModel":{"__proto__":{"mitigations":true}}}'),
    )!;
    expect(Object.hasOwn(parsed.behaviorByModel!, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(parsed.behaviorByModel)).toBe(
      Object.prototype,
    );
    expect(parsed.behaviorByModel?.['__proto__']?.mitigations).toBe(true);
  });

  // 【補足】有効なスナップショットの後に不正な更新（brief: 'true'）が来たら同じスナップショット（参照が同一）を返し続け、
  // 正しい空の値 {} が来たら behaviorByModel の無い新しいスナップショットに置き換わることを確認する。
  it('preserves the last valid behavior snapshot after a malformed update', () => {
    mocks.getConfigValue.mockReturnValue({
      behaviorByModel: { custom: { mitigations: true } },
    });
    const valid = getPromptPolicySnapshot();
    mocks.getConfigValue.mockReturnValue({
      behaviorFlags: { brief: 'true' },
    });
    expect(getPromptPolicySnapshot()).toBe(valid);
    mocks.getConfigValue.mockReturnValue({});
    expect(getPromptPolicySnapshot().behaviorByModel).toBeUndefined();
  });
});
