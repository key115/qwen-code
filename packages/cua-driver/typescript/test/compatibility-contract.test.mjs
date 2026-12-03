import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// 【補足】このファイルの役割: 公開済み npm パッケージ `@qwen-code/cua-sdk` の「互換性契約（compatibility contract）」
// を守れているかを検証するテスト。packages/cua-driver/compat-fixtures/typescript-package.json に
// 「過去にリリースした公開 API の一覧」が記録されており、ビルド成果物（dist/ の .d.ts）や package.json の
// exports がそれを全部まだ含んでいるかを照合する。
// 実行: packages/cua-driver/typescript の `npm test`（npm run build の後に `node --test test/*.test.mjs`）。
// 【補足】これが無いと、Rust 側の UniFFI 生成コードの変更やリファクタリングで型・関数がこっそり消えても気付けず、
// SDK を使っている外部アプリが更新後にコンパイルエラーになる（破壊的変更の検出用）。
// 【補足】vitest ではなく Node 標準のテストランナー（node:test）と node:assert/strict を使っている。

// 【補足】ESM には __dirname が無いので import.meta.url（このファイルの file:// URL）から求める。
// test/ の 1 つ上 = packages/cua-driver/typescript がパッケージルート。
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(packageRoot, "..", "compat-fixtures", "typescript-package.json"),
    "utf8",
  ),
)

// 【補足】連続する空白・改行を 1 個の空白にそろえる。.d.ts の改行位置やインデントが変わっただけで
// 「宣言が消えた」と誤検知しないよう、比較前に両側をこれで正規化する。
const normalize = (value) => value.replace(/\s+/g, " ").trim()

// 【補足】1 つのテストの中で、fixture の 5 つの項目を順番に照合する:
//   1. package_exports: package.json の exports（"." / "./embedded" / "./electron"）が記録と完全一致するか。
//   2. root_declaration_exports: 生成された .d.ts に、記録された型・クラス名が export されているか。
//   3. cua_driver_declarations: CuaDriver クラスのメソッド宣言（シグネチャ文字列）が残っているか。
//   4. native_entrypoint_fragments: src/native/index.ts の再エクスポート記述が残っているか。
//   5. entrypoint_declarations: dist/embedded.d.ts などサブパスごとの宣言が残っているか。
// 「追加」は許し「削除・変更」だけを検出する（記録にあるものが含まれているかだけを見る）点が要点。
test("released package exports and declarations remain available", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  )
  for (const [subpath, conditions] of Object.entries(fixture.package_exports)) {
    assert.deepEqual(packageJson.exports[subpath], conditions)
  }

  const nativeDeclarations = [
    "cua_driver_contract.d.ts",
    "cua_driver_sdk.d.ts",
  ].map((name) =>
    fs.readFileSync(path.join(packageRoot, "dist", "native", name), "utf8"),
  ).join("\n")
  // 【補足】`export declare class Foo` / `export declare function foo` / `export type Foo` /
  // `export interface Foo` などの行から名前だけを抜き出す正規表現。
  // グループ 1 が declare 系、グループ 2 が type/interface 系の名前で、`match[1] ?? match[2]` でどちらかを取る
  // （`??` は左辺が null/undefined のときだけ右辺を使う演算子）。`gm` フラグで複数行を行頭基準で全件検索する。
  const declarationPattern =
    /^export declare (?:abstract )?(?:class|enum|function|const)\s+([A-Za-z0-9_]+)|^export (?:type|interface)\s+([A-Za-z0-9_]+)/gm
  const actualExports = new Set(
    [...nativeDeclarations.matchAll(declarationPattern)].map(
      (match) => match[1] ?? match[2],
    ),
  )
  for (const expected of fixture.root_declaration_exports) {
    assert.ok(actualExports.has(expected), `missing declaration export ${expected}`)
  }

  const normalizedSdk = normalize(
    fs.readFileSync(
      path.join(packageRoot, "dist", "native", "cua_driver_sdk.d.ts"),
      "utf8",
    ),
  )
  for (const declaration of fixture.cua_driver_declarations) {
    assert.ok(
      normalizedSdk.includes(normalize(declaration)),
      `missing CuaDriver declaration: ${declaration}`,
    )
  }

  // 【補足】ここだけは dist ではなくソース（src/native/index.ts）を直接読み、再エクスポートの記述を確認する。
  const nativeEntrypoint = fs.readFileSync(
    path.join(packageRoot, "src", "native", "index.ts"),
    "utf8",
  )
  for (const fragment of fixture.native_entrypoint_fragments) {
    assert.ok(
      normalize(nativeEntrypoint).includes(normalize(fragment)),
      `native entrypoint no longer exposes ${fragment}`,
    )
  }

  // 【補足】entrypoint はキー（例: "embedded.d.ts"）、fragments はその .d.ts に含まれるべき宣言文字列の配列。
  for (const [entrypoint, fragments] of Object.entries(
    fixture.entrypoint_declarations,
  )) {
    const declarations = fs.readFileSync(
      path.join(packageRoot, "dist", entrypoint),
      "utf8",
    )
    for (const fragment of fragments) {
      assert.ok(
        normalize(declarations).includes(normalize(fragment)),
        `${entrypoint} no longer exposes ${fragment}`,
      )
    }
  }
})
