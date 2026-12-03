/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model_request_zstd 機能ゲート（./modelRequestZstd.ts）のテスト。
// モデル API へのリクエストボディを zstd（Zstandard）圧縮するかを決める設定で、項目は
// enabled（有効/無効）・transports（対象の通信経路。現在は 'legacy' のみ）・min_body_chars（圧縮する最小サイズ）・level（圧縮レベル 1〜22）。
// QCS（リモート設定サービス）の値を基本に、環境変数 QWEN_ZSTD_REQUEST_BODIES / _LEVEL / _MIN_CHARS で個別に上書きできる。
// 戻り値の source は値の出所（'default' / 'qcs' / 'env'）を示す。不正値は直前の有効値を保持し、警告は値ごとに 1 回だけ出す。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: { warn: mocks.warn, log: vi.fn() },
}));

describe('model request zstd policy', () => {
  let feature: typeof import('./modelRequestZstd.js');
  // 【補足】各テストの前にモジュールを読み直し（内部の「直前の有効値」や警告済みの記録をリセット）、
  // 開発者の環境に残る zstd 関連の環境変数を未設定に固定する。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.getConfigValue.mockReturnValue(undefined);
    for (const name of [
      'QWEN_ZSTD_REQUEST_BODIES',
      'QWEN_ZSTD_REQUEST_BODY_LEVEL',
      'QWEN_ZSTD_REQUEST_BODY_MIN_CHARS',
    ])
      vi.stubEnv(name, undefined);
    feature = await import('./modelRequestZstd.js');
  });
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】設定が何も無ければ無効・対象 'legacy'・最小 4096 文字（UTF-16 コード単位）・レベル 1 が既定値であることを確認する。
  it('defaults to disabled with a 4096-code-unit threshold and level 1', () => {
    expect(feature.getModelRequestZstdConfig()).toEqual({
      enabled: false,
      transports: ['legacy'],
      minBodyChars: 4096,
      level: 1,
      source: 'default',
    });
  });

  // 【補足】有効な圧縮レベルは QCS からも環境変数からも受け付け、環境変数で指定したときは source が 'env' になることを確認する。
  it.each([1, 3, 10, 22])(
    'accepts zstd level %s from QCS and the environment',
    (level) => {
      mocks.getConfigValue.mockReturnValue({ enabled: true, level });
      expect(feature.getModelRequestZstdConfig()).toMatchObject({
        level,
        source: 'qcs',
      });
      vi.stubEnv('QWEN_ZSTD_REQUEST_BODY_LEVEL', String(level));
      expect(feature.getModelRequestZstdConfig()).toMatchObject({
        level,
        source: 'env',
      });
    },
  );

  // 【補足】旧 gzip 圧縮の設定（環境変数・ゲートとも）が残っていても、zstd は有効にならないことを確認する。
  it('does not enable zstd from old gzip configuration', () => {
    vi.stubEnv('QODER_GZIP_REQUEST_BODIES', '1');
    mocks.getConfigValue.mockImplementation((key) =>
      key === 'model_request_gzip' ? { enabled: true } : undefined,
    );
    expect(feature.getModelRequestZstdConfig().enabled).toBe(false);
  });

  // 【補足】JSON 文字列の QCS 値を読めること、値が変われば次回の取得から反映される（ホット更新）一方で、
  // 以前に返したオブジェクト（snapshot）は書き換わらないことを確認する。
  it('reads QCS JSON and hot updates without changing an existing snapshot', () => {
    mocks.getConfigValue.mockReturnValue(
      JSON.stringify({
        enabled: true,
        transports: ['legacy'],
        min_body_chars: 8192,
        level: 3,
      }),
    );
    const snapshot = feature.getModelRequestZstdConfig();
    expect(snapshot).toMatchObject({
      enabled: true,
      transports: ['legacy'],
      minBodyChars: 8192,
      level: 3,
      source: 'qcs',
    });
    mocks.getConfigValue.mockReturnValue({ enabled: false });
    expect(feature.getModelRequestZstdConfig().enabled).toBe(false);
    expect(snapshot.enabled).toBe(true);
  });

  // 【補足】環境変数 QWEN_ZSTD_REQUEST_BODIES=1 は QCS の無効や空の transports を上書きして legacy で有効化し、
  // 数値の上書き（MIN_CHARS / LEVEL）はそれぞれ独立に適用されることを確認する。'0' なら QCS が有効でも無効化される。
  it('honors explicit enable for the legacy adapter and independent numeric overrides', () => {
    mocks.getConfigValue.mockReturnValue({
      enabled: false,
      transports: [],
      min_body_chars: 8192,
      level: 5,
    });
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODIES', '1');
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODY_MIN_CHARS', '1024');
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODY_LEVEL', '2');
    expect(feature.getModelRequestZstdConfig()).toEqual({
      enabled: true,
      transports: ['legacy'],
      minBodyChars: 1024,
      level: 2,
      source: 'env',
    });
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODIES', '0');
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(feature.getModelRequestZstdConfig().enabled).toBe(false);
  });

  // 【補足】有効化だけを環境変数で上書きした場合、数値（最小サイズ・レベル）は QCS の値を引き継ぐことを確認する。
  it('keeps QCS numeric values when only the enable override is set', () => {
    mocks.getConfigValue.mockReturnValue({
      enabled: false,
      min_body_chars: 16384,
      level: 4,
    });
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODIES', 'true');
    expect(feature.getModelRequestZstdConfig()).toMatchObject({
      enabled: true,
      minBodyChars: 16384,
      level: 4,
    });
  });

  // 【補足】enabled が boolean でない、レベルが範囲外（0・23）や小数、最小サイズが 0 や小数、未知の transport（'grpc'）、配列など
  // 不正な QCS 値が来たら、直前の有効なポリシー（enabled: true, level: 2）を保持することを確認する。
  it.each([
    { enabled: 'bad' },
    { level: 23 },
    { level: 0 },
    { level: 1.5 },
    { min_body_chars: 0 },
    { min_body_chars: 1.5 },
    { transports: ['grpc'] },
    [],
  ])('preserves the last valid policy on invalid QCS: %j', (invalid) => {
    mocks.getConfigValue.mockReturnValue({ enabled: true, level: 2 });
    feature.getModelRequestZstdConfig();
    mocks.getConfigValue.mockReturnValue(invalid);
    expect(feature.getModelRequestZstdConfig()).toMatchObject({
      enabled: true,
      level: 2,
    });
  });

  // 【補足】不正な環境変数（'bad'・0・-1）は無視して QCS の値を使い、警告は「変数ごとに 1 回」だけ出す
  // （2 回取得しても警告は 3 変数分の 3 回）ことを確認する。
  it('ignores invalid environment values and warns only once per value', () => {
    mocks.getConfigValue.mockReturnValue({
      enabled: true,
      level: 3,
      min_body_chars: 8192,
    });
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODIES', 'bad');
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODY_LEVEL', '0');
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODY_MIN_CHARS', '-1');
    for (let i = 0; i < 2; i++)
      expect(feature.getModelRequestZstdConfig()).toMatchObject({
        enabled: true,
        level: 3,
        minBodyChars: 8192,
        source: 'qcs',
      });
    expect(mocks.warn).toHaveBeenCalledTimes(3);
  });

  // 【補足】QCS からキーが削除された（undefined が届いた）場合は、直前の有効値ではなく無効の既定値に戻ることを確認する。
  // 不正値（保持）と削除（リセット）を区別している点が重要。
  it('restores disabled defaults when QCS removes the key or clears an identity', () => {
    feature.registerModelRequestZstdFeature();
    const listener = mocks.subscribeConfigValue.mock.calls[0][1];
    mocks.getConfigValue.mockReturnValue({ enabled: true, level: 3 });
    listener({ enabled: true, level: 3 });
    expect(feature.getModelRequestZstdConfig().enabled).toBe(true);
    mocks.getConfigValue.mockReturnValue(undefined);
    listener(undefined);
    expect(feature.getModelRequestZstdConfig()).toMatchObject({
      enabled: false,
      level: 1,
      source: 'default',
    });
  });

  // 【補足】購読コールバックを待たなくても、取得時に値が無ければ既定値（無効）に戻り、環境変数での有効化はすぐ効くことを確認する。
  it('resets a missing value on read even before the subscription runs', () => {
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(feature.getModelRequestZstdConfig().enabled).toBe(true);
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(feature.getModelRequestZstdConfig().enabled).toBe(false);
    vi.stubEnv('QWEN_ZSTD_REQUEST_BODIES', '1');
    expect(feature.getModelRequestZstdConfig().enabled).toBe(true);
  });

  // 【補足】'model_request_zstd' キーで購読し、廃止された 'http' transport は無視して 'legacy' だけ残すこと、
  // その後の不正な値（level: 'bad'）では直前の有効値を保持することを確認する。
  it('registers the gate and ignores the retired http transport', () => {
    feature.registerModelRequestZstdFeature();
    const [key, listener] = mocks.subscribeConfigValue.mock.calls[0];
    expect(key).toBe('model_request_zstd');
    const policy = { enabled: true, transports: ['legacy', 'http'] };
    mocks.getConfigValue.mockReturnValue(policy);
    listener(policy);
    mocks.getConfigValue.mockReturnValue({ level: 'bad' });
    listener({ level: 'bad' });
    expect(feature.getModelRequestZstdConfig()).toMatchObject({
      enabled: true,
      transports: ['legacy'],
    });
  });
});
