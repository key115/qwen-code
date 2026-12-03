// 【補足】このファイルの役割: codeHighlighter.ts（Shiki による構文ハイライトの共通モジュール）の
// 正常系テスト。モックを使わず本物の Shiki で実際に HTML を生成し、
// 巨大コードの判定（isTooLargeToHighlight）、言語の遅延読み込みと同期ハイライト、
// ストリーミング中の中間結果をキャッシュしないこと、公開 API highlightCode の挙動を検証する。
// 失敗時の再試行などの異常系は codeHighlighter.retry.test.ts 側でモックを使って検証している。
import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetForTesting,
  getCachedHtml,
  highlightCode,
  getCodeHighlighter,
  highlightToHtmlSync,
  isTooLargeToHighlight,
  MAX_HIGHLIGHT_LINE_CHARS,
  MAX_HIGHLIGHT_TOTAL_CHARS,
} from './codeHighlighter';

const THEME = 'github-dark-default';

// Reset the module-level highlighter singleton so each test is order-independent
// (loadedLanguages would otherwise accumulate across tests).
// モジュールレベルのハイライターのシングルトンをリセットし、各テストが実行順に依存しないようにする
// （リセットしないと loadedLanguages がテストをまたいで蓄積されてしまう）。
beforeEach(() => {
  __resetForTesting();
});

// 【補足】ハイライトすると重すぎるコードかどうかの判定。長い 1 行のトークン化は O(n²) 程度で
// メインスレッドを止めるため、1 行の上限・全体の上限のどちらかを超えたらハイライトを諦める。
describe('isTooLargeToHighlight', () => {
  it('allows normal multi-line code', () => {
    expect(isTooLargeToHighlight('const x = 1;\nconst y = 2;\n')).toBe(false);
  });

  // 【補足】1 行の文字数上限を超える行が、ブロックのどこにあっても（末尾行だけでなく）対象外になること。
  it('bails on any single line over the per-line limit (anywhere in the block)', () => {
    expect(
      isTooLargeToHighlight('x'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 1)),
    ).toBe(true);
    // A long line earlier in the block (not just the trailing one) also bails.
    // ブロックの途中にある長い行でも（末尾の行に限らず）ハイライトを諦める。
    expect(
      isTooLargeToHighlight(
        'x'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 1) + '\nshort',
      ),
    ).toBe(true);
  });

  // 【補足】1 行は短くても、行数が多く全体の文字数上限を超えれば対象外になること。
  it('bails when the whole block exceeds the total limit (many short lines)', () => {
    const line = 'a'.repeat(80) + '\n';
    const block = line.repeat(
      Math.ceil(MAX_HIGHLIGHT_TOTAL_CHARS / line.length) + 5,
    );
    expect(block.length).toBeGreaterThan(MAX_HIGHLIGHT_TOTAL_CHARS);
    expect(isTooLargeToHighlight(block)).toBe(true);
  });
});

describe('codeHighlighter', () => {
  // 【補足】同期版の highlightToHtmlSync は言語文法を読み込めない（読み込みは非同期）ため、
  // 未読み込み（cold）の言語では null を返し、getCodeHighlighter で読み込んだ後は HTML を返すこと。
  // 描画時は同期版で即座に試し、null なら非同期で読み込んで再描画する、という使い方を支える契約。
  it('highlightToHtmlSync is null until the language is warm, then returns HTML', async () => {
    // Cold: the language has not been loaded yet.
    // コールド状態: 言語はまだ読み込まれていない。
    expect(highlightToHtmlSync('SELECT 1', 'sql', THEME)).toBeNull();
    await getCodeHighlighter('sql');
    expect(highlightToHtmlSync('SELECT 1', 'sql', THEME)).toContain('shiki');
  });

  // 【補足】第 4 引数 persist=false のときはハイライト結果を返すがキャッシュには書かないこと。
  // LLM の応答をストリーミング中はコードブロックが 1 文字ずつ伸びるため、途中経過を全部キャッシュすると
  // すぐに上限を使い切って有用なエントリが追い出されてしまう。
  it('does not persist streaming intermediates when persist=false', async () => {
    await getCodeHighlighter('sql');
    // persist=false highlights but doesn't write the cache...
    // persist=false ではハイライトはするがキャッシュには書き込まない……
    expect(highlightToHtmlSync('SELECT 2', 'sql', THEME, false)).toContain(
      'shiki',
    );
    expect(getCachedHtml('SELECT 2', 'sql', THEME)).toBeNull();
    // ...persist=true (default) does.
    // ……persist=true（既定値）なら書き込む。
    highlightToHtmlSync('SELECT 3', 'sql', THEME);
    expect(getCachedHtml('SELECT 3', 'sql', THEME)).toContain('shiki');
  });

  // 【補足】同じ言語の読み込みを同時に 3 回要求しても例外にならず、全員が同じ読み込み完了を待てること。
  // Promise.all は渡した全 Promise の完了を待つ（Java の CompletableFuture.allOf に近い）。
  it('dedupes concurrent loads of the same language without throwing', async () => {
    const results = await Promise.all([
      getCodeHighlighter('python'),
      getCodeHighlighter('python'),
      getCodeHighlighter('python'),
    ]);
    expect(results).toHaveLength(3);
    expect(highlightToHtmlSync('x = 1', 'python', THEME)).toContain('shiki');
  });
});

// 【補足】パッケージ外（埋め込み先アプリ）にも公開している非同期 API highlightCode の検証。
describe('public highlightCode', () => {
  // 【補足】'light' / 'dark' の指定がそれぞれ github-light-default / github-dark-default テーマに対応し、
  // 色付きの異なる HTML を返し、その結果がテーマ別のキーで同じキャッシュに保存されていること。
  it('shares highlighted output and cache across both themes', async () => {
    const code = 'SELECT id FROM orders WHERE id = 1';
    const light = await highlightCode({
      code,
      language: 'sql',
      theme: 'light',
    });
    const dark = await highlightCode({ code, language: 'sql', theme: 'dark' });
    expect(light).toContain('<span style="color:');
    expect(dark).toContain('<span style="color:');
    expect(light).not.toBe(dark);
    expect(light).toBe(getCachedHtml(code, 'sql', 'github-light-default'));
    expect(dark).toBe(getCachedHtml(code, 'sql', THEME));
  });

  // 【補足】未知の言語や大きすぎるコードでは例外を投げず null を返す（呼び出し側はプレーンテキストで表示する）こと。
  // 大きすぎるコードについてはキャッシュにも何も残らないことを確認する。
  it('returns plain-text fallback for unknown languages and oversized code', async () => {
    expect(
      await highlightCode({
        code: 'hello',
        language: 'not-a-language',
        theme: 'dark',
      }),
    ).toBeNull();
    expect(
      await highlightCode({
        code: 'x'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 1),
        language: 'sql',
        theme: 'dark',
      }),
    ).toBeNull();
    expect(
      getCachedHtml('x'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 1), 'sql', THEME),
    ).toBeNull();
  });
});
