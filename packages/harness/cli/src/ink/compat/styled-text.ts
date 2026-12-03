/**
 * Styled-text utilities — standalone TypeScript port of @jrichman/ink@6.6.7.
 * Origin licence: MIT (Copyright (c) Vadym Demedes <vadimdemedes@hey.com>).
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 *
 * Replaces the previous re-export shim that pointed at the npm ink build files
 * under node_modules. All implementations now live in ./styled-text/*.ts so
 * that packages/cli/src/ink/ has zero runtime dependency on the npm ink package.
 *
 * The set of exported symbols and their types are identical to the old shim, so
 * packages/cli/src/ink/index.ts requires no changes.
 *
 * 日本語
 * 装飾付きテキストのユーティリティ。@jrichman/ink@6.6.7 を単独の TypeScript に移植したもの。
 * 元のライセンスは MIT（Copyright (c) Vadym Demedes <vadimdemedes@hey.com>）。
 * MIT の全文は packages/cli/src/ink/LICENSE を参照。
 *
 * 以前は node_modules 配下の npm 版 ink のビルド成果物を指す再エクスポート用の仮実装（shim）だったが、
 * それを置き換えた。実装はすべて ./styled-text/*.ts にあり、packages/cli/src/ink/ は実行時に
 * npm の ink パッケージへ一切依存しない。
 *
 * エクスポートする名前と型は旧 shim と同一なので、packages/cli/src/ink/index.ts の変更は不要。
 */

// 【補足】このファイルの役割: ./styled-text/ 配下の実装をまとめて再エクスポートする入口（バレルファイル）。
// ink/index.ts がここから import して公開する。StyledLine は「文字列＋色・装飾の区間情報」を持つ行の表現で、
// 端末の表示幅（全角文字は 2 セル等）を考慮した計測・折り返し・ANSI 文字列への変換に使われる。

// StyledLine class — span-based representation of styled terminal text
// StyledLine クラス。
// 書式区間で端末の装飾テキストを表す。
export { StyledLine } from './styled-text/styled-line.js';

// Measurement / conversion utilities
// 計測と変換の補助処理。
export {
  toStyledCharacters,
  styledCharsWidth,
  wordBreakStyledChars,
  widestLineFromStyledChars,
} from './styled-text/measure.js';

// Text wrapping
// テキストの折り返し。
export { wrapStyledChars } from './styled-text/wrap.js';

// Serialization
// 直列化（StyledLine を ANSI 付きの文字列へ変換する）。
export { styledLineToString } from './styled-text/sgr-tokenize.js';
