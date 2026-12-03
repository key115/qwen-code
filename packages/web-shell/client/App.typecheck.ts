// 【補足】このファイルの役割: 実行されない「型レベルのテスト」。
// WebShellProps.onRightPanelOpen（App.tsx で `(req) => void | boolean` と宣言）に、
// 非同期関数 `(req) => Promise<void>` を渡してもコンパイルが通ることを保証する。
// パッケージの typecheck（tsc）でだけ評価され、型が合わなくなると型エラーで検知される。
// Java でいえば「この型は代入互換である」ことをコンパイル時アサーションで固定するイメージ。
import type { WebShellProps } from './App';
import type { TurnOutputOpenRequest } from './components/artifacts/TurnOutputs';

// 【補足】Assert<T> は T が型 `true` のときだけ成立する。false が渡ると
// 「false は true を満たさない」というコンパイルエラーになる（ジェネリクスの制約を利用した型アサーション）。
type Assert<T extends true> = T;
type OpenHandler = NonNullable<WebShellProps['onRightPanelOpen']>;

// Included by the package typecheck; legacy asynchronous handlers still claim
// ownership immediately, without waiting for their Promise to settle.
// パッケージの typecheck 対象に含まれる。従来の非同期ハンドラー（Promise を返すもの）も、
// Promise の完了を待たずに即座に「この open 要求はホスト側が処理する」と主張したことになる。
// 【補足】`A extends B ? true : false` は条件型（conditional type）。A が B に代入可能なら true。
// Promise<void> は boolean ではないので App.tsx 側の `!== false` 判定では「処理済み」扱いになる。
export type AsyncVoidHandler = Assert<
  ((request: TurnOutputOpenRequest) => Promise<void>) extends OpenHandler
    ? true
    : false
>;
