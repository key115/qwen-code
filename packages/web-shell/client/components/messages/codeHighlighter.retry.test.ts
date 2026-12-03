// 【補足】このファイルの役割: codeHighlighter.ts（Shiki による構文ハイライトの共通モジュール）の
// 「失敗時の再試行・後片付け・キャッシュ上限」の契約を検証するテスト。
// 本物の Shiki（WASM エンジン）は使わず、`shiki` モジュールをモックに差し替えて、
// ハイライター生成の失敗・言語読み込みの失敗・トークン化の例外などを意図的に起こす。
// 正常系（本物の Shiki を使う）は codeHighlighter.test.ts 側で検証している。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() の中身は vi.mock() と同様にファイル先頭へ巻き上げ（hoist）られて実行される。
// vi.mock() のファクトリから参照するモック関数は、ここで先に作っておかないと未初期化エラーになる。

const mocks = vi.hoisted(() => ({
  createHighlighter: vi.fn(),
  loadLanguage: vi.fn(),
  codeToHtml: vi.fn(() => '<pre class="shiki"></pre>'),
}));

// 【補足】`shiki` を差し替える。createHighlighter はテストごとに成功/失敗を切り替えるモック。
vi.mock('shiki', () => ({
  createHighlighter: mocks.createHighlighter,
  createJavaScriptRegexEngine: () => ({}),
}));

// 【補足】top-level await による動的 import。vi.mock の適用後にモジュールを読み込み、
// codeHighlighter.ts が確実にモック版の shiki を掴むようにしている。
const {
  __resetForTesting,
  getCachedHtml,
  getCodeHighlighter,
  highlightToHtmlSync,
  SHIKI_CACHE_MAX,
} = await import('./codeHighlighter');

const THEME = 'github-dark-default';

// 【補足】各テストの前に、モジュール内のシングルトン（ハイライター・読み込み済み/失敗した言語・キャッシュ）と
// モックの設定・呼び出し履歴をリセットし、テストの実行順に結果が左右されないようにする。
beforeEach(() => {
  __resetForTesting();
  mocks.createHighlighter.mockReset();
  mocks.loadLanguage.mockReset().mockResolvedValue(undefined);
  mocks.codeToHtml.mockReset().mockReturnValue('<pre class="shiki"></pre>');
});

describe('codeHighlighter retry/cleanup contracts', () => {
  // 【補足】ハイライターの生成が 1 回目だけ失敗する場合、失敗した Promise をキャッシュせず、
  // 2 回目の呼び出しで生成をやり直して成功すること。キャッシュしてしまうと一時的な失敗で
  // セッション中ずっとハイライトが効かなくなる。
  it('does not cache a rejected highlighter promise — the next call retries', async () => {
    mocks.createHighlighter.mockRejectedValueOnce(new Error('boom'));
    mocks.createHighlighter.mockResolvedValue({
      loadLanguage: mocks.loadLanguage,
      codeToHtml: mocks.codeToHtml,
    });

    await expect(getCodeHighlighter('typescript')).rejects.toThrow('boom');
    await expect(getCodeHighlighter('typescript')).resolves.toBeDefined();
    expect(mocks.createHighlighter).toHaveBeenCalledTimes(2);
  });

  // 【補足】言語文法の読み込みに失敗した言語は「失敗済み」として記録され、次の呼び出しでは
  // 再読み込みせず即座に "previously failed" で失敗すること（存在しない言語を毎回取りに行かないため）。
  it('records a failed language and does not retry the load on the next call', async () => {
    mocks.createHighlighter.mockResolvedValue({
      loadLanguage: mocks.loadLanguage,
      codeToHtml: mocks.codeToHtml,
    });
    mocks.loadLanguage.mockRejectedValue(new Error('lang fail'));

    await expect(getCodeHighlighter('python')).rejects.toThrow('lang fail');
    // The second call is short-circuited (no re-request) and still rejects.
    // 2 回目の呼び出しは途中で打ち切られ（再リクエストしない）、それでも失敗（reject）する。
    await expect(getCodeHighlighter('python')).rejects.toThrow(
      /previously failed/,
    );
    expect(mocks.loadLanguage).toHaveBeenCalledTimes(1);
    // pendingLanguages was cleaned up (the failure didn't leave it stuck).
    // pendingLanguages は後片付けされている（失敗によって読み込み中のまま残っていない）。
    // 【注意: 実装との差異】直下のアサーションは loadLanguage が 'python' で呼ばれたことしか確認しておらず、
    // pendingLanguages が空になったことを直接は検証していない（後片付けは呼び出し回数 1 回の確認から間接的に推測する形）。
    expect(mocks.loadLanguage).toHaveBeenCalledWith('python');
  });

  // 【補足】言語は読み込み済み（warm）だが、Shiki の codeToHtml がトークン化中に例外を投げた場合、
  // highlightToHtmlSync は例外を外に漏らさず null（＝プレーンテキストで表示）を返し、console.warn で記録すること。
  // 描画中の例外は React の画面全体を壊しうるため、ここで握りつぶす必要がある。
  it('highlightToHtmlSync returns null when codeToHtml throws (warm but failing)', async () => {
    mocks.createHighlighter.mockResolvedValue({
      loadLanguage: mocks.loadLanguage,
      codeToHtml: mocks.codeToHtml,
    });
    await getCodeHighlighter('typescript'); // warm the language （言語を読み込み済みにしておく）
    mocks.codeToHtml.mockImplementation(() => {
      throw new Error('tokenize boom');
    });
    // 【補足】vi.spyOn で console.warn を監視しつつ出力は抑止する。最後に mockRestore で元に戻す。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(
      highlightToHtmlSync('const x = 1;', 'typescript', 'github-dark-default'),
    ).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // 【補足】HTML キャッシュが上限 SHIKI_CACHE_MAX 件を超えたら、最も古いエントリから捨てること
  // （Map の挿入順を使った FIFO）。長いセッションでメモリが際限なく増えるのを防ぐ。
  it('evicts the oldest cache entry once past SHIKI_CACHE_MAX', async () => {
    mocks.createHighlighter.mockResolvedValue({
      loadLanguage: mocks.loadLanguage,
      codeToHtml: mocks.codeToHtml,
    });
    await getCodeHighlighter('typescript'); // warm the language （言語を読み込み済みにしておく）

    // Cache one entry beyond the limit (each distinct code is a distinct key).
    // 上限より 1 件多くキャッシュする（コードが異なればキーも異なる）。
    for (let i = 0; i <= SHIKI_CACHE_MAX; i++) {
      highlightToHtmlSync(`code-${i}`, 'typescript', THEME);
    }

    // The first (oldest) entry was evicted; the most recent is still cached.
    // 最初の（最も古い）エントリは追い出され、最新のものはキャッシュに残っている。
    expect(getCachedHtml('code-0', 'typescript', THEME)).toBeNull();
    expect(
      getCachedHtml(`code-${SHIKI_CACHE_MAX}`, 'typescript', THEME),
    ).not.toBeNull();
  });
});
