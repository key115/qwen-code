#!/usr/bin/env node

/**
 * Build the pinned UBRN N-API runtime with a copy-based RustBuffer boundary.
 *
 * Electron 20+ rejects external ArrayBuffers. UBRN 0.31.0-3 uses them as a
 * zero-copy optimization for every RustBuffer argument and return. The
 * generated SDK already copies RustBuffer contents while lowering/lifting, so
 * this compatibility build keeps the same values and ownership while using
 * JavaScript-owned Uint8Arrays at the N-API boundary.
 *
 * The patched source remains MPL-2.0 and comes from the exact, pinned
 * uniffi-bindgen-react-native development dependency.
 *
 * 日本語
 * バージョン固定した UBRN（uniffi-bindgen-react-native）の N-API ランタイムを、RustBuffer の
 * 受け渡しをコピー方式に変えてビルドする。
 *
 * Electron 20 以降は外部 ArrayBuffer（external ArrayBuffer: JS 外のメモリを指す ArrayBuffer）を拒否する。
 * UBRN 0.31.0-3 は RustBuffer の引数と戻り値すべてで、ゼロコピー最適化としてこれを使う。生成済みの SDK は
 * 値の変換（lowering/lifting）時に RustBuffer の内容を既にコピーしているので、この互換ビルドは
 * 値と所有権の扱いを変えずに、N-API の境界では JavaScript が所有する Uint8Array を使う。
 *
 * パッチを当てたソースのライセンスは MPL-2.0 のままで、正確にバージョン固定した
 * uniffi-bindgen-react-native 開発依存パッケージから取得している。
 *
 * 【補足】このファイルの役割: Rust 製 cua-driver を Node.js / Electron から呼ぶためのネイティブモジュール
 * （.node として読み込む共有ライブラリ）をビルドする CI 用スクリプト。
 * 呼び出し元: `.github/workflows/cd-cua-driver.yml`（`node scripts/build-node-runtime.mjs --output <path> [--target <triple>]`）。
 * 処理の流れ:
 *   1. node_modules 内の固定版 UBRN ソース（runtimes/core, runtimes/napi）を一時ディレクトリへコピー
 *   2. patchRegister / patchCall で Rust ソースを文字列置換し、ゼロコピーをコピー方式へ書き換え
 *   3. lib.rs の末尾に node-main-run-loop.rs（macOS のメインランループ駆動処理）を連結
 *   4. cargo build --release でビルドし、できた共有ライブラリを --output にコピー
 *   5. finally で一時ディレクトリを必ず削除
 * 置換対象の文字列が UBRN 側の変更で見つからない場合は例外で止まる（気づかないまま壊れたバイナリを作らないため）。
 */
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { resolveUbrn } from "./resolve-ubrn.mjs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// 【補足】コマンドライン引数 `--output <path>`（必須）と `--target <triple>`（任意、クロスコンパイル先）を解析する。
const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const driverRoot = resolve(scriptDirectory, "..")
const typescriptRoot = join(driverRoot, "typescript")
const upstreamRoot = resolveUbrn(typescriptRoot)
const outputIndex = process.argv.indexOf("--output")
if (outputIndex < 0 || !process.argv[outputIndex + 1]) {
  throw new Error("usage: build-node-runtime.mjs --output <path> [--target <triple>]")
}
const output = resolve(process.argv[outputIndex + 1])
const targetIndex = process.argv.indexOf("--target")
const target = targetIndex < 0 ? undefined : process.argv[targetIndex + 1]
if (targetIndex >= 0 && !target) throw new Error("missing --target value")

// 【補足】cargo に渡す環境変数を作る。Windows（MSVC）向けのときだけ RUSTFLAGS に CRT 静的リンクを追加する。
function cargoEnvironment() {
  const environment = { ...process.env }
  const buildsWindowsMsvc = target
    ? target.endsWith("-pc-windows-msvc")
    : process.platform === "win32"
  if (!buildsWindowsMsvc) return environment

  // Native npm packages must load on a clean Windows installation. The
  // upstream N-API runtime includes C++ objects, so MSVC's default dynamic
  // CRT linkage otherwise leaves VCRUNTIME140.dll as an undeclared system
  // prerequisite before any Cua code can run.
  // ネイティブ npm パッケージは、何も追加インストールしていない Windows でも読み込めなければならない。
  // 上流の N-API ランタイムには C++ のオブジェクトが含まれるため、MSVC 既定の動的 CRT リンクのままだと、
  // Cua のコードが動く前提条件として VCRUNTIME140.dll が（宣言されないまま）必要になってしまう。
  environment.RUSTFLAGS = [
    environment.RUSTFLAGS?.trim(),
    "-C target-feature=+crt-static",
  ].filter(Boolean).join(" ")
  return environment
}

// 【補足】typescript/package.json の devDependencies に書かれた UBRN のバージョンと、実際に
// インストールされているソースのバージョンが一致するか確認する。パッチは特定版のソースを前提にしているため。
const manifest = JSON.parse(readFileSync(join(typescriptRoot, "package.json"), "utf8"))
const expectedVersion = manifest.devDependencies?.["uniffi-bindgen-react-native"]
const upstreamManifestPath = join(upstreamRoot, "package.json")
if (!existsSync(upstreamManifestPath)) {
  throw new Error("missing pinned UBRN source; run corepack pnpm install at the repository root")
}
const actualVersion = JSON.parse(readFileSync(upstreamManifestPath, "utf8")).version
if (actualVersion !== expectedVersion) {
  throw new Error(`UBRN source mismatch: expected ${expectedVersion}, found ${actualVersion}`)
}

// 【補足】`needle` がちょうど 1 回だけ出現することを確認してから置換する。0 回や複数回なら
// 上流ソースが想定と変わったとみなして例外を投げる（誤ったパッチを黙って当てないため）。
function replaceOnce(source, needle, replacement, description) {
  const matches = source.split(needle).length - 1
  if (matches !== 1) throw new Error(`expected one ${description}, found ${matches}`)
  return source.replace(needle, replacement)
}

// 【補足】register/mod.rs の rustbuffer_alloc / rustbuffer_free 関数を書き換える。
// - alloc: Rust 側のメモリを指す外部 ArrayBuffer ではなく、V8（JS エンジン）が所有する Uint8Array を新規作成して返す。
// - free: JS 所有のメモリは GC が解放するので何もしない。
// 下のテンプレートリテラル内は生成される Rust コードそのもの（文字列）なので変更してはならない。
function patchRegister(source) {
  const allocStart = source.indexOf(
    "    let alloc_module = Arc::clone(&module);\n    let alloc_fn =",
  )
  const allocEndNeedle = '    result.set_named_property("rustbuffer_alloc", alloc_fn)?;'
  const allocEnd = source.indexOf(allocEndNeedle, allocStart)
  if (allocStart < 0 || allocEnd < 0) throw new Error("UBRN alloc block changed")
  source = `${source.slice(0, allocStart)}    let alloc_fn = env.create_function_from_closure("rustbuffer_alloc", move |ctx| {
        let size_arg: i32 = ctx.get(0)?;
        if size_arg < 0 {
            return Err(napi::Error::from_reason(
                "rustbuffer_alloc size must be non-negative".to_string(),
            ));
        }
        let len = usize::try_from(size_arg).map_err(|_| {
            napi::Error::from_reason("RustBuffer size exceeds addressable memory".to_string())
        })?;
        let typedarray = unsafe {
            napi_utils::create_uint8array(ctx.env.raw(), std::ptr::null(), len)?
        };
        unsafe { JsUnknown::from_raw(ctx.env.raw(), typedarray) }
    })?;
${source.slice(allocEnd)}`

  const freeStart = source.indexOf("    let free_module = Arc::clone(&module);")
  const freeEndNeedle = '    result.set_named_property("rustbuffer_free", free_fn)?;'
  const freeEnd = source.indexOf(freeEndNeedle, freeStart)
  if (freeStart < 0 || freeEnd < 0) throw new Error("UBRN free block changed")
  return `${source.slice(0, freeStart)}    let free_fn = env.create_function_from_closure("rustbuffer_free", move |ctx| {
        // Copy-mode buffers are JavaScript-owned. RustBuffer arguments are
        // separately allocated by rustbuffer_from_bytes inside call dispatch.
        ctx.env.get_undefined().map(|u| u.into_unknown())
    })?;
${source.slice(freeEnd)}`
}

// 【補足】call/mod.rs で、Rust 関数の戻り値 RustBuffer を JS へ渡す部分を書き換える。
// 元: Rust のメモリをそのまま JS に「引き渡す」（handoff、外部 ArrayBuffer）。
// 後: V8 所有の Uint8Array にコピーし、Rust 側のメモリはその場で解放する。
function patchCall(source) {
  source = replaceOnce(
    source,
    "rust_buffer_to_js_uint8array_handoff(env, *rb, capacity_symbol)",
    "rust_buffer_to_js_uint8array_copy(env, *rb, module.rb_ops().free_ptr)",
    "RustBuffer return dispatch",
  )
  source = replaceOnce(
    source,
    "fn rust_buffer_to_js_uint8array_handoff(\n    env: &napi::Env,\n    rb: RustBufferC,\n    capacity_symbol: &CapacitySymbol,\n)",
    "fn rust_buffer_to_js_uint8array_copy(\n    env: &napi::Env,\n    rb: RustBufferC,\n    free_ptr: *const c_void,\n)",
    "RustBuffer return function",
  )
  const bodyStart = source.indexOf(
    "    // Empty RustBuffer (capacity == 0 or null data): no allocation to alias,",
  )
  const bodyEndNeedle = "    Ok(unsafe { JsUnknown::from_raw(raw_env, typedarray)? })\n}"
  const bodyEnd = source.indexOf(bodyEndNeedle, bodyStart)
  if (bodyStart < 0 || bodyEnd < 0) throw new Error("UBRN RustBuffer return body changed")
  const replacement = `    // Electron disallows external ArrayBuffers. Copy into a V8-owned
    // Uint8Array, then release the Rust allocation before returning to JS.
    let typedarray = unsafe { napi_utils::create_uint8array(raw_env, rb.data, len) };
    unsafe { napi_utils::free_rustbuffer(rb, free_ptr) };
    let typedarray = typedarray?;
    Ok(unsafe { JsUnknown::from_raw(raw_env, typedarray)? })
}`
  return `${source.slice(0, bodyStart)}${replacement}${source.slice(bodyEnd + bodyEndNeedle.length)}`
}

// 【補足】ここからビルド本体。上流ソースを直接書き換えないよう、一時ディレクトリにコピーしてから作業する。
const temporaryRoot = mkdtempSync(join(tmpdir(), "cua-driver-node-runtime-"))
try {
  const runtimeRoot = join(temporaryRoot, "runtime")
  cpSync(join(upstreamRoot, "runtimes", "core"), join(runtimeRoot, "core"), {
    recursive: true,
  })
  cpSync(join(upstreamRoot, "runtimes", "napi"), join(runtimeRoot, "napi"), {
    recursive: true,
  })
  const registerPath = join(runtimeRoot, "napi", "src", "register", "mod.rs")
  writeFileSync(registerPath, patchRegister(readFileSync(registerPath, "utf8")))
  const callPath = join(runtimeRoot, "napi", "src", "call", "mod.rs")
  writeFileSync(callPath, patchCall(readFileSync(callPath, "utf8")))
  const entryPath = join(runtimeRoot, "napi", "src", "lib.rs")
  writeFileSync(entryPath, readFileSync(entryPath, "utf8") + "\n" +
    readFileSync(join(scriptDirectory, "node-main-run-loop.rs"), "utf8"))

  const args = ["build", "--release", "--manifest-path", join(runtimeRoot, "napi", "Cargo.toml")]
  if (target) args.push("--target", target)
  const result = spawnSync("cargo", args, {
    env: cargoEnvironment(),
    stdio: "inherit",
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`cargo exited with status ${result.status}`)

  // 【補足】ビルド成果物の場所を求める。CARGO_TARGET_DIR があればそれを使い、--target 指定時は
  // `<target>/release` の下になる。OS ごとに共有ライブラリの名前が違うので候補から存在するものを探す。
  const cargoTargetDirectory = process.env.CARGO_TARGET_DIR
    ? resolve(process.env.CARGO_TARGET_DIR)
    : join(runtimeRoot, "napi", "target")
  const targetDirectory = target
    ? join(cargoTargetDirectory, target, "release")
    : join(cargoTargetDirectory, "release")
  const candidates = [
    "libuniffi_runtime_napi.dylib",
    "libuniffi_runtime_napi.so",
    "uniffi_runtime_napi.dll",
  ]
  const built = candidates.map((name) => join(targetDirectory, name)).find(existsSync)
  if (!built) throw new Error(`missing built N-API runtime under ${targetDirectory}`)
  mkdirSync(dirname(output), { recursive: true })
  copyFileSync(built, output)
  console.log(`built ${basename(output)} from UBRN ${actualVersion}`)
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true })
}
