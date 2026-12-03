/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: code_mode 機能ゲート（./codeMode.ts）のテスト。
// Code Mode（codemode/ 配下の機能）を使えるか（enabled）と、ユーザー設定が無いときの既定モード（defaultMode: 'off' | 'on' | 'only'）を、
// リモートのゲート値と環境変数 QWEN_ENABLE_CODE_MODE（CODE_MODE_FEATURE_ENV）の組み合わせから決める。
// 利用元は config/config.ts。設定サービスとログをモックしている。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_MODE_FEATURE_ENV,
  CODE_MODE_FEATURE_GATE,
  getCodeModeFeatureConfig,
  registerCodeModeFeature,
} from './codeMode.js';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: { log: mocks.log },
}));

// 【補足】各テストの前にモックを初期化し、開発者の環境に QWEN_ENABLE_CODE_MODE があっても影響しないよう未設定にする。
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv(CODE_MODE_FEATURE_ENV, undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('code_mode feature gate', () => {
  const on = { enabled: true, defaultMode: 'on' };
  const off = { enabled: false, defaultMode: 'off' };
  const remoteOnly = { enabled: true, defaultMode: 'only' };

  // 【補足】環境変数（env）とリモートゲート（gate）の組み合わせ表。ルールは次のとおり:
  // 1. env が真（'1' / 'true' / 前後空白・大文字も可）→ リモートが無効でも enabled: true。defaultMode はリモートの有効な値、無ければ 'on'。
  // 2. env が偽（'0' / 'false'）→ enabled: false に強制。ただしリモートの defaultMode は保持する。
  // 3. env が空文字や解釈不能 → 環境変数は無視してリモートの値に従う（リモートも無ければ off）。
  // リモートの不正な defaultMode（'invalid'）は 'off' に補正される。
  it.each([
    { env: '1', gate: undefined, expected: on },
    { env: 'true', gate: undefined, expected: on },
    { env: ' TRUE ', gate: undefined, expected: on },
    { env: '', gate: undefined, expected: off },
    { env: '0', gate: undefined, expected: off },
    { env: 'false', gate: undefined, expected: off },
    { env: 'invalid', gate: undefined, expected: off },
    { env: '1', gate: false, expected: on },
    { env: '1', gate: { enabled: false }, expected: on },
    { env: '1', gate: '{"enabled":false}', expected: on },
    { env: '1', gate: null, expected: on },
    { env: '1', gate: {}, expected: on },
    { env: '1', gate: 'invalid', expected: on },
    {
      env: '1',
      gate: { enabled: true, defaultMode: 'off' },
      expected: { enabled: true, defaultMode: 'off' },
    },
    { env: '1', gate: { enabled: true, defaultMode: 'on' }, expected: on },
    { env: '1', gate: remoteOnly, expected: remoteOnly },
    {
      env: '1',
      gate: { enabled: true, defaultMode: 'invalid' },
      expected: { enabled: true, defaultMode: 'off' },
    },
    { env: '0', gate: remoteOnly, expected: { ...remoteOnly, enabled: false } },
    {
      env: 'false',
      gate: remoteOnly,
      expected: { ...remoteOnly, enabled: false },
    },
    {
      env: ' FALSE ',
      gate: remoteOnly,
      expected: { ...remoteOnly, enabled: false },
    },
    { env: '', gate: remoteOnly, expected: remoteOnly },
    { env: 'invalid', gate: remoteOnly, expected: remoteOnly },
  ])(
    'resolves the environment override against the remote gate: %j',
    ({ env, gate, expected }) => {
      vi.stubEnv(CODE_MODE_FEATURE_ENV, env);
      mocks.getConfigValue.mockReturnValue(gate);
      expect(getCodeModeFeatureConfig()).toEqual(expected);
    },
  );

  // 【補足】環境変数が無い場合、値が無い・false・壊れた値・enabled が boolean でない値などはすべて無効になり、
  // かつ 'code_mode' キーで設定サービスを参照していることを確認する。
  it.each([
    undefined,
    null,
    false,
    'false',
    { enabled: false },
    '{"enabled":false}',
    {},
    [],
    'invalid',
    { enabled: 'invalid' },
  ])('disables missing, false or malformed values: %j', (value) => {
    mocks.getConfigValue.mockReturnValue(value);
    expect(getCodeModeFeatureConfig().enabled).toBe(false);
    expect(mocks.getConfigValue).toHaveBeenCalledWith(CODE_MODE_FEATURE_GATE);
  });

  // 【補足】true / 'true' / '1' / { enabled: true } / JSON 文字列はすべて有効扱い。defaultMode を指定していなければ 'off'。
  it.each([true, 'true', '1', { enabled: true }, '{"enabled":true}'])(
    'accepts enabled ConfigService values: %j',
    (value) => {
      mocks.getConfigValue.mockReturnValue(value);
      expect(getCodeModeFeatureConfig().enabled).toBe(true);
      expect(getCodeModeFeatureConfig().defaultMode).toBe('off');
    },
  );

  // 【補足】リモートの defaultMode（'off' / 'on' / 'only'）はオブジェクトでも JSON 文字列でもそのまま読めることを確認する。
  it.each(['off', 'on', 'only'] as const)(
    'reads the remote defaultMode %s from objects and JSON',
    (defaultMode) => {
      const config = { enabled: true, defaultMode };
      for (const value of [config, JSON.stringify(config)]) {
        mocks.getConfigValue.mockReturnValue(value);
        expect(getCodeModeFeatureConfig()).toEqual(config);
      }
    },
  );

  // 【補足】defaultMode が省略・不正（型違いや空文字など）のときは 'off' に落ちることを確認する。
  it.each([undefined, null, true, 1, '', 'invalid'])(
    'falls back to off for an omitted or invalid defaultMode: %j',
    (defaultMode) => {
      mocks.getConfigValue.mockReturnValue({ enabled: true, defaultMode });
      expect(getCodeModeFeatureConfig()).toEqual({
        enabled: true,
        defaultMode: 'off',
      });
    },
  );

  // 【補足】defaultMode だけ指定され enabled が無い場合、機能そのもの（マスタースイッチ）は無効のままであることを確認する。
  it('keeps the master switch disabled when only a defaultMode is supplied', () => {
    mocks.getConfigValue.mockReturnValue({ defaultMode: 'on' });
    expect(getCodeModeFeatureConfig()).toEqual({
      enabled: false,
      defaultMode: 'on',
    });
  });

  // 【補足】有効値をキャッシュして持ち続けず、毎回最新の値で判定することを確認する（無効化や削除が即座に反映される）。
  it('does not retain an enabled value after the source changes or removes it', () => {
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(getCodeModeFeatureConfig().enabled).toBe(true);
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(getCodeModeFeatureConfig().enabled).toBe(false);
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(getCodeModeFeatureConfig().enabled).toBe(true);
    mocks.getConfigValue.mockReturnValue({ enabled: false });
    expect(getCodeModeFeatureConfig().enabled).toBe(false);
  });

  // 【補足】registerCodeModeFeature() は 'code_mode' を購読し、変更を受け取るたびに「解決後の設定」を診断ログに出すことを確認する。
  it('subscribes to rollout changes for diagnostics', () => {
    registerCodeModeFeature();
    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      CODE_MODE_FEATURE_GATE,
      expect.any(Function),
    );
    const listener = mocks.subscribeConfigValue.mock.calls[0][1];
    listener({ enabled: true, defaultMode: 'only' });
    expect(mocks.log).toHaveBeenLastCalledWith(
      '[config-service] code_mode feature gate value received',
      { enabled: true, defaultMode: 'only' },
    );
    listener(undefined);
    expect(mocks.log).toHaveBeenLastCalledWith(
      '[config-service] code_mode feature gate value received',
      { enabled: false, defaultMode: 'off' },
    );
  });
});
