import { createContext, useContext, type ReactNode } from 'react';

// 【補足】このファイルの役割:
// Web Shell が表示する製品ブランド（製品名・ロゴ）を React Context で配布する。
// - App.tsx が BrandProvider で値を供給し、WelcomeHeader.tsx / StatusMessage.tsx /
//   sidebar/WebShellSidebar.tsx などが useBrand() / useBrandName() で読み取る。
// - React Context は「コンポーネントツリーの下位へ props を経由せずに値を渡す仕組み」で、
//   Java でいえばスレッドローカルや DI コンテナから値を取得する感覚に近い。
// - 値が未設定なら組み込みの「Qwen Code」ブランドを使う。

/**
 * Product branding the shell presents. An empty value means "use the built-in
 * brand", so a deployment that configures nothing renders exactly what it
 * rendered before branding was configurable.
 *
 * 日本語
 * シェルが表示する製品ブランド。空の値は「組み込みブランドを使う」を意味するので、
 * 何も設定しないデプロイは、ブランド設定機能が入る前とまったく同じ表示になる。
 * 【補足】ブランドの供給元は 2 つある: 埋め込み先ホストが props で渡すもの（logo を含められる）と、
 * daemon が設定から解決したもの（logoDataUri のみ）。
 */
export interface WebShellBrand {
  /**
   * Product name. Absent *or empty* means {@link DEFAULT_BRAND_NAME} — the
   * settings surface documents an empty value as "use the built-in name", and a
   * host mirroring that convention must not blank the sidebar.
   *
   * 製品名。未指定 *または空文字* なら {@link DEFAULT_BRAND_NAME} を使う。設定画面では空の値を
   * 「組み込み名を使う」と説明しており、その慣例に倣うホストがサイドバーを空白にしてはならないため。
   */
  name?: string;
  /**
   * Logo node rendered in place of the built-in mark. Only an embedding host
   * can supply this; the daemon-resolved brand carries `logoDataUri` instead.
   *
   * 組み込みマークの代わりに描画するロゴのノード（ReactNode）。これを渡せるのは埋め込み先ホストだけで、
   * daemon が解決したブランドは代わりに `logoDataUri` を持つ。
   */
  logo?: ReactNode;
  /**
   * Logo as a `data:image/svg+xml` URI.
   *
   * Always render it as an `img` src, never as injected markup. SVG loaded as
   * an image cannot run script; SVG injected into the document can, and the
   * daemon does not sanitize the file it read. This is the invariant that makes
   * the absence of a sanitizer on the server correct.
   *
   * 日本語
   * `data:image/svg+xml` 形式の URI で表したロゴ。
   *
   * 必ず `img` の src として描画し、マークアップとして文書に注入してはならない。画像として読み込んだ SVG は
   * スクリプトを実行できないが、文書に注入した SVG は実行できてしまい、daemon は読み込んだファイルを
   * サニタイズしない。この不変条件こそが「サーバー側にサニタイザーが無くても安全」である根拠。
   * 【補足】つまり dangerouslySetInnerHTML 等で埋め込むと XSS（クロスサイトスクリプティング）の穴になる。
   */
  logoDataUri?: string;
}

// 【補足】ブランド名が未設定・空のときに使う組み込みの製品名。
export const DEFAULT_BRAND_NAME = 'Qwen Code';

/**
 * The payload of `onBrandResolved` — the subset of `WebShellBrand` a host
 * document can act on. `logo` (a React node) is deliberately absent: a document
 * can apply a title and a favicon URI but never renders a node, and the node
 * has no stable identity to key a change notification on.
 *
 * 日本語
 * `onBrandResolved` のペイロード。`WebShellBrand` のうちホスト側のドキュメント（HTML ページ）が
 * 実際に扱える部分だけ。`logo`（React ノード）は意図的に除外している: ドキュメントはタイトルと
 * favicon の URI は適用できるがノードは描画しないし、ノードには変更通知のキーにできる安定した同一性も無い。
 * 【補足】`Pick<T, K>` は型 T からプロパティ K だけを抜き出した新しい型を作るユーティリティ型。
 */
export type WebShellResolvedBrand = Pick<WebShellBrand, 'name' | 'logoDataUri'>;

/**
 * Stable identity for "no brand configured". Returning a fresh `{}` from a hook
 * would change the provider value on every render and re-render every consumer.
 *
 * 日本語
 * 「ブランド未設定」を表す安定した（常に同じ参照の）オブジェクト。フックから毎回新しい `{}` を返すと、
 * レンダーのたびに Provider の値が変わったとみなされ、すべての利用側が再レンダーされてしまう。
 * 【補足】React は Context の値の変化を参照比較（Object.is）で判定するため、同じインスタンスを使い回す必要がある。
 */
export const EMPTY_BRAND: WebShellBrand = {};

const BrandContext = createContext<WebShellBrand>(EMPTY_BRAND);

// 【補足】App.tsx でツリーを包み、ブランド値を供給するコンポーネント。
export const BrandProvider = BrandContext.Provider;

export function useBrand(): WebShellBrand {
  return useContext(BrandContext);
}

export function useBrandName(): string {
  // Truthiness, not `??`: an empty name means "use the built-in one" on the
  // settings surface, so it must mean the same through the host prop.
  // 日本語: `??` ではなく真偽値判定（`||`）を使う。設定画面では空の名前が「組み込み名を使う」を
  // 意味するので、ホストの prop 経由でも同じ意味にしなければならない。
  // 【補足】`??` は null/undefined のときだけ右辺を使うが、`||` は空文字 '' でも右辺を使う。
  return useContext(BrandContext).name || DEFAULT_BRAND_NAME;
}
