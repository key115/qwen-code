/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { transformSync } from 'esbuild';
import { BrowserRuntimeError } from '../src/bridge/errors.js';
import { jpegDimensions } from '../src/playwright/runtime-helpers.js';

// 【補足】このファイルの役割: E2E スモークスクリプト（scripts/managed-chrome-preflight.ts と
// scripts/smoke-qwen-saucedemo.ts）に埋め込まれた「判定ロジック」だけを、実ブラウザーや LLM を使わずに検証する。
// それらのスクリプトはトップレベル await で即実行されるため import できない。そこで次の手法を取る:
//   1. スクリプトのソースを文字列として読み込み、indexOf / 正規表現で対象の関数・式の範囲を切り出す
//   2. esbuild の transformSync() で TypeScript → JavaScript に変換する
//   3. node:vm の runInNewContext() で、必要な依存だけを入れた隔離コンテキストで評価する
// 切り出しの目印（'const packageRoot =' など）がスクリプト側で変わると assert.ok で即失敗し、
// 「判定ロジックが検証されないまま残る」ことを防ぐ。

// 【補足】preflight スクリプトから「スクリーンショットの検証式」（const screenshotBytes = ... から
// 次の playwright.evaluate 呼び出しの直前まで）を正規表現の先読み (?=...) で切り出す。
const preflight = readFileSync(
  new URL('./managed-chrome-preflight.ts', import.meta.url),
  'utf8',
);
const screenshotCheck = preflight.match(
  /const screenshotBytes =[\s\S]*?(?=\n\s*await runtime\.dispatch\('playwright\.evaluate')/,
)?.[0];
assert.ok(screenshotCheck, 'Preflight screenshot assertion must be exercised');

// 【補足】切り出した検証式を、screenshot 変数（base64 と MIME タイプ）を差し込んだ VM コンテキストで実行する。
// 検証失敗時は式中の assert が例外を投げるので、テストでは toThrow で判定できる。
// `screenshotCheck!` の `!` は非 null アサーション（直前の assert.ok で存在を保証済みと型に伝える）。
function validateScreenshot(bytes: Buffer, mimeType = 'image/jpeg'): void {
  runInNewContext(screenshotCheck!, {
    Buffer,
    assert,
    jpegDimensions,
    screenshot: { base64: bytes.toString('base64'), mimeType },
  });
}

// 【補足】preflight が「スクリーンショットは 100x50 の JPEG（CSS ピクセルのクリップ契約どおり）」を
// 正しく判定できるかを検証する。
describe('preflight screenshot validation', () => {
  // JPEG SOF dimensions, independently encoded for the required 100x50 clip.
  // 必要な 100x50 のクリップに合わせて、独立に組み立てた JPEG の SOF（Start Of Frame）寸法情報。
  // 【補足】バイト列の内訳: FFD8=SOI（画像開始）, FFC0=SOF0, 0x000B=セグメント長, 8=精度,
  // 0x0032=高さ 50, 0x0064=幅 100, 以降コンポーネント情報, FFD9=EOI（画像終了）。
  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 50, 0, 100, 1, 1, 0x11, 0, 0xff, 0xd9,
  ]);

  // 【補足】正しい 100x50 の JPEG は受理されること。
  it('accepts the JPEG clip returned by the screenshot contract', () => {
    expect(() => validateScreenshot(jpeg)).not.toThrow();
  });

  // 【補足】オフセット 9（幅フィールド）を 200 に書き換え、寸法違いを拒否すること。
  it('rejects the wrong decoded dimensions', () => {
    const oversized = Buffer.from(jpeg);
    oversized.writeUInt16BE(200, 9);
    expect(() => validateScreenshot(oversized)).toThrow();
  });

  // 【補足】中身が JPEG でも MIME タイプが image/png と申告されていれば拒否すること。
  it('rejects a mismatched MIME type', () => {
    expect(() => validateScreenshot(jpeg, 'image/png')).toThrow();
  });

  // 【補足】PNG シグネチャ + IHDR に 100x50 を書いた PNG でも、JPEG 契約に反するので拒否すること
  // （寸法だけ合っていれば通る、という抜け穴が無いことの確認）。
  it('rejects a PNG header even with the expected IHDR dimensions', () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(100, 16);
    png.writeUInt32BE(50, 20);
    expect(() => validateScreenshot(png, 'image/png')).toThrow();
  });
});

// 【補足】smoke-qwen-saucedemo.ts 冒頭の「ビルド成果物の存在確認」部分（'const packageRoot =' から
// withManagedChrome 呼び出しの直前まで）を検証する。
// 一時ディレクトリに偽のリポジトリ構成（dist/cli.js、node-repl、import 専用 exports を持つ cua-sdk、
// その配下の browser-use と playwright-core）を作り、切り出したコードを別 Node プロセスで実行する。
// 狙い: `@qwen-code/cua-sdk/runtime` のように exports に "import" 条件しか無いパッケージでも
// 解決でき、そこから辿った browser-use の native-host.js 欠落を検出できること。
describe('smoke artifact preflight', () => {
  // 【補足】missingHost=false なら終了コード 0、true なら ENOENT と native-host.js を含むエラーで失敗することを期待。
  it.each([false, true])(
    'resolves import-only CUA exports before checking Browser SDK artifacts (missing host: %s)',
    (missingHost) => {
      const root = mkdtempSync(join(tmpdir(), 'qwen-smoke-preflight-'));
      const write = (name: string, text = '') => {
        const target = join(root, name);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      };
      try {
        write('dist/cli.js');
        write('packages/node-repl/dist/index.js');
        const sdk = 'packages/node-repl/node_modules/@qwen-code/cua-sdk';
        write(
          `${sdk}/package.json`,
          JSON.stringify({
            type: 'module',
            exports: { './runtime': { import: './lib/runtime-entry.js' } },
          }),
        );
        write(`${sdk}/lib/runtime-entry.js`);
        const browser = `${sdk}/node_modules/@qwen-code/browser-use`;
        write(
          `${browser}/package.json`,
          JSON.stringify({ exports: { './package.json': './package.json' } }),
        );
        write(`${browser}/dist/index.js`);
        if (!missingHost) write(`${browser}/dist/native-host.js`);
        write(`${browser}/node_modules/playwright-core/package.json`, '{}');
        const smoke = readFileSync(
          new URL('./smoke-qwen-saucedemo.ts', import.meta.url),
          'utf8',
        );
        // 【補足】import.meta.url を「偽リポジトリ内のビルド済みスクリプトの URL」に置換し、
        // packageRoot / repositoryRoot が一時ディレクトリを指すようにする。
        // 切り出したコードが使う import 文は --eval の文字列側で補い、cwd は tmpdir() にして
        // 作業ディレクトリに依存しない解決であることも確かめる。
        const start = smoke.indexOf('const packageRoot =');
        const end = smoke.indexOf("await withManagedChrome('sauce'");
        assert.ok(start >= 0 && end > start);
        const builtUrl = pathToFileURL(
          join(
            root,
            'packages/browser-use/dist/scripts/smoke-qwen-saucedemo.js',
          ),
        ).href;
        const code = transformSync(
          smoke
            .slice(start, end)
            .replaceAll('import.meta.url', JSON.stringify(builtUrl)),
          { loader: 'ts', target: 'node22' },
        ).code;
        const result = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            `
        import assert from 'node:assert/strict';
        import { access } from 'node:fs/promises';
        import { createRequire } from 'node:module';
        import { dirname, join, resolve } from 'node:path';
        import { fileURLToPath } from 'node:url';
        import { spawnSync } from 'node:child_process';
        ${code}
      `,
          ],
          { cwd: tmpdir(), encoding: 'utf8', timeout: 20_000 },
        );
        expect(result.error).toBeUndefined();
        if (missingHost) {
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain('ENOENT');
          expect(result.stderr).toContain('native-host.js');
        } else {
          expect(result.status, result.stderr).toBe(0);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

// 【補足】smoke-qwen-saucedemo.ts の最終判定オブジェクト `checks` と、そこで使う
// preloadedBrowserUsed()（エージェントが事前読み込み済みブラウザーを正しく使ったか）を検証する。
// エージェント（LLM）の自己申告ではなく、実際のツール呼び出し履歴から判定できているかが要点。
describe('smoke observation claims', () => {
  const smoke = readFileSync(
    new URL('./smoke-qwen-saucedemo.ts', import.meta.url),
    'utf8',
  );
  const checks = smoke.match(/const checks = \{[\s\S]*?\n {4}\};/)?.[0];
  assert.ok(checks, 'Smoke checks must be exercised');
  const helperStart = smoke.indexOf('function preloadedBrowserUsed(');
  const helperEnd = smoke.indexOf('\n}\n', helperStart) + 3;
  assert.ok(helperStart >= 0, 'preloadedBrowserUsed must be exercised');
  const preloadedBrowserUsed = runInNewContext(
    transformSync(smoke.slice(helperStart, helperEnd), {
      loader: 'ts',
      target: 'node22',
    }).code + '\npreloadedBrowserUsed;',
    {},
  ) as (calls: Array<{ code: string; output: string }>) => boolean;

  // 【補足】正常系の最初の node-repl 呼び出し: cua.getBrowser() でブラウザーを取得し、
  // 出力に SDK ドキュメント見出し '# Qwen Browser Use' が含まれる。
  const bootstrap = {
    code: 'var browser = await cua.getBrowser();',
    output: '# Qwen Browser Use\nBrowser documentation',
  };

  // 【補足】[ラベル, 呼び出し履歴, 期待値] の表形式テスト。true になるのは正常なブートストラップだけで、
  // 呼び出し無し・出力無し（失敗/未観測）・コメントアウト・文字列として出力しただけ・手動 import・
  // ブートストラップ前に別のセットアップ・ブートストラップ後のフォールバック import はすべて false。
  // checks の他の項目（完了ページ観測・合計金額）は固定値を与え、常に true であることも併せて確認する。
  it.each([
    ['the preloaded browser bootstrap', [bootstrap], true],
    ['no calls', [], false],
    ['a failed or unobserved bootstrap', [{ ...bootstrap, output: '' }], false],
    [
      'a comment',
      [{ ...bootstrap, code: '// await cua.getBrowser();' }],
      false,
    ],
    [
      'printed code',
      [{ ...bootstrap, code: 'nodeRepl.write("cua.getBrowser()");' }],
      false,
    ],
    [
      'a manually imported SDK',
      [
        {
          ...bootstrap,
          code: "await (await import('/elsewhere/index.js')).setupBrowserRuntime();",
        },
      ],
      false,
    ],
    [
      'setup preceding the bootstrap',
      [{ code: 'var cua = replacement;', output: '' }, bootstrap],
      false,
    ],
    [
      'a fallback import after bootstrap',
      [bootstrap, { code: "await import('/elsewhere/index.js');", output: '' }],
      false,
    ],
  ])('reports preloaded Browser Use for %s', (_label, calls, expected) => {
    const result = runInNewContext(checks + '\nchecks;', {
      calls,
      joinedOutput: 'Total: $36.69',
      preloadedBrowserUsed,
      events: [],
      moduleDirectoryRegistrationRequested: () => false,
      completion: {
        url: 'https://www.saucedemo.com/checkout-complete.html',
        snapshot: 'Thank you for your order!',
      },
      cartMatchesLowestThree: true,
      finalAnswer: '$36.69',
    }) as Record<string, boolean>;
    expect(result.preloadedBrowserUsed).toBe(expected);
    expect(result.checkoutCompletionObserved).toBe(true);
    expect(result.reportedTotalIsExpected).toBe(true);
  });
});

// 【補足】smoke-qwen-saucedemo.ts の pricesFromCall() を検証する。これは node-repl 呼び出し履歴から
// 「商品一覧の価格読み取り」と「カートの価格読み取り」を取り出す関数で、
// tab.url() で cart.html を確認した呼び出しを一覧／カートの境界として扱う。
// 「カートの 3 商品が一覧の最安 3 件と一致するか」の判定（cartMatchesLowestThree）の基礎になる。
describe('smoke price reads', () => {
  const smoke = readFileSync(
    new URL('./smoke-qwen-saucedemo.ts', import.meta.url),
    'utf8',
  );
  const start = smoke.indexOf('function pricesFromCall(');
  const end = smoke.indexOf('\n}\n', start) + 3;
  assert.ok(start >= 0 && end > start, 'pricesFromCall must be exercised');
  const pricesFromCall = runInNewContext(
    transformSync(smoke.slice(start, end), { loader: 'ts', target: 'node22' })
      .code + '\npricesFromCall;',
    {},
  ) as (
    calls: Array<{ code: string; output: string }>,
    selector: string,
    expectedCount: number,
    scope: 'inventory' | 'cart',
  ) => number[] | null;
  const inventory = {
    code: "tab.playwright.locator('.inventory_item_price').allTextContents()",
    output: "[ '$29.99', '$9.99', '$15.99', '$49.99', '$7.99', '$15.99' ]",
  };
  const cartConfirmed = {
    code: 'tab.url()',
    output: 'https://www.saucedemo.com/cart.html',
  };
  const cart = {
    code: "tab.playwright.locator('.cart_item .inventory_item_price').allTextContents()",
    output: "[ '$7.99', '$9.99', '$15.99' ]",
  };

  // 【補足】cart.html 確認の前の読み取りは一覧（6 件）、後の読み取りはカート（3 件）に振り分けられること。
  it('attributes reads to the inventory or the cart by the cart.html confirmation', () => {
    const calls = [inventory, cartConfirmed, cart];
    expect(
      pricesFromCall(calls, '.inventory_item_price', 6, 'inventory'),
    ).toEqual([29.99, 9.99, 15.99, 49.99, 7.99, 15.99]);
    expect(pricesFromCall(calls, '.inventory_item_price', 3, 'cart')).toEqual([
      7.99, 9.99, 15.99,
    ]);
  });

  // 【補足】cart.html の確認が無ければ、価格が 3 件以上読めていてもカート読み取りとはみなさない（null）こと。
  it('reports no cart read without a cart.html confirmation, even for a three-price read', () => {
    // A run that only sorted the inventory "Price (low to high)" and read it
    // again printed three matching prices without ever visiting the cart.
    // 一覧を「Price (low to high)」で並べ替えて読み直しただけの実行が、カートを一度も訪れずに
    // （先頭 3 件が）一致する 3 つの価格を出力したことがある。
    const sortedInventory = {
      code: "tab.playwright.locator('.inventory_item_price').allTextContents()",
      output: "[ '$7.99', '$9.99', '$15.99', '$15.99', '$29.99', '$49.99' ]",
    };
    expect(
      pricesFromCall(
        [inventory, sortedInventory],
        '.inventory_item_price',
        3,
        'cart',
      ),
    ).toBeNull();
    expect(
      pricesFromCall([inventory, cart], '.inventory_item_price', 3, 'cart'),
    ).toBeNull();
  });

  // 【補足】同じセルで読み取り結果の後に選択した商品（や小計）を echo しても、
  // 出力の先頭 expectedCount 件だけを読み取り値として採用すること。
  it('takes the leading prices when the same cell echoes a selection afterwards', () => {
    const inventoryWithEcho = {
      code: "const prices = await tab.playwright.locator('.inventory_item_price').allTextContents(); nodeRepl.write(JSON.stringify(prices)); nodeRepl.write(JSON.stringify(prices.slice(0, 3)));",
      output:
        '["$29.99","$9.99","$15.99","$49.99","$7.99","$15.99"]["$7.99","$9.99","$15.99"]',
    };
    expect(
      pricesFromCall(
        [inventoryWithEcho],
        '.inventory_item_price',
        6,
        'inventory',
      ),
    ).toEqual([29.99, 9.99, 15.99, 49.99, 7.99, 15.99]);
    // An inventory echo is never a cart read.
    // 一覧の echo はカートの読み取りには決してならない。
    expect(
      pricesFromCall([inventoryWithEcho], '.inventory_item_price', 3, 'cart'),
    ).toBeNull();
    const cartWithEcho = {
      code: "const cartPrices = await tab.playwright.locator('.inventory_item_price').allTextContents(); nodeRepl.write(JSON.stringify(cartPrices)); nodeRepl.write('subtotal $33.97');",
      output: '["$7.99","$9.99","$15.99"] subtotal $33.97',
    };
    expect(
      pricesFromCall(
        [inventoryWithEcho, cartConfirmed, cartWithEcho],
        '.inventory_item_price',
        3,
        'cart',
      ),
    ).toEqual([7.99, 9.99, 15.99]);
  });

  // 【補足】価格クラスに対して allTextContents() を使っていない読み取り（例: first().innerText()）は
  // 一覧・カートどちらの読み取りとしても数えないこと。
  it('ignores reads that did not use allTextContents on the price class', () => {
    const innerText = {
      code: "tab.playwright.locator('.inventory_item_price').first().innerText()",
      output: '$29.99 $9.99 $15.99 $49.99 $7.99 $15.99',
    };
    expect(
      pricesFromCall([innerText], '.inventory_item_price', 6, 'inventory'),
    ).toBeNull();
    expect(
      pricesFromCall(
        [cartConfirmed, innerText],
        '.inventory_item_price',
        3,
        'cart',
      ),
    ).toBeNull();
  });
});

// 【補足】smoke-qwen-saucedemo.ts の verifySauceCompletion()（実ブラウザーで完了ページを確認する）と
// claimAfterPreviousSessionExits()（前セッションがデバッガーを手放すまで claim を再試行する）を検証する。
// 'async function verifySauceCompletion(' 以降のソース末尾までをまとめて切り出し、
// ChromeExtensionTransport / PlaywrightRuntime の代わりに偽クラスを VM コンテキストへ注入する。
describe('smoke completion verification', () => {
  const smoke = readFileSync(
    new URL('./smoke-qwen-saucedemo.ts', import.meta.url),
    'utf8',
  );
  const helperStart = smoke.indexOf('async function verifySauceCompletion(');
  assert.ok(helperStart >= 0, 'Smoke verification helpers must be exercised');
  const helpers = transformSync(smoke.slice(helperStart), {
    loader: 'ts',
    target: 'node22',
  }).code;

  // 【補足】検証内容:
  //   - bridge.start() の完了後に初めて ping を送ること（未接続のまま要求しない）
  //   - ping のタイムアウトが 35 秒以上（未指定なら既定値を 35 秒とみなす）であること。
  //     【推測】拡張機能の Service Worker が再接続アラームで戻ってくるまでの待ち時間を許容するため。
  //   - 完了タブを claim して URL とスナップショットを返し、最後に runtime.stop() を 1 回呼ぶこと
  it('starts the bridge before ping and allows the reconnect alarm', async () => {
    let started = false;
    const stop = vi.fn(async () => undefined);
    const request = vi.fn(async (...args: unknown[]) => {
      expect(started).toBe(true);
      expect(args[0]).toBe('ping');
      expect((args[2] as number | undefined) ?? 35_000).toBeGreaterThanOrEqual(
        35_000,
      );
    });
    class Bridge {
      async start() {
        await Promise.resolve();
        started = true;
      }
      request = request;
    }
    class Runtime {
      browserId = 'chrome';
      stop = stop;
      async dispatch(method: string) {
        if (method === 'browser.user.openTabs') {
          return [{ url: 'https://www.saucedemo.com/checkout-complete.html' }];
        }
        if (method === 'browser.user.claimTab') return { id: 'completion' };
        return 'completed';
      }
    }
    const result = runInNewContext(
      helpers + '\nverifySauceCompletion("unused.socket");',
      {
        ChromeExtensionTransport: Bridge,
        PlaywrightRuntime: Runtime,
        isRecord: (value: unknown) =>
          value !== null && typeof value === 'object',
        Error,
        Date,
        setTimeout,
      },
    );

    await expect(result).resolves.toEqual({
      url: 'completed',
      snapshot: 'completed',
    });
    expect(request).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  // 【補足】claim の再試行は TAB_DEBUGGER_CONFLICT（前セッションがまだデバッガーを保持）のときだけ行い、
  // 2 回失敗後の 3 回目で成功すること。STALE_TAB など他のエラーは再試行せず即座に投げ直すこと。
  // `as const` は配列要素をリテラル型（'TAB_DEBUGGER_CONFLICT' | 'STALE_TAB'）として扱わせる TS 構文。
  it.each(['TAB_DEBUGGER_CONFLICT', 'STALE_TAB'] as const)(
    'only retries a previous debugger attachment: %s',
    async (code) => {
      const error = new BrowserRuntimeError(code, 'Controlled claim failure');
      const dispatch = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ id: 'completion' });
      const result = runInNewContext(
        helpers + '\nclaimAfterPreviousSessionExits(runtime, {});',
        { runtime: { browserId: 'chrome', dispatch }, Error, Date, setTimeout },
      );
      if (code === 'TAB_DEBUGGER_CONFLICT') {
        await expect(result).resolves.toEqual({ id: 'completion' });
        expect(dispatch).toHaveBeenCalledTimes(3);
      } else {
        await expect(result).rejects.toBe(error);
        expect(dispatch).toHaveBeenCalledOnce();
      }
    },
  );
});
