/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./backgroundWindDownPolicy.ts の readPrintBackgroundWindDownPolicy() の
// テスト。ヘッドレス（-p / print）実行の終了時、バックグラウンドタスクの完了をどれだけ待つかを
// 環境変数 <ブランド>CLI_PRINT_BG_WAIT_CEILING_MS から読む（呼び出し元: ./headlessSession.ts）。
// - 未設定・不正値 → 既定ポリシー（待機上限 600 秒＋ハード上限 10 秒）
// - 0 以上の正しい整数 → その値だけを使い、既定のハード上限は付けない（0 は無期限）
// - 環境変数名はブランド接頭辞（QWEN_ / EXAMPLE_ など）から作り、他ブランドの変数は無視

// 【補足】BRAND_FIXED_ENV_PREFIX をゲッター付きでモックし、テストごとに brand.prefix を
// 書き換えるとモック値が変わるようにしている（vi.hoisted でモックファクトリーから参照可能にする）。
const brand = vi.hoisted(() => ({ prefix: 'QWEN_' }));
vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  get BRAND_FIXED_ENV_PREFIX() {
    return brand.prefix;
  },
}));

// 【補足】接頭辞を設定 → vi.resetModules() でモジュールキャッシュを捨てる → 動的 import で
// 読み直す、という手順で、モジュール読み込み時に決まる環境変数名を接頭辞ごとに作り直す。
async function readPolicy(prefix: string, env: NodeJS.ProcessEnv) {
  brand.prefix = prefix;
  // The environment variable name is derived once when the module is loaded.
  // 環境変数名はモジュールの読み込み時に一度だけ組み立てる。
  vi.resetModules();
  const { readPrintBackgroundWindDownPolicy } = await import(
    './backgroundWindDownPolicy.js'
  );
  return readPrintBackgroundWindDownPolicy(env);
}

afterEach(() => vi.resetModules());

// 【補足】各行は [接頭辞, 読まれるべき変数名, 無視されるべき他ブランドの変数名]。
// 不正値の例: 空文字、単位付き '10s'、負数、小数、前後空白、安全な整数範囲を超える巨大値。
describe.each([
  ['QWEN_', 'QWENCLI_PRINT_BG_WAIT_CEILING_MS', 'EXAMPLECLI_PRINT_BG_WAIT_CEILING_MS'],
  ['EXAMPLE_', 'EXAMPLECLI_PRINT_BG_WAIT_CEILING_MS', 'QWENCLI_PRINT_BG_WAIT_CEILING_MS'],
])('print background wait policy for %s', (prefix, envName, otherBrandEnvName) => {
  it.each([undefined, '', '10s', '-1', '1.5', ' 30000 ', '99999999999999999999'])(
    'retains the default hard bound for unset or invalid value %j',
    async (raw) => {
      expect(await readPolicy(prefix, { [envName]: raw })).toEqual({
        waitCeilingMs: 600_000,
        boundMs: 10_000,
      });
    },
  );

  it.each([
    ['0', 0],
    ['1500', 1500],
    ['30000', 30_000],
    ['1800000', 1_800_000],
  ])('uses explicit value %s without the default hard bound', async (raw, expected) => {
    expect(await readPolicy(prefix, { [envName]: raw })).toEqual({
      waitCeilingMs: expected,
    });
  });

  it('ignores the other brand variable', async () => {
    expect(await readPolicy(prefix, { [otherBrandEnvName]: '30000' })).toEqual({
      waitCeilingMs: 600_000,
      boundMs: 10_000,
    });
  });
});
