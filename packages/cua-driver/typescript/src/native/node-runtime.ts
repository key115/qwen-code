// 【補足】このファイルの役割: uniffi-bindgen-react-native が生成した FFI バインディング
// （src/native/cua_driver_sdk-ffi.ts / cua_driver_contract-ffi.ts）が `import lib from "./node-runtime.js"`
// で読み込む「Node 用ランタイムアダプター」。生成コードは本来 `@ubjs/node` を import するが、
// scripts/generate-uniffi-bindings.mjs の normalizeTypeScript() がこのファイルへの import に書き換える。
// 提供するもの:
//   - FfiType: 生成コードが FFI 関数の引数・戻り値の型を記述するのに使う型タグ表
//   - resolveLibPath: Rust 共有ライブラリ（libcua_driver_sdk.*）の絶対パスを返す関数
//   - UniffiNativeModule: N-API ネイティブアドオン（cua_driver_node_runtime.node）が公開する FFI 呼び出し本体
//   - retainMainRunLoop / withMainRunLoop: macOS の AppKit メインランループを Node から定期的に回す仕組み
//     （src/index.ts の withUiHost() や paste ラッパーから呼ばれる）
// 関連: src/native-assets.ts（パス解決）、scripts/node-main-run-loop.rs（pump_main_run_loop の Rust 実装）。
// 【補足】このファイル自体は生成ファイル一覧（.cua-driver-uniffi-generated-files）に含まれない手書きファイル。
// 【補足】createRequire は ESM から CommonJS の require() を得る標準 API。ネイティブアドオン（.node）は
// ESM の import では読めないため require() で読み込む。
import { createRequire } from "node:module"
import {
  resolveCuaSdkLibraryPath,
  resolveCuaSdkRuntimePath,
} from "../native-assets.js"

// 【補足】FFI 型タグの表。生成コード側で `FfiType.Int32` や `FfiType.Callback("名前")` のように使い、
// ネイティブ関数のシグネチャ（引数・戻り値の型）をランタイムへ伝える。
// プリミティブ型は固定オブジェクト、Callback/Struct/Reference/MutReference は名前や内側の型を
// 受け取ってタグを作るファクトリー関数になっている（Java でいう enum + パラメーター付きファクトリーに近い）。
// 【推測】@ubjs/node が公開している FfiType と同じ形を再現して、生成コードを無改変で動かすためのもの。
const FfiType = {
  UInt8: { tag: "UInt8" },
  Int8: { tag: "Int8" },
  UInt16: { tag: "UInt16" },
  Int16: { tag: "Int16" },
  UInt32: { tag: "UInt32" },
  Int32: { tag: "Int32" },
  UInt64: { tag: "UInt64" },
  Int64: { tag: "Int64" },
  Float32: { tag: "Float32" },
  Float64: { tag: "Float64" },
  Handle: { tag: "Handle" },
  RustBuffer: { tag: "RustBuffer" },
  ForeignBytes: { tag: "ForeignBytes" },
  RustCallStatus: { tag: "RustCallStatus" },
  VoidPointer: { tag: "VoidPointer" },
  Void: { tag: "Void" },
  Callback: (name: string) => ({ tag: "Callback", name }),
  Struct: (name: string) => ({ tag: "Struct", name }),
  Reference: (inner: unknown) => ({ tag: "Reference", inner }),
  MutReference: (inner: unknown) => ({ tag: "MutReference", inner }),
}

// 【補足】モジュール読み込み時（最初の import 時）に一度だけネイティブ資産のパスを解決する。
// ペイロードが未インストールなら native-assets.ts が例外を投げ、この時点で import 自体が失敗する。
// resolveLibPath は生成コード側の `resolveLibPath()` 呼び出しに合わせた引数なしの関数で、常に同じパスを返す。
const sdkLibrary = resolveCuaSdkLibraryPath()
const runtimePath = resolveCuaSdkRuntimePath()
const resolveLibPath = () => sdkLibrary
const require = createRequire(import.meta.url)
// 【補足】ネイティブアドオンを読み込み、FFI 本体（UniffiNativeModule）と
// ランループを 1 回分回す関数（pumpMainRunLoop、Rust 側 pump_main_run_loop）を取り出す。
// `as { ... }` は型アサーション（Java のキャストに近いが実行時チェックはない）。
const { UniffiNativeModule, pumpMainRunLoop } = require(runtimePath) as {
  UniffiNativeModule: unknown
  pumpMainRunLoop: () => void
}

// 【補足】ランループポンプの状態（モジュール内のシングルトン状態）:
//   - users: retainMainRunLoop() で取得され、まだ解放されていない利用者の数（参照カウント）
//   - timer: 10ms 間隔で pumpMainRunLoop() を呼ぶ setInterval のハンドル。未起動なら undefined
//   - nativeIsLive: ネイティブ側がまだポンプを必要としているかを返す関数（src/index.ts から
//     cua_driver_sdk.ts の nativeUiNeedsPump が渡される）。最後に渡されたものが保持される
// 【補足】`ReturnType<typeof setInterval>` は setInterval の戻り値型を取り出すユーティリティ型。
// Node では Timeout オブジェクト、ブラウザでは number なので、環境差を吸収するためにこう書く。
let users = 0
let timer: ReturnType<typeof setInterval> | undefined
let nativeIsLive: (() => boolean) | undefined

// 【補足】利用者が 0 人で、かつネイティブ側もポンプ不要（または判定関数なし）になったときだけタイマーを止める。
// 利用者が全員解放しても、ネイティブ UI やペースト後片付けが進行中なら nativeIsLive() が true を返し、
// タイマーは動き続ける（タイマーのコールバック内でも毎回この判定をするので、不要になった時点で止まる）。
function stopWhenIdle() {
  if (users === 0 && !nativeIsLive?.() && timer) {
    clearInterval(timer)
    timer = undefined
  }
}

// 【補足】メインランループのポンプを「借りる」関数。戻り値は解放用の関数（release）。
// 手順:
//   1. まず同期的に 1 回 pumpMainRunLoop() を呼ぶ（macOS 以外では Rust 側が何もしない no-op。
//      macOS で Worker スレッドから呼ぶとエラーになり、その例外がここで呼び出し元へ伝わる）。
//   2. liveness が渡されたら nativeIsLive として保存する。
//   3. 参照カウント users を増やし、タイマーが無ければ 10ms 間隔のタイマーを起動する。
//      timer.unref() により、このタイマーだけが残っていても Node プロセスの終了を妨げない。
//   4. 返す release は冪等（released フラグで 2 回目以降の呼び出しを無視）で、カウントを減らして停止判定する。
// 【補足】Node は自前のイベントループで動き、macOS の AppKit（NSApp）のランループを自動では回さない。
// ネイティブ UI やクリップボード処理がメインスレッドのランループに依存するため、JS 側から定期的に回す必要がある。
export function retainMainRunLoop(liveness?: () => boolean): () => void {
  pumpMainRunLoop()
  if (liveness) nativeIsLive = liveness
  users++
  if (!timer) {
    timer = setInterval(() => {
      pumpMainRunLoop()
      stopWhenIdle()
    }, 10)
    timer.unref()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    users--
    stopWhenIdle()
  }
}

// 【補足】非同期処理 operation の実行中だけランループのポンプを保持し、終了時（成功・失敗とも）に
// finally で必ず解放するヘルパー。Java の try-with-resources に相当する使い方。
// src/index.ts の paste / callTool("paste") ラッパーから呼ばれる。
export async function withMainRunLoop<T>(operation: () => Promise<T>): Promise<T> {
  const release = retainMainRunLoop()
  try {
    return await operation()
  } finally {
    release()
  }
}

// 【補足】生成された *-ffi.ts が `const { UniffiNativeModule, FfiType, resolveLibPath } = lib;` として
// 分割代入で受け取る default export。形を変えると生成コードが動かなくなる。
export default { FfiType, resolveLibPath, UniffiNativeModule }
