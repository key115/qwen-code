/**
 * Rust-backed SDK for Cua Driver client applications.
 *
 * Agents should configure `qwen-cua-driver mcp` through their runtime's existing
 * MCP client instead of importing a language MCP facade.
 *
 * 日本語
 * Cua Driver クライアントアプリ向けの Rust 実装ベースの SDK。
 *
 * エージェントは、言語ごとの MCP ファサードを import するのではなく、ランタイムが既に持っている
 * MCP クライアントで `qwen-cua-driver mcp` を設定して使うべきである。
 *
 * 【補足】このファイルの役割: `@qwen-code/cua-sdk` パッケージルート（package.json の "." → dist/index.js）。
 * UniFFI 生成コード（./native/*.js、Rust ライブラリへの FFI バインディング）をそのまま再エクスポートしつつ、
 * 読み込み時（モジュール評価時）に次の 2 点だけ TypeScript 側で上書き（モンキーパッチ）する:
 *   1. CuaDriver / CuaDriverSession の paste・callTool("paste") を、macOS のメインランループ
 *      （AppKit の run loop）をポンプしながら実行するようラップする。
 *   2. CuaDriver の各ファクトリー関数（create 等）に SdkClientKind.Typescript を付与し、
 *      UI ホストが利用可能であることを Rust 側に通知してから生成する。
 * 主な呼び出し元: computer-use/index.js の loadCuaDriver()（`import('@qwen-code/cua-sdk')`）、
 * packages/node-repl のセル実行環境。テスト: test/paste-host-bridge.test.mjs など。
 */
import {
  CuaDriver,
  CuaDriverSession,
  nativeUiNeedsPump,
  setNativeUiHostAvailable,
  SdkClientKind,
} from "./native/cua_driver_sdk.js"
import { retainMainRunLoop, withMainRunLoop } from "./native/node-runtime.js"

// 【補足】ドライバー生成（construct）の間だけ「この Node プロセスは UI ホストとしてメインランループを
// 回せる」と Rust 側へ通知するヘルパー。手順:
//   1. retainMainRunLoop() で 10ms 間隔のランループポンプを開始（参照カウント方式、node-runtime.ts）。
//      nativeUiNeedsPump を渡し、ネイティブ側がまだ UI ポンプを必要とする間はタイマーを止めないようにする。
//   2. setNativeUiHostAvailable(true) でフラグを立て、戻り値として以前の値を受け取る。
//   3. construct() を実行して結果を返す。
//   4. finally で以前のフラグ値を復元し、最後に必ず release() でポンプの参照を解放する
//      （try/finally を入れ子にして、復元が例外を投げても release を確実に実行する）。
// 【補足】`<T>` はジェネリクス。Java の `<T> T withUiHost(Supplier<T>)` に相当する。
function withUiHost<T>(construct: () => T): T {
  const release = retainMainRunLoop(nativeUiNeedsPump)
  let previous: boolean | undefined
  try {
    previous = setNativeUiHostAvailable(true)
    return construct()
  } finally {
    try {
      if (previous !== undefined) setNativeUiHostAvailable(previous)
    } finally {
      release()
    }
  }
}

// 【補足】生成クラスのプロトタイプを直接書き換えて paste を差し替える（JavaScript のプロトタイプは
// 実行時に変更可能で、Java のクラスと違い既存インスタンスにも即座に反映される）。
// 元のメソッドを変数に退避し、`paste.call(this, ...)` で元の this を保ったまま呼び出す。
// 中断シグナル（AbortSignal）は「開始前」と「完了後」にだけ確認し、実行中のネイティブ処理には渡さない。
for (const prototype of [CuaDriver.prototype, CuaDriverSession.prototype]) {
  const paste = prototype.paste
  prototype.paste = async function (input, options) {
    // 【補足】`options?.signal` はオプショナルチェーン。options が undefined なら何もしない。
    options?.signal.throwIfAborted()
    // A dispatched paste must finish clipboard cleanup before cancellation
    // can stop the host's AppKit pump or free its native future.
    //
    // 日本語
    // 一度ディスパッチされたペーストは、中断（cancellation）によってホストの AppKit ポンプが
    // 止められたりネイティブ Future が解放されたりする前に、クリップボードの後片付けまで完了させる必要がある。
    // 【補足】そのため元の paste には options（signal）を渡さず、withMainRunLoop でランループを
    // ポンプし続けながら最後まで待つ。中断は完了後の throwIfAborted() で呼び出し元に伝える。
    const result = await withMainRunLoop(() => paste.call(this, input))
    options?.signal.throwIfAborted()
    return result
  }
  // 【補足】汎用ツール呼び出し callTool でも、ツール名が "paste" のときだけ上と同じ扱いにする。
  // それ以外のツールは元の実装へ options（signal 含む）ごとそのまま委譲する。
  const callTool = prototype.callTool
  prototype.callTool = async function (name, argumentsJson, options) {
    if (name !== "paste") return callTool.call(this, name, argumentsJson, options)
    options?.signal.throwIfAborted()
    const result = await withMainRunLoop(() => callTool.call(this, name, argumentsJson))
    options?.signal.throwIfAborted()
    return result
  }
}

// The same native library backs Python and TypeScript. The package root tags
// both the canonical same-process constructor and the temporary daemon
// compatibility constructor with the importing runtime.
//
// 日本語
// Python と TypeScript は同じネイティブライブラリを共有している。パッケージルートでは、
// 正規の同一プロセス用コンストラクタと、一時的なデーモン互換コンストラクタの両方に、
// import 元のランタイム種別（ここでは TypeScript）をタグ付けする。
// 【補足】各静的ファクトリーを「...WithClientKind(..., SdkClientKind.Typescript)」版で上書きする。
// UI を扱う生成系（create / createConfigured*）は withUiHost で包む。
// createPrivateWorker と connect（socketPath 指定のデーモン互換接続）は withUiHost を使わない。
// 【推測】これらは UI 処理を別プロセス側で行うため、このプロセスのランループをポンプする必要がない。
CuaDriver.create = (options) =>
  withUiHost(() =>
    CuaDriver.createWithClientKind(options, SdkClientKind.Typescript),
  )
CuaDriver.createConfigured = (options) =>
  withUiHost(() =>
    CuaDriver.createConfiguredWithClientKind(options, SdkClientKind.Typescript),
  )
CuaDriver.createConfiguredWithAuthorizationHost = (options, host) =>
  withUiHost(() =>
    CuaDriver.createConfiguredWithAuthorizationHostAndClientKind(
      options,
      host,
      SdkClientKind.Typescript,
    ),
  )
CuaDriver.createConfiguredWithActivityObserver = (options, observer) =>
  withUiHost(() =>
    CuaDriver.createConfiguredWithActivityObserverAndClientKind(
      options,
      observer,
      SdkClientKind.Typescript,
    ),
  )
CuaDriver.createConfiguredWithHostIntegrations = (options, host, observer) =>
  withUiHost(() =>
    CuaDriver.createConfiguredWithHostIntegrationsAndClientKind(
      options,
      host,
      observer,
      SdkClientKind.Typescript,
    ),
  )
CuaDriver.createPrivateWorker = (options) =>
  CuaDriver.createPrivateWorkerWithClientKind(options, SdkClientKind.Typescript)
CuaDriver.connect = (socketPath: string | undefined) =>
  CuaDriver.connectWithClientKind(socketPath, SdkClientKind.Typescript)

// 【補足】生成コードの公開 API をすべて再エクスポートする（上で書き換えた CuaDriver も同一オブジェクト）。
// ./native/index.js は読み込み時にネイティブライブラリの initialize() を実行する。
export * from "./native/index.js"
export { default } from "./native/index.js"
