// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）を PWA（Progressive Web App）として
// インストール可能にするための静的ファイル一覧を、デーモン側とブラウザ側で共有する。
// - packages/cli/src/serve/web-shell-static.ts がこの表を走査してルートを登録し、
//   Content-Type や Service-Worker-Allowed ヘッダーを決める。
// - packages/web-shell/client/pwa-registration.ts が WEB_SHELL_SERVICE_WORKER_ROUTE を使って
//   Service Worker を登録する。
// 両者が同じ定数を参照するので、片方だけパスを変えて壊れる事故を防げる。

/**
 * Public Web Shell PWA files mounted before bearer authentication.
 *
 * The daemon and standalone browser client both consume this table so their
 * route, content-type, and service-worker-scope contracts cannot drift apart.
 *
 * 日本語
 * Bearer 認証より前に（＝認証なしで）公開される Web Shell の PWA 用ファイル。
 * デーモンとスタンドアロンのブラウザクライアントの両方がこの表を使うことで、
 * ルート、Content-Type、Service Worker のスコープに関する取り決めがずれないようにする。
 *
 * 【補足】認証前に公開するのは、ブラウザがマニフェストや sw.js を取得する際に
 * Authorization ヘッダーを付けられないため。`as const` を付けると各値が
 * リテラル型・readonly として推論され、route 等を型安全に参照できる。
 */
export const WEB_SHELL_PWA_ASSETS = [
  {
    route: '/manifest.webmanifest',
    contentType: 'application/manifest+json',
    serviceWorkerAllowed: false,
  },
  {
    route: '/sw.js',
    contentType: 'application/javascript',
    serviceWorkerAllowed: true,
  },
] as const;

// 【補足】表の中から serviceWorkerAllowed が true の項目（= '/sw.js'）のルートを取り出す。
// 末尾の `!` は「undefined ではない」と型チェッカーに断言する非 null アサーション
// （表に必ず 1 件あることが前提）。
export const WEB_SHELL_SERVICE_WORKER_ROUTE = WEB_SHELL_PWA_ASSETS.find(
  ({ serviceWorkerAllowed }) => serviceWorkerAllowed,
)!.route;
