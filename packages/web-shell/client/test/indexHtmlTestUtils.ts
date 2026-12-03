/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// 【補足】このファイルの役割: `client/index.html` を文字列として読み込み、その中のインライン `<script>` を
// 取り出すテスト用ユーティリティ。index.html にはバンドル前に実行される起動スクリプト（テーマ適用や
// 起動エラー表示など）が直書きされており、それを単体テストで評価するために使う。
// 主な利用元: client/index-html.test.ts、client/index-html-boot.test.ts、client/main.test.tsx。

/** The literal text of `client/index.html`. （`client/index.html` のテキストそのもの） */
export function readIndexHtml(): string {
  return readFileSync(resolve(__dirname, '../index.html'), 'utf8');
}

/**
 * Extract an inline `<script>` body from `client/index.html` by a marker
 * substring. Shared by the inline-script unit tests so the HTML-parsing
 * logic lives in one place.
 *
 * Lives under `client/test/` rather than beside the source it tests: it
 * reaches for `node:fs`, and `client/test/**` is excluded from the library
 * declaration build, so it never lands in the published type surface of a
 * browser-targeted package.
 *
 * 日本語
 * `client/index.html` から、目印（marker）となる部分文字列を含むインライン `<script>` の本文を取り出す。
 * HTML を解析するロジックを 1 か所にまとめるため、インラインスクリプトを扱う複数の単体テストで共有している。
 *
 * テスト対象のソースの隣ではなく `client/test/` に置いている理由: `node:fs` を使っており、
 * `client/test/**` はライブラリの型宣言ビルドから除外されているため、ブラウザ向けパッケージの
 * 公開型（published type surface）に紛れ込むことがない。
 */
export function extractInlineScript(marker: string): string {
  const html = readIndexHtml();
  // 【補足】`<script ...>本文</script>` をすべて抜き出し（[\s\S]*? は改行も含む最短一致）、
  // marker を含む最初のスクリプト本文を返す。見つからなければ例外でテストを失敗させる。
  const script = Array.from(
    html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g),
  )
    .map((match) => match[1] ?? '')
    .find((source) => source.includes(marker));

  if (!script) throw new Error(`Inline script not found: ${marker}`);
  return script;
}
