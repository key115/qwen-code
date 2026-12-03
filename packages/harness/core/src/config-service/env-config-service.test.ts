/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: EnvConfigService 単体の振る舞いを検証するテスト。
// - 設定キー（cloud_remote / modelStreamTimeout / feature.flag など）が QWEN_CONFIG_<大文字スネークケース> の環境変数に対応すること
// - 値をキャッシュせず毎回読むこと、明示値が既定値より優先されること
// - 既知の機能ゲート以外のキー（'__proto__' 等の危険な名前を含む）は undefined になること
// - start/stop/購読解除が何度呼ばれても安全（冪等: idempotent）であること
// 実装: ./env-config-service.ts。process.env を汚さないよう、テストでは environment オブジェクトを差し替えている。
import { describe, expect, it, vi } from 'vitest';
import { EnvConfigService } from './env-config-service.js';

describe('EnvConfigService', () => {
  // 【補足】snake_case（cloud_remote）、camelCase（modelStreamTimeout）、ドット区切り（feature.flag）の
  // いずれのキー表記も、同じ QWEN_CONFIG_<UPPER_SNAKE> 形式に変換されることを確認する。
  it('reads raw values using QWEN_CONFIG upper-snake-case keys', () => {
    const source = new EnvConfigService({
      environment: {
        QWEN_CONFIG_CLOUD_REMOTE: 'enabled',
        QWEN_CONFIG_MODEL_STREAM_TIMEOUT: '3000',
        QWEN_CONFIG_FEATURE_FLAG: 'true',
      },
    });

    expect(source.getValue('cloud_remote')).toBe('enabled');
    expect(source.getValue('modelStreamTimeout')).toBe('3000');
    expect(source.getValue('feature.flag')).toBe('true');
    expect(source.getValue('missing')).toBeUndefined();
  });

  // 【補足】stop() でリスナーが全消去された後に解除関数を 2 回呼んでも例外にならないこと（後片付けの安全性）を確認する。
  it('makes unsubscribe idempotent after stop', async () => {
    const source = new EnvConfigService();
    const unsubscribe = source.onValueChange('cloud_remote', vi.fn());

    await source.stop();
    unsubscribe();
    unsubscribe();
  });

  // 【補足】コンストラクタ時点でスナップショットを取らず、getValue() のたびに environment を読むことを確認する。
  it('reads values live from the environment instead of caching at construction', () => {
    const environment: NodeJS.ProcessEnv = {};
    const source = new EnvConfigService({ environment });

    expect(source.getValue('cloud_remote')).toBeUndefined();

    environment['QWEN_CONFIG_CLOUD_REMOTE'] = 'enabled';
    expect(source.getValue('cloud_remote')).toBe('enabled');
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%j は値を JSON 表記でテスト名に埋め込む。
  // 'false'・'0'・空文字・無効 JSON など「既定値とは違う／壊れた」値でも、明示設定されていればそのまま返す
  // （解釈は利用側に任せる）こと、そして環境変数を消すと既定の JSON に戻ることを確認する。
  it.each(['false', '0', '', '{"enabled":false}', 'invalid-json'])(
    'preserves an explicit feature environment value: %j',
    (value) => {
      const environment = { QWEN_CONFIG_AUTO_MEMORY_POLICY: value };
      const source = new EnvConfigService({ environment });

      expect(source.getValue('auto_memory_policy')).toBe(value);

      // 【補足】`as NodeJS.ProcessEnv` は型アサーション。リテラルから推論された型のままだと delete がプロパティ必須扱いで
      // 型エラーになるため、任意キーを持つ型として扱わせている。
      delete (environment as NodeJS.ProcessEnv)[
        'QWEN_CONFIG_AUTO_MEMORY_POLICY'
      ];
      expect(
        JSON.parse(source.getValue<string>('auto_memory_policy')!),
      ).toEqual({
        enabled: true,
        extraction_every_n_turns: 1,
      });
    },
  );

  // 【補足】機能ゲート以外の設定（agents_md_size_policy など）や未知キーは既定値を持たず undefined であること。
  // 'constructor' や '__proto__' はオブジェクトのプロトタイプ由来のプロパティ名で、素朴に obj[key] で引くと
  // 値が返ってしまう。実装が Object.hasOwn で防いでいることをここで保証している。
  it('keeps non-feature configuration and unknown keys absent', () => {
    const source = new EnvConfigService({ environment: {} });

    for (const key of [
      'agents_md_size_policy',
      'dynamic_commands',
      'prompt_policy',
      'webfetch_model_policy',
      'unknown_feature',
      'constructor',
      '__proto__',
    ]) {
      expect(source.getValue(key)).toBeUndefined();
    }
  });

  // 【補足】EnvConfigService は起動・停止で何もしないので、何度呼んでも resolve（undefined）すること。
  it('treats start and stop as idempotent lifecycle no-ops', async () => {
    const source = new EnvConfigService();

    await expect(source.start()).resolves.toBeUndefined();
    await expect(source.start()).resolves.toBeUndefined();
    await expect(source.stop()).resolves.toBeUndefined();
    await expect(source.stop()).resolves.toBeUndefined();
  });

  // 【補足】onError() は失敗し得ないので何もしない解除関数を返す。それが呼び出し可能で複数回呼んでも例外にならないこと。
  it('returns a callable no-op unsubscribe from onError', () => {
    const source = new EnvConfigService();

    const unsubscribe = source.onError(() => {});
    expect(() => {
      unsubscribe();
      unsubscribe();
    }).not.toThrow();
  });

  // 【補足】stop() を呼ぶ前に購読解除を 2 回しても例外にならないこと（解除関数の冪等性）。
  it('supports unsubscribing before stop without throwing', () => {
    const source = new EnvConfigService();
    const unsubscribe = source.onValueChange('cloud_remote', vi.fn());

    expect(() => {
      unsubscribe();
      unsubscribe();
    }).not.toThrow();
  });
});
