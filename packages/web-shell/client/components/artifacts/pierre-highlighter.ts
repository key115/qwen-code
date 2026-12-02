// 【補足】このファイルの役割: 差分表示ライブラリ @pierre/diffs が内部で `import 'shiki'`（構文ハイライト
// ライブラリ）する箇所を、このモジュールに差し替えるための代替実装。
// packages/web-shell/pierre-build.ts の Vite プラグイン pierreResources() が、@pierre/diffs からの
// 'shiki' の解決先をこのファイルに向ける。Shiki 本体の既定バンドルは全言語・全テーマを含んで巨大なので、
// pierre-resources.ts で列挙した言語・テーマだけを含む highlighter を組み立て、ビルドサイズを抑える
// （pierre-build.ts は 4 MiB の予算超過でビルドエラーにする）。
// 正規表現エンジンには WASM 不要の JavaScript 版（createJavaScriptRegexEngine）を使う。
import {
  createBundledHighlighter,
  createSingletonShorthands,
} from 'shiki-files/core';
import { createJavaScriptRegexEngine } from 'shiki-files/engine/javascript';
import { bundledLanguages, bundledThemes } from './pierre-resources';

// 【補足】以下の export は @pierre/diffs が 'shiki' から import する名前と揃えるための再 export。
// `@internal` は公開 API ではない（型定義の公開対象外）ことを示す JSDoc タグ。
/** @internal */
export {
  createCssVariablesTheme,
  getTokenStyleObject,
  stringifyTokenStyle,
} from 'shiki-files/core';
// （内部用）Oniguruma（WASM 版正規表現エンジン）も、@pierre/diffs が参照するため再 export する。
/** @internal */
export { createOnigurumaEngine } from 'shiki-files/engine/oniguruma';
// （内部用）JavaScript 正規表現エンジンと、同梱言語の一覧を再 export する。
/** @internal */
export { createJavaScriptRegexEngine, bundledLanguages };

// （内部用）同梱言語・テーマ・JS 正規表現エンジンに限定した highlighter ファクトリー。
// 【補足】言語やテーマは bundledLanguages / bundledThemes の動的 import 関数で遅延読み込みされる。
/** @internal */
export const createHighlighter = createBundledHighlighter({
  langs: bundledLanguages,
  themes: bundledThemes,
  engine: createJavaScriptRegexEngine,
});
// （内部用）シングルトンの highlighter を使う簡易関数 codeToHtml を取り出す。
// 【補足】`const { codeToHtml } = ...` は分割代入で、戻り値オブジェクトから codeToHtml だけを取り出している。
/** @internal */
export const { codeToHtml } = createSingletonShorthands(createHighlighter);
