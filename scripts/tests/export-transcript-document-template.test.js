/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話記録（transcript）を HTML 文書としてエクスポートする際の
// テンプレート packages/web-templates/src/export-html/src/document-index.html を文字列として読み込み、
// 「スタイルシート（CSS）の読み込み失敗を確実に検知する仕組み」が壊れていないかを静的に検証する。
// ブラウザを起動せず、HTML 内のスクリプトの位置・nonce・内容を文字列検索で確かめるのが特徴。
// 関連: 同ディレクトリの document-main.tsx（描画側のガード）。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】ESM では CommonJS の __dirname が使えないため、import.meta.url（このファイルの URL）から
// ディレクトリを求め、2 階層上のリポジトリルートを得ている。
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const template = readFileSync(
  join(
    root,
    'packages',
    'web-templates',
    'src',
    'export-html',
    'src',
    'document-index.html',
  ),
  'utf8',
);

const STYLESHEET_ID = 'id="transcript-stylesheet"';

/**
 * The id the `<link>` actually carries, read back out of the template rather
 * than hard-coded. The same literal is spelled in three places — declared on
 * the `<link>`, compared by the `<head>` latch, compared by the body listener
 * — so deriving it here is what lets one test pin all three against each other.
 *
 * 日本語
 * `<link>` 要素が実際に持つ id を、ハードコードせずテンプレートから読み戻したもの。
 * 同じ文字列リテラルが 3 か所（`<link>` での宣言、`<head>` のラッチ（latch）での比較、
 * body のリスナーでの比較）に書かれているため、ここで導出しておくことで、
 * 1 つのテストで 3 か所が互いに一致しているかを固定できる。
 * 【補足】`?.[1]` はオプショナルチェーン。正規表現が一致しなければ null になり、例外ではなく undefined を返す。
 */
const STYLESHEET_LINK_ID = /<link[^>]*\bid="([^"]+)"/.exec(template)?.[1];

/** The <head> script that records a stylesheet failure before the <link>. （`<link>` より前に置かれ、スタイルシートの失敗を記録する `<head>` 内スクリプトを切り出して返す） */
function latchScript() {
  const latch = template.indexOf('window.__transcriptStyleFailed = true');
  expect(latch).toBeGreaterThan(-1);
  const start = template.lastIndexOf('<script', latch);
  const end = template.indexOf('</script>', latch);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(latch);
  return template.slice(start, end);
}

// The split stylesheet fails closed through a `window` error listener that the
// body script registers. Chromium parser-blocks that script on the pending
// stylesheet, so on a large document a CSS failure that settles first is
// dispatched while no listener exists yet: nothing marks the render as failed,
// both document-main.tsx guards pass, and the transcript renders completely
// unstyled while stamping data-render-complete="true". The head latch is what
// closes that window, and its *position* is the whole fix — these assertions
// pin the position, the CSP nonce and the record-only shape.
//
// 日本語
// 分割されたスタイルシートは、body スクリプトが登録する `window` の error リスナーによって
// 「失敗時は安全側に倒す（fail closed）」ようになっている。しかし Chromium はそのスクリプトの実行を
// 読み込み中のスタイルシートでパーサーブロック（parser-block）するため、大きな文書では
// CSS の失敗が先に確定し、まだリスナーが存在しない間にエラーイベントが配送されてしまう。
// すると描画失敗の印が何も付かず、document-main.tsx の 2 つのガードも通過し、
// 会話記録はスタイル無しのまま最後まで描画され、data-render-complete="true" まで付いてしまう。
// この隙間を塞ぐのが head のラッチであり、その「位置」こそが修正の本体である。
// 以下のアサーションは、位置・CSP の nonce・「記録するだけ」という形を固定する。
// 【補足】ラッチ = 失敗をフラグ（window.__transcriptStyleFailed）に記録だけしておき、
// 後で body のスクリプトがそれを見て処理する仕組み。
describe('export transcript document template', () => {
  it('latches stylesheet failures in <head>, ahead of the <link>', () => {
    const stylesheet = template.indexOf(STYLESHEET_ID);
    const bodyStart = template.indexOf('<body>');
    const latchStart = template.indexOf(
      'window.__transcriptStyleFailed = true',
    );
    expect(stylesheet).toBeGreaterThan(-1);
    expect(bodyStart).toBeGreaterThan(-1);
    expect(latchStart).toBeGreaterThan(-1);
    expect(template.lastIndexOf('<script', latchStart)).toBeLessThan(
      stylesheet,
    );
    expect(latchStart).toBeLessThan(bodyStart);
  });

  it('nonces the latch script, because the CSP allows no inline script', () => {
    expect(latchScript()).toContain('nonce="__EXPORT_NONCE__"');
    expect(template).toMatch(/script-src 'nonce-__EXPORT_NONCE__'/);
    expect(template).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(template).not.toMatch(/script-src[^;]*'unsafe-hashes'/);
  });

  it('listens for error in the capture phase, which <link> failures need', () => {
    // Resource error events do not bubble, so a bubble-phase listener on window
    // never sees the stylesheet failure.
    // リソース読み込みの error イベントはバブリング（bubble）しないため、
    // window にバブリングフェーズで登録したリスナーではスタイルシートの失敗を受け取れない。
    // 【補足】addEventListener の第 3 引数 true がキャプチャフェーズ（capture phase）指定。正規表現でその有無を確認している。
    expect(latchScript()).toMatch(
      /window\.addEventListener\(\s*'error',[\s\S]*?\n\s*true,?\s*\);/,
    );
  });

  it('only records the failure while the parser is still in <head>', () => {
    // showLoadError() writes document.body.dataset and #app; neither exists
    // before the parser leaves <head>, so the latch must not call it.
    // showLoadError() は document.body.dataset と #app に書き込むが、パーサーが <head> を抜けるまでは
    // どちらも存在しない。そのためラッチ側からは呼んではならない（呼ぶと例外になる）。
    const script = latchScript();
    expect(script).not.toContain('document.body');
    expect(script).not.toContain('showLoadError');
  });

  it('acts on the latch from the body script', () => {
    const consumed = template.indexOf('if (window.__transcriptStyleFailed)');
    expect(consumed).toBeGreaterThan(template.indexOf('<body>'));
    expect(consumed).toBeGreaterThan(template.indexOf(STYLESHEET_ID));
    expect(template.slice(consumed, consumed + 120)).toContain(
      'showLoadError();',
    );
  });

  it('compares the failing element id both listeners agree on', () => {
    // Without this, one character of drift is invisible: the position, nonce,
    // capture-phase and record-only assertions above all still pass if either
    // listener compares against a different id, and the latch then records
    // nothing — which is R1-2 reinstated with a green suite.
    // これが無いと 1 文字のずれも見逃される: 上の位置・nonce・キャプチャフェーズ・記録のみ、の
    // 各アサーションは、どちらかのリスナーが別の id と比較していても全部通ってしまい、
    // そのときラッチは何も記録しない。つまりテストは緑のまま R1-2（過去のレビュー指摘の不具合）が復活する。
    expect(STYLESHEET_LINK_ID).toBe('transcript-stylesheet');
    expect(latchScript()).toContain(
      `event.target.id === '${STYLESHEET_LINK_ID}'`,
    );
    const bodyListener = template.slice(template.indexOf('<body>'));
    expect(bodyListener).toContain(
      `event.target.id === '${STYLESHEET_LINK_ID}'`,
    );
  });
});
