/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: dynamic_turn_budget 機能ゲート（./dynamicTurnBudget.ts）の resolveDynamicTurnLimits() のテスト。
// 動的ターン予算とは、エージェントのターン数に段階的な上限（例: 24, 48, 96...）を設け、節目ごとにモデルへ残り予算を知らせる仕組み。
// 設定はモデルキー（model.key、例: 'qmodel_38max'）ごとに有効化と上限列を指定し、不正値ならその機能を無効（undefined）にする。
// 利用元は core/turn-budget-reminders.ts。ここでは設定サービスの ensureConfigReadyForRequest（準備待ち）と
// getConfigValue をモックし、設定の準備待ち・キャンセル・失敗時の扱いも検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testProviderModel } from '../../test-utils/model-resolution.js';
import { resolveDynamicTurnLimits } from './dynamicTurnBudget.js';

// 【補足】ready = ensureConfigReadyForRequest（リクエスト前に設定が揃うのを待つ関数）、get = getConfigValue のモック。
const mocks = vi.hoisted(() => ({
  ready: vi.fn(),
  get: vi.fn(),
}));
vi.mock('../index.js', () => ({
  ensureConfigReadyForRequest: mocks.ready,
  getConfigValue: mocks.get,
  subscribeConfigValue: vi.fn(),
}));

describe('dynamic turn budget QCS policy', () => {
  // 【補足】テスト対象モデル。testProviderModel() で Qoder プロバイダーのモデル（key: 'qmodel_38max'）を作り、表示名だけ上書きする。
  const model = {
    ...testProviderModel('qmodel_38max'),
    displayName: 'Qwen3.8-Max',
  };
  beforeEach(() => vi.resetAllMocks());

  // 【補足】設定のキーは model.key と完全一致で照合し、表示名やバックエンド名の表記揺れでは一致しないことを確認する。
  it.each(['Qwen3.8-Max', 'qwen38max', 'qwen3.8-max'])(
    'does not match a display name or backend name as the selected key: %s',
    async (name) => {
      mocks.get.mockReturnValue({
        enabled: true,
        models: { [name]: { enabled: true } },
      });
      expect(await resolveDynamicTurnLimits(model)).toBeUndefined();
    },
  );

  // 【補足】1. resolveDynamicTurnLimits() は毎回 ensureConfigReadyForRequest() を待ってから値を読む（モック内で値を用意しているので、待たなければ値が無い）。
  // 2. limits 省略時は既定の [24, 48, 96, 192, 384]。
  // 3. 一覧に無いモデルや、source: 'custom'（ユーザー定義のカスタムモデル）は対象外で undefined。
  // テスト内で 3 回呼ぶが ready の呼び出しが 2 回なのは、source が Qoder プロバイダー以外（'custom'）のモデルは
  // 準備待ちの前に即 undefined を返すため（dynamicTurnBudget.ts の resolveDynamicTurnLimits() 冒頭の判定）。
  it('waits for current configuration and applies default cumulative limits only to listed models', async () => {
    mocks.ready.mockImplementation(async () => {
      mocks.get.mockReturnValue({
        enabled: true,
        models: { qmodel_38max: { enabled: true } },
      });
    });
    expect(await resolveDynamicTurnLimits(model)).toEqual([24, 48, 96, 192, 384]);
    expect(
      await resolveDynamicTurnLimits(testProviderModel('other')),
    ).toBeUndefined();
    expect(
      await resolveDynamicTurnLimits({ ...model, source: 'custom' }),
    ).toBeUndefined();
    expect(mocks.ready).toHaveBeenCalledTimes(2);
  });

  // 【補足】毎回設定を読み直す一方、返した配列は設定のコピーなので、元の配列を後から書き換えても過去の結果（snapshot）は変わらないことを確認する。
  // JSON 文字列の設定も読め、設定が消えれば undefined に戻る。
  it('reads JSON configuration afresh without changing a previous query snapshot', async () => {
    const limits = [2, 4, 7];
    mocks.get.mockReturnValue({
      enabled: true,
      models: { qmodel_38max: { enabled: true, limits } },
    });
    const snapshot = await resolveDynamicTurnLimits(model);
    limits[0] = 1;
    expect(snapshot).toEqual([2, 4, 7]);
    mocks.get.mockReturnValue(
      JSON.stringify({
        enabled: true,
        models: { qmodel_38max: { enabled: true, limits: [3, 8] } },
      }),
    );
    expect(await resolveDynamicTurnLimits(model)).toEqual([3, 8]);
    mocks.get.mockReturnValue(undefined);
    expect(await resolveDynamicTurnLimits(model)).toBeUndefined();
  });

  // 【補足】無効になる設定の網羅: 値なし・型違い・全体の enabled が false/文字列・models が無い/配列・キーに空白付き、
  // モデル個別ポリシーが不正、limits が空・0 を含む・昇順でない（同値含む）・小数・文字列・Infinity・安全な整数範囲外 など。
  // スプレッド構文 `...[...].map(...)` で、配列から生成したケースを一覧に展開している。
  it.each([
    undefined,
    null,
    '',
    'invalid',
    true,
    [],
    {},
    { enabled: false, models: { qmodel_38max: { enabled: true } } },
    { enabled: 'true', models: { qmodel_38max: { enabled: true } } },
    { enabled: true },
    { enabled: true, models: [] },
    { enabled: true, models: ['qmodel_38max'], limits: [14, 24, 47] },
    { enabled: true, models: { ' qmodel_38max': { enabled: true } } },
    ...[null, [], {}, true, { enabled: false }, { enabled: 'true' }].map(
      (policy) => ({ enabled: true, models: { qmodel_38max: policy } }),
    ),
    ...[
      null,
      [],
      [0, 2],
      [2, 2],
      [3, 2],
      [1.5, 2],
      ['14', 24],
      [Infinity],
      [Number.MAX_SAFE_INTEGER + 1],
    ].map((limits) => ({
      enabled: true,
      models: { qmodel_38max: { enabled: true, limits } },
    })),
  ])('disables missing or malformed configuration: %j', async (config) => {
    mocks.get.mockReturnValue(config);
    expect(await resolveDynamicTurnLimits(model)).toBeUndefined();
  });

  // 【補足】1 つの設定内でモデルごとの有効化と上限が独立に扱われること、
  // 設定オブジェクトを書き換えると次回呼び出しで反映され（キャッシュしない）、全体の enabled:false で全モデルが無効になることを確認する。
  it('isolates model switches and cumulative limits in one resolved configuration', async () => {
    const config = {
      enabled: true,
      models: {
        qmodel_38max: { enabled: true, limits: [24, 36, 60] },
        ultimate: { enabled: false, limits: [32, 48, 72] },
      },
    };
    mocks.get.mockReturnValue(config);
    const ultimate = testProviderModel('ultimate');
    expect(await resolveDynamicTurnLimits(model)).toEqual([24, 36, 60]);
    expect(await resolveDynamicTurnLimits(ultimate)).toBeUndefined();
    config.models.ultimate.enabled = true;
    expect(await resolveDynamicTurnLimits(ultimate)).toEqual([32, 48, 72]);
    expect(await resolveDynamicTurnLimits(model)).toEqual([24, 36, 60]);
    config.enabled = false;
    expect(await resolveDynamicTurnLimits(model)).toBeUndefined();
    expect(await resolveDynamicTurnLimits(ultimate)).toBeUndefined();
  });

  // 【補足】不正な上限（降順の [48, 32]）を持つモデルだけが無効になり、他モデルは影響を受けないこと、
  // 'constructor' や '__proto__' のようなプロトタイプ由来のプロパティ名で誤ってヒットしないことを確認する。
  it('disables only the invalid model and does not match inherited property names', async () => {
    mocks.get.mockReturnValue({
      enabled: true,
      models: {
        qmodel_38max: { enabled: true, limits: [24, 36, 60] },
        ultimate: { enabled: true, limits: [48, 32] },
      },
    });
    expect(await resolveDynamicTurnLimits(model)).toEqual([24, 36, 60]);
    expect(
      await resolveDynamicTurnLimits(testProviderModel('ultimate')),
    ).toBeUndefined();
    expect(
      await resolveDynamicTurnLimits(testProviderModel('constructor')),
    ).toBeUndefined();
    expect(
      await resolveDynamicTurnLimits(testProviderModel('__proto__')),
    ).toBeUndefined();
  });

  // 【補足】グレー（段階的展開）設定が差し替えられたとき、削除されたモデルのポリシーを内部に残さないことを確認する。
  it('replaces a gray configuration without retaining a removed model policy', async () => {
    mocks.get.mockReturnValue({
      enabled: true,
      models: { ultimate: { enabled: true, limits: [32, 48, 72] } },
    });
    const ultimate = testProviderModel('ultimate');
    const previous = await resolveDynamicTurnLimits(ultimate);
    mocks.get.mockReturnValue({
      enabled: true,
      models: { qmodel_38max: { enabled: true, limits: [24, 36, 60] } },
    });
    expect(await resolveDynamicTurnLimits(ultimate)).toBeUndefined();
    expect(await resolveDynamicTurnLimits(model)).toEqual([24, 36, 60]);
    expect(previous).toEqual([32, 48, 72]);
  });

  // 【補足】中断済みの AbortSignal を渡すと、準備待ちが中断理由（signal.reason）で reject し、
  // それがそのまま呼び出し元に伝わること、設定値は読みに行かないことを確認する。
  it('propagates cancellation while waiting for configuration', async () => {
    const signal = AbortSignal.abort();
    mocks.ready.mockRejectedValue(signal.reason);
    await expect(resolveDynamicTurnLimits(model, signal)).rejects.toBe(
      signal.reason,
    );
    expect(mocks.ready).toHaveBeenCalledWith({ signal });
    expect(mocks.get).not.toHaveBeenCalled();
  });

  // 【補足】設定の準備に失敗したら、例外を投げずに undefined（動的予算を適用しない＝既存の上限のまま）を返し、
  // 古い可能性のある値を読まないことを確認する。
  it('keeps existing limits when configuration readiness fails', async () => {
    mocks.ready.mockRejectedValue(new Error('Configuration unavailable'));
    mocks.get.mockReturnValue({
      enabled: true,
      models: { qmodel_38max: { enabled: true } },
    });
    expect(await resolveDynamicTurnLimits(model)).toBeUndefined();
    expect(mocks.get).not.toHaveBeenCalled();
  });
});
