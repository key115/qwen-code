import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

// 【補足】このファイルの役割: macOS で「クリップボード（NSPasteboard）が取得できない」状況でも、
// CUA ドライバーの生成・再接続がクラッシュせず、クリップボード操作だけがエラー結果になり、
// クリップボードが使えるようになれば回復することを確かめる macOS 専用テスト。
// 仕組み:
//   1. test/native-macos-pasteboard-fixture.m（Objective-C）を clang で動的ライブラリにコンパイルする。
//      これは NSPasteboard.generalPasteboard をすり替え、環境変数 CUA_TEST_NIL_PASTEBOARD=1 なら nil を、
//      それ以外なら一意名のプライベートなペーストボードを返す（利用者の本物のクリップボードは触らない）。
//   2. DYLD_INSERT_LIBRARIES でそのライブラリを子プロセスの Node に注入し、下の script を実行する。
// 【補足】ネイティブライブラリの場所。環境変数があればそれを、無ければソースチェックアウトの .native/ を使う。
const nativeRoot = process.env.QWEN_CUA_SDK_NATIVE_DIR
  ? path.resolve(process.env.QWEN_CUA_SDK_NATIVE_DIR)
  : fileURLToPath(new URL("../.native/darwin-universal/", import.meta.url))

test(
  "a missing macOS pasteboard does not prevent creation or recovery",
  {
    skip:
      process.platform !== "darwin" ||
      !existsSync(path.join(nativeRoot, "libcua_driver_sdk.dylib")),
  },
  () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "cua-pasteboard-test-"))
    try {
      const library = path.join(scratch, "nil-pasteboard.dylib")
      const compile = spawnSync(
        "clang",
        [
          "-dynamiclib", "-framework", "AppKit",
          fileURLToPath(new URL("./native-macos-pasteboard-fixture.m", import.meta.url)),
          "-o", library,
        ],
        { encoding: "utf8", timeout: 30_000 },
      )
      assert.equal(compile.status, 0, compile.stderr || compile.error?.message)

      // 【補足】子プロセスで実行する ESM スクリプト（文字列なので中身は変更しないこと）。検証内容:
      //   1. ComputerUse（computer-use/index.js の高水準 API）が nil ペーストボードでも create / reconnect /
      //      close でき、再接続で connectionGeneration が 2 に増えること。
      //   2. CuaDriver でセッションを開始し、clipboardRead / clipboardWrite が例外ではなく
      //      isError: true と "clipboard is unavailable" の結果を返すこと。
      //   3. 環境変数を "0" に切り替えると（フィクスチャが毎回 getenv で確認するため）回復し、
      //      マルチバイト文字・絵文字を含むテキストや、PNG 画像・ファイル URL の書き込み／読み出しができること。
      //      （スクリプト内の英語コメント "The fixture returns a private named pasteboard, never the user's." の訳:
      //      このときフィクスチャが返すのはプライベートな名前付きペーストボードで、利用者のものでは決してない。）
      // ${JSON.stringify(...)} で、テスト側で決めたパスを JS の文字列リテラルとして安全に埋め込んでいる。
      const script = `
        import assert from "node:assert/strict";
        import { ComputerUse } from ${JSON.stringify(new URL("../computer-use/index.js", import.meta.url).href)};
        import { writeFileSync } from "node:fs";
        import { CuaDriver, StartSessionInput, ClipboardReadInput, ClipboardWriteInput } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
        let computer = await ComputerUse.create();
        try {
          assert.equal(await computer.getPlatform(), "macos");
          assert.equal((await computer.reconnect()).connectionGeneration, 2);
        } finally { await computer.close(); }
        computer = await ComputerUse.create();
        await computer.close();

        const driver = CuaDriver.create(undefined);
        const session = "nullable-pasteboard-test";
        try {
          assert.equal((await driver.startSession(StartSessionInput.new({ session }))).active, true);
          for (const includeText of [false, true]) {
            const result = await driver.clipboardRead(ClipboardReadInput.new({ session, includeText }));
            assert.equal(result.isError, true);
            assert.match(result.text, /clipboard is unavailable/);
          }
          const deniedWrite = await driver.clipboardWrite(ClipboardWriteInput.new({ session, text: "nil test" }));
          assert.equal(deniedWrite.isError, true);
          assert.match(deniedWrite.text, /clipboard is unavailable/);
          process.env.CUA_TEST_NIL_PASTEBOARD = "0";
          // The fixture returns a private named pasteboard, never the user's.
          for (const includeText of [false, true]) {
            const result = await driver.clipboardRead(ClipboardReadInput.new({ session, includeText }));
            assert.equal(result.isError, false);
          }
          const text = "clipboard recovery 中文🙂";
          const textWrite = await driver.clipboardWrite(ClipboardWriteInput.new({ session, text }));
          assert.equal(textWrite.isError, false, textWrite.text);
          const textRead = await driver.clipboardRead(ClipboardReadInput.new({ session, includeText: true }));
          assert.equal(JSON.parse(textRead.structuredJson).text, text);
          const png = ${JSON.stringify(path.join(scratch, "fixture.png"))};
          writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgZGL+DwABFAEG1rmmRQAAAABJRU5ErkJggg==", "base64"));
          for (const [field, type] of [["imagePath", "public.png"], ["filePath", "public.file-url"]]) {
            const written = await driver.clipboardWrite(ClipboardWriteInput.new({ session, [field]: png }));
            assert.equal(written.isError, false, written.text);
            assert.ok(JSON.parse(written.structuredJson).types.includes(type));
          }
        } finally {
          await driver.shutdown();
          driver.uniffiDestroy();
        }
      `
      // 【補足】`--input-type=module -e` で文字列を ESM として実行する。DYLD_INSERT_LIBRARIES は macOS の
      // 動的リンカーに追加ライブラリを先読みさせる仕組みで、子プロセスにだけフィクスチャを効かせる。
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          QWEN_CUA_SDK_NATIVE_DIR: nativeRoot,
          DYLD_INSERT_LIBRARIES: library,
          CUA_TEST_NIL_PASTEBOARD: "1",
        },
      })
      assert.equal(child.status, 0, child.stderr || child.error?.message)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
)
