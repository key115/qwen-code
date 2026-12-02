/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createHighlighter,
  type BundledLanguage,
  type Highlighter,
} from 'shiki';

// 【補足】このファイルの役割: コードブロックの構文ハイライトを、ライブラリ Shiki を使って
// HTML に変換する共通モジュール。ハイライター（Highlighter）のシングルトン、言語文法の遅延読み込み、
// 結果 HTML のキャッシュ、巨大コードのハイライト抑止をまとめて担う。
// 主な呼び出し元: ./Markdown.tsx（会話中のコードブロック）、../dialogs/GitDiffDialog.tsx（差分表示。
// getCodeHighlighter / isTooLargeToHighlight を使用）。
// highlightCode() は ../../index.tsx から web-shell パッケージの公開 API としても export される。
// モジュールレベルの変数（let / const の Map・Set）がそのままプロセス全体の共有状態になる点は、
// Java の static フィールドに近い（ES モジュールは一度しか評価されない）。

// A single, lazily-created highlighter shared by all code blocks. It uses
// Shiki's default Oniguruma (WASM) engine — the same engine `main` highlights
// with — and loads languages on demand, so each language/grammar is fetched at
// most once. (The JS regex engine was ~12–19x slower and is not used.)
//
// 日本語
// 全コードブロックで共有する、遅延生成（lazy）される単一のハイライター。Shiki 既定の
// Oniguruma（WASM）エンジン（`main` がハイライトに使うのと同じエンジン）を使い、言語は必要時に
// 読み込むので、各言語の文法（grammar）の取得は高々 1 回で済む。
// （JS 正規表現エンジンは約 12〜19 倍遅かったため使っていない）
const THEMES = ['github-light-default', 'github-dark-default'];

// 【補足】状態変数の役割:
// - highlighterPromise: 生成中/生成済みハイライターの Promise（同時呼び出しで二重生成しないため）。
// - highlighterInstance: 生成完了後の実体。同期 API（highlightToHtmlSync）はこれが無いと使えない。
// - loadedLanguages: 読み込み済み言語。pendingLanguages: 読み込み中言語 → その Promise。
let highlighterPromise: Promise<Highlighter> | null = null;
let highlighterInstance: Highlighter | null = null;
const loadedLanguages = new Set<string>();
const pendingLanguages = new Map<string, Promise<void>>();
// Languages whose load rejected. Unlike the highlighter singleton (which retries
// transient failures because it gates ALL highlighting), a single failed grammar
// only costs one language, so we stop retrying it — otherwise a permanently
// broken bundle would re-request on every re-highlight. Cleared on reset.
//
// 日本語
// 読み込みが失敗（reject）した言語。ハイライター本体のシングルトン（すべてのハイライトの
// 入口なので一時的な失敗は再試行する）とは違い、1 つの文法の失敗はその言語 1 つ分の損失に
// すぎないため再試行しない。そうしないと、恒久的に壊れたバンドルを再ハイライトのたびに
// 取りに行ってしまう。リセット時にクリアされる。
const failedLanguages = new Set<string>();

// Highlighted-HTML cache, owned here so it shares one invalidation point with
// the highlighter singleton (see __resetForTesting).
//
// 日本語
// ハイライト済み HTML のキャッシュ。ハイライターのシングルトンと無効化の契機を 1 箇所に
// まとめるため、ここで持っている（__resetForTesting 参照）。
// 【補足】最大 128 件。Map は挿入順を保持するので、上限に達したら最も古いキーを捨てる
// 簡易 FIFO 方式（アクセス順を更新しないため厳密な LRU ではない）。
export const SHIKI_CACHE_MAX = 128;
const shikiCache = new Map<string, string>();

// 【補足】キーは言語・テーマ・コードを NUL 文字（\0）で連結したもの。通常のコードや言語名に
// 現れない区切り文字なので、異なる組み合わせが同じキーになることを避けられる。
function cacheKey(code: string, lang: string, theme: string): string {
  return `${lang}\0${theme}\0${code}`;
}

function setCache(key: string, html: string): void {
  if (shikiCache.size >= SHIKI_CACHE_MAX) {
    const first = shikiCache.keys().next().value;
    if (first !== undefined) shikiCache.delete(first);
  }
  shikiCache.set(key, html);
}

/** Returns previously-highlighted HTML for this exact code/lang/theme, or null. （コード・言語・テーマが完全一致する過去のハイライト済み HTML を返す。無ければ null） */
export function getCachedHtml(
  code: string,
  lang: string,
  theme: string,
): string | null {
  return shikiCache.get(cacheKey(code, lang, theme)) ?? null;
}

// 【補足】ハイライター本体を一度だけ生成する（言語は空で作り、テーマだけ読み込む）。
// Promise 自体をキャッシュするので、生成中に複数回呼ばれても全員が同じ Promise を待つ。
function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      langs: [],
      themes: THEMES,
    })
      .then((highlighter) => {
        highlighterInstance = highlighter;
        return highlighter;
      })
      .catch((err) => {
        // Don't cache a rejected promise: a transient failure (e.g. a dynamic
        // import hiccup) would otherwise permanently disable highlighting for
        // the whole session. Reset so the next call retries.
        // 失敗した Promise をキャッシュしない。一時的な失敗（動的 import の不調など）で、
        // セッション全体のハイライトが永久に無効になってしまうため。リセットして次回の呼び出しで再試行させる。
        highlighterPromise = null;
        throw err;
      });
  }
  return highlighterPromise;
}

/** Returns the shared highlighter with `lang` loaded (lazily, cached). （`lang` を読み込み済みの共有ハイライターを返す。読み込みは遅延・キャッシュ付き） */
// 【補足】過去に失敗した言語は即座に例外を投げる（呼び出し側の highlightCode などで catch され、プレーンテキスト表示になる）。
export async function getCodeHighlighter(lang: string): Promise<Highlighter> {
  const highlighter = await getHighlighter();
  if (loadedLanguages.has(lang)) return highlighter;
  if (failedLanguages.has(lang)) {
    throw new Error(`shiki: language "${lang}" previously failed to load`);
  }
  // Dedupe concurrent loads of the same language: without this, two callers
  // can both pass the `has` check and call `loadLanguage` twice.
  // 同じ言語の同時読み込みを 1 回にまとめる。これが無いと、2 つの呼び出し元がどちらも
  // `has` チェックを通過して `loadLanguage` を 2 回呼んでしまう。
  // 【補足】JS はシングルスレッドだが、await の間に他の非同期処理が割り込むため、この種の重複が起こりうる。
  // finally で pendingLanguages から必ず削除し、成功時は loadedLanguages、失敗時は failedLanguages に記録する。
  let pending = pendingLanguages.get(lang);
  if (!pending) {
    pending = highlighter
      .loadLanguage(lang as BundledLanguage)
      .then(() => {
        loadedLanguages.add(lang);
      })
      .catch((err) => {
        failedLanguages.add(lang);
        throw err;
      })
      .finally(() => {
        pendingLanguages.delete(lang);
      });
    pendingLanguages.set(lang, pending);
  }
  await pending;
  return highlighter;
}

// Even with the Oniguruma engine, TextMate tokenization of a very long,
// unbroken line is roughly O(n²) and runs synchronously on the main thread, so
// a pathological single line (minified JSON, a long base64 literal, etc.) can
// still jank. This is a generous safety net — well above normal source — past
// which a block is rendered as plain text instead of highlighted, on both the
// streaming and the settled static paths. `main` has no such guard at all.
//
// 日本語
// Oniguruma エンジンでも、改行の無い非常に長い行の TextMate トークン化はおおよそ O(n²) で、
// しかもメインスレッド上で同期的に走る。そのため異常に長い 1 行（minify された JSON、長い base64
// リテラルなど）は依然として画面のカクつき（jank）を起こしうる。これは通常のソースを大きく上回る
// 余裕を持たせた安全網で、これを超えるブロックはハイライトせずプレーンテキストとして描画する。
// ストリーミング中の経路と確定後の静的経路の両方に適用される。`main` にはこうした防御はまったく無い。
// 【補足】`100_000` の `_` は数値リテラルの桁区切り（Java と同じ書き方）。
export const MAX_HIGHLIGHT_TOTAL_CHARS = 100_000;
export const MAX_HIGHLIGHT_LINE_CHARS = 20_000;

// 【補足】全体の文字数上限、または 1 行の文字数上限のどちらかを超えたら true（= ハイライトしない）。
// split('\n') で配列を作らず charCodeAt で走査するのは、巨大文字列でもメモリを余分に使わず、
// 長い行を見つけた時点で打ち切れるようにするため。
export function isTooLargeToHighlight(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_TOTAL_CHARS) return true;
  // Bail if any single line exceeds the per-line limit (short-circuits early).
  // どれか 1 行でも行ごとの上限を超えたら打ち切る（早期に短絡終了する）。
  let lineStart = 0;
  const len = code.length;
  for (let i = 0; i <= len; i++) {
    if (i === len || code.charCodeAt(i) === 10 /* \n */) {
      if (i - lineStart > MAX_HIGHLIGHT_LINE_CHARS) return true;
      lineStart = i + 1;
    }
  }
  return false;
}

/**
 * Synchronously highlights code to HTML *iff* the highlighter and language are
 * already warm (e.g. right after a streaming block settles). Returns null
 * otherwise, so the caller can fall back to the async path (or plain text).
 *
 * The size policy (isTooLargeToHighlight) lives at the caller, which already
 * gates before reaching this function — so it is not re-checked here.
 *
 * 日本語
 * ハイライターと言語がすでに準備済み（warm）の *場合に限り*、コードを同期的に HTML へ変換する
 * （例: ストリーミング中のブロックが確定した直後）。そうでなければ null を返すので、
 * 呼び出し側は非同期経路（またはプレーンテキスト）にフォールバックできる。
 *
 * サイズ制限（isTooLargeToHighlight）は呼び出し側の責任で、この関数に来る前にすでに
 * 判定済みなので、ここでは再確認しない。
 *
 * 【補足】persist=false なら結果をキャッシュに保存しない（【推測】ストリーミング途中の
 * 一時的なコードでキャッシュを汚さないため）。同期版があるのは、React の描画中に
 * await せずすぐ HTML を出してちらつきを防ぐため。
 */
export function highlightToHtmlSync(
  code: string,
  lang: string,
  theme: string,
  persist = true,
): string | null {
  if (highlighterInstance && loadedLanguages.has(lang)) {
    try {
      const html = highlighterInstance.codeToHtml(code, { lang, theme });
      if (persist) setCache(cacheKey(code, lang, theme), html);
      return html;
    } catch (err) {
      // Fall back to the async path rather than crashing the render tree, and
      // log it (the async path logs too) so a failing grammar isn't silent.
      // 描画ツリーをクラッシュさせるのではなく非同期経路にフォールバックする。
      // また、失敗する文法が黙って見過ごされないようログも出す（非同期経路もログを出す）。
      console.warn('[web-shell] sync highlight failed for lang=%s', lang, err);
      return null;
    }
  }
  return null;
}

/** Resets all module-level highlighter state (incl. the HTML cache). Tests only. （モジュールレベルのハイライター状態を HTML キャッシュも含めてすべてリセットする。テスト専用） */
export function __resetForTesting(): void {
  highlighterPromise = null;
  highlighterInstance = null;
  loadedLanguages.clear();
  pendingLanguages.clear();
  failedLanguages.clear();
  shikiCache.clear();
}

export interface CodeHighlightRequest {
  code: string;
  language: string;
  theme: 'light' | 'dark';
}

/** Uses the same engine and cache as transcript code blocks. Null means plain text. （トランスクリプトのコードブロックと同じエンジンとキャッシュを使う。null はプレーンテキスト表示を意味する） */
// 【補足】高レベルの非同期 API。処理手順:
// 1. 言語名を正規化（trim + 小文字化）し、空・text・plaintext・巨大コードなら null。
// 2. light/dark を Shiki のテーマ名に変換し、キャッシュにあればそれを返す。
// 3. 言語を読み込んでから同期版で変換（結果はキャッシュされる）。失敗時は例外を握りつぶして null。
// 呼び出し元: 公開 API として ../../index.tsx から export される（埋め込み先アプリ向け）。
// （../dialogs/GitDiffDialog.tsx はこれではなく getCodeHighlighter / isTooLargeToHighlight を直接使う）
export async function highlightCode({
  code,
  language,
  theme,
}: CodeHighlightRequest): Promise<string | null> {
  const lang = language.trim().toLowerCase();
  if (
    !lang ||
    lang === 'text' ||
    lang === 'plaintext' ||
    isTooLargeToHighlight(code)
  ) {
    return null;
  }
  const shikiTheme =
    theme === 'dark' ? 'github-dark-default' : 'github-light-default';
  const cached = getCachedHtml(code, lang, shikiTheme);
  if (cached !== null) return cached;
  try {
    await getCodeHighlighter(lang);
    return highlightToHtmlSync(code, lang, shikiTheme);
  } catch {
    return null;
  }
}
