/**
 * Embedded-host exports backed by the same Rust/UniFFI implementation as the
 * package root. This subpath is organizational only; it contains no independent
 * process, socket, authorization, or restart logic.
 *
 * 日本語
 * 組み込みホスト（embedded host）向けのエクスポート。パッケージルートと同じ Rust/UniFFI 実装に
 * 支えられている。このサブパスは整理のためだけのもので、独自のプロセス・ソケット・認可・再起動の
 * ロジックは一切持たない。
 *
 * 【補足】このファイルの役割: `@qwen-code/cua-sdk/embedded` サブパス（package.json の exports）の実体。
 * 自アプリのプロセス内に CUA ドライバーを組み込むためのクラス・型（EmbeddedCuaDriverHost など）を
 * UniFFI 生成コード ./native/cua_driver_sdk.js からそのまま再エクスポートするだけ。
 * 利用箇所: test/embedded.test.mjs, test/native-loader.test.mjs, test/electron-main-fixture.mjs。
 * 【補足】パッケージルート（index.ts）と違い、TypeScript 用の生成関数差し替え（paste のラップや
 * ClientKind 付与）はここでは行わない。
 */
export {
  EmbeddedCuaDriverHost,
  EmbeddedDriverConnection,
  EmbeddedDriverError,
  EmbeddedDriverExit,
  EmbeddedDriverHostOptions,
  EmbeddedDriverHostState,
  EmbeddedEnvironmentVariable,
  EmbeddedMcpConfiguration,
  EmbeddedPermissionMode,
} from "./native/cua_driver_sdk.js"
