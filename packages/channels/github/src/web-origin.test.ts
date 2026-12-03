/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveGithubWebOrigin } from './web-origin.js';

// 【補足】このファイルの役割: web-origin.ts の resolveGithubWebOrigin()（設定値 baseUrl =
// GitHub REST API のルート URL から、PR やコメントへのリンクに使う Web 画面のオリジンを求める関数）
// の単体テスト。この結果は GithubAdapter.ts のリンク生成や、
// packages/cli/src/serve/channel-link-meta.ts がブラウザへ送るリンクメタデータに使われる。
// 変換を誤るとユーザーに表示される PR/コメントへのリンクが 404 になるため、
// github.com / GHE Server / GHE Cloud（.ghe.com テナント）の各形式を表形式で網羅している。

describe('resolveGithubWebOrigin', () => {
  // 【補足】it.each は表駆動テスト（JUnit の @ParameterizedTest に相当）。各行が
  // [入力 baseUrl, 期待されるオリジン]。テスト名の %j は入力を JSON 表記、%s は文字列で埋め込む。
  // 未設定・空白のみ → github.com、末尾の /api/v3 やスラッシュの除去、ポート番号の保持、
  // api.<tenant>.ghe.com → <tenant>.ghe.com の変換をそれぞれ確認している。
  it.each([
    [undefined, 'https://github.com'],
    ['', 'https://github.com'],
    ['   ', 'https://github.com'],
    ['https://api.github.com', 'https://github.com'],
    ['https://api.github.com/', 'https://github.com'],
    // baseUrl is env-resolvable, so stray whitespace is reachable.
    // baseUrl は環境変数から解決できるため、余分な空白が混入するケースが現実に起こり得る。
    [' https://api.github.com/ ', 'https://github.com'],
    ['https://ghe.example.com/api/v3', 'https://ghe.example.com'],
    ['https://ghe.example.com/api/v3/', 'https://ghe.example.com'],
    ['https://ghe.example.com/', 'https://ghe.example.com'],
    ['https://ghe.example.com:8443/api/v3', 'https://ghe.example.com:8443'],
    ['https://api.tenant.ghe.com', 'https://tenant.ghe.com'],
    ['https://api.tenant.ghe.com/', 'https://tenant.ghe.com'],
    // A self-hosted GHE Server may serve web and API from an api.-prefixed
    // host; only single-label .ghe.com tenants are remapped.
    // 自前ホストの GHE Server は、Web と API を api. で始まる同一ホストで提供していることがある。
    // そのため変換対象は .ghe.com 直下の 1 ラベルのテナントだけで、このケースは変換しない。
    ['https://api.ghe.example.com/api/v3', 'https://api.ghe.example.com'],
  ])('maps %j to %s', (baseUrl, expected) => {
    expect(resolveGithubWebOrigin(baseUrl)).toBe(expected);
  });

  // 【補足】呼び出し側は `${origin}/owner/repo/pull/1` のようにパスを連結するため、
  // 末尾にスラッシュが残ると `//owner` になってしまう。スラッシュが複数続く入力でも
  // 末尾スラッシュが残らないことを確認する。
  it('never emits a trailing slash that would double the path separator', () => {
    for (const baseUrl of [
      'https://api.github.com///',
      'https://ghe.example.com//',
    ]) {
      expect(resolveGithubWebOrigin(baseUrl).endsWith('/')).toBe(false);
    }
  });
});
