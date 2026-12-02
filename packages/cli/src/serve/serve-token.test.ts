/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveServeToken, resolveRemoteServeToken } from './serve-token.js';

// 【補足】このファイルの役割: packages/cli/src/serve/serve-token.ts の 2 関数を検証する。
// - resolveRemoteServeToken(): 非ループバック（外部公開）バインドで、オプションも環境変数もない場合だけ
//   ランダムトークンを自動生成する（run-qwen-serve.ts の起動処理から呼ばれる）。
// - resolveServeToken(): CLI オプション → 環境変数の順で選び、前後空白を除去する。生成はしない。

// Passing `undefined` as the environmentToken argument falls through to the
// default parameter, which reads the real process env; pin it empty so an
// ambient QWEN_SERVER_TOKEN cannot flip the generation decisions.
// 日本語
// environmentToken 引数に `undefined` を渡すと既定値引数（default parameter）にフォールバックし、
// 実際の process.env を読んでしまう。そこで環境変数を空に固定し、実行環境にたまたま設定された
// QWEN_SERVER_TOKEN によって生成の判断が変わらないようにする。
// 【補足】vi.stubEnv で差し替えた環境変数は afterEach の vi.unstubAllEnvs() で元に戻す。
afterEach(() => {
  vi.unstubAllEnvs();
});

// 【補足】自動生成の条件を網羅的に確認する:
// - リモート（loopback=false）かつ供給元なし → 22 文字の base64url（16 バイト乱数）を生成し、毎回異なる値になる
// - ループバック（loopback=true）→ 生成しない（ローカルはトークン無し運用を維持）
// - 空文字オプション '' は「明示的に空」と扱い、環境変数より優先されて結果は token なし
// - 空白だけの環境変数も「供給あり」とみなされ生成されないが、トリム後空なので token なし
// - オプションは前後空白を除去して採用
it('generates fresh strong credentials only for remote binds with absent sources', () => {
  vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
  const first = resolveRemoteServeToken(undefined, false, undefined);
  expect(first.generated).toBe(true);
  expect(first.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(resolveRemoteServeToken(undefined, false, undefined).token).not.toBe(
    first.token,
  );
  expect(resolveRemoteServeToken(undefined, true, undefined)).toEqual({
    token: undefined,
    generated: false,
  });
  expect(resolveRemoteServeToken('', false, 'env')).toEqual({
    token: undefined,
    generated: false,
  });
  expect(resolveRemoteServeToken(undefined, false, ' ')).toEqual({
    token: undefined,
    generated: false,
  });
  expect(resolveRemoteServeToken(' flag ', false, 'env')).toEqual({
    token: 'flag',
    generated: false,
  });
});

// 【補足】環境変数で与えたトークンは、トリムされたうえでそのまま使われ、生成フラグは立たないこと。
it('passes a supplied environment token through without generating', () => {
  expect(resolveRemoteServeToken(undefined, false, ' env-token ')).toEqual({
    token: 'env-token',
    generated: false,
  });
});

// 【補足】resolveServeToken() の優先順位とトリム動作。'' や空白のみのオプションは `??` の性質上
// 環境変数より優先され、結果は undefined（トークン無し）になる点が既存デーモンの仕様。
describe('resolveServeToken', () => {
  it('prefers and trims the CLI option', () => {
    expect(resolveServeToken('  from-option  ', 'from-env')).toBe(
      'from-option',
    );
  });

  it('trims the environment fallback', () => {
    expect(resolveServeToken(undefined, '  from-env\n')).toBe('from-env');
  });

  it('keeps an explicitly empty option ahead of the environment', () => {
    expect(resolveServeToken('', 'from-env')).toBeUndefined();
    expect(resolveServeToken('   ', 'from-env')).toBeUndefined();
  });
});
