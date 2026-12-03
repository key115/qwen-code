/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: async_user_interaction 機能ゲート（./asyncUserInteraction.ts）のテスト。
// このゲートは「ユーザーへの問い合わせを非同期に扱う機能」を有効にするかを決め、既定は有効。
// モックは使わず、本物の EnvConfigService を installConfigService() で導入して環境変数の値ごとの解釈を確認する。
import { afterEach, describe, expect, it } from 'vitest';
import { EnvConfigService } from '../env-config-service.js';
import { installConfigService, stopConfigService } from '../index.js';
import { isAsyncUserInteractionFeatureGateEnabled } from './asyncUserInteraction.js';

// 【補足】設定ソースはプロセス内シングルトンなので、テストごとに stopConfigService() で外して次のテストで入れ直せるようにする。
afterEach(() => stopConfigService());

describe('async_user_interaction feature gate', () => {
  // 【補足】ソース未導入（getConfigValue() が undefined）でも `?? true` により有効扱いになることを確認する。
  it('defaults to enabled before a config source is installed', () => {
    expect(isAsyncUserInteractionFeatureGateEnabled()).toBe(true);
  });

  // 【補足】環境変数値 → 判定結果の表。undefined は EnvConfigService の既定（{"enabled":true}）、
  // 'false'/'0'/'' は明示的な無効、'invalid-json' は解釈不能なので既定の true に戻る。
  // `as const` は配列をタプル（各要素の型が固定された読み取り専用配列）として推論させ、value/expected の型を正確にする。
  it.each([
    [undefined, true],
    ['{"enabled":true}', true],
    ['{"enabled":false}', false],
    ['false', false],
    ['0', false],
    ['', false],
    ['invalid-json', true],
  ] as const)('resolves environment value %s to %s', (value, expected) => {
    installConfigService(
      new EnvConfigService({
        environment: { QWEN_CONFIG_ASYNC_USER_INTERACTION: value },
      }),
    );
    expect(isAsyncUserInteractionFeatureGateEnabled()).toBe(expected);
  });
});
