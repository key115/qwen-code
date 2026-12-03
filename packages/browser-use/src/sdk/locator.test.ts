/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import vm from 'node:vm';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { serializeJson } from '../core/serialize-json.js';
import type { BrowserSdkContext } from './context.js';
import { TabProxy } from './tab.js';
import type { BrowserTab, JsonSerializable } from './types.js';

// 【補足】このファイルの役割: SDK の evaluate 系 API（tab.playwright.evaluate /
// locator.evaluate / locator.evaluateAll。モデルがページ内で任意の JS を実行する入口）の単体テスト。
// TabProxy（sdk/tab.ts）に偽の BrowserSdkContext を渡し、送られてきたスクリプトを node:vm の
// 別コンテキスト（ページの代わり）で実際に実行して、引数の JSON 境界・完了値の扱い・
// 関数ソースの文字列化・型定義（expectTypeOf による型レベルテスト）を検証する。

// 【補足】テスト用の環境を作る。realm はページを模した VM コンテキストで、document / element /
// elements を持つ。context.call は本番と同じく「スクリプト実行 → 完了値を ?? null →
// serializeJson → JSON.parse」の流れを再現する。
function fixture() {
  const document = { title: 'Fixture', calls: 0 };
  const realm = vm.createContext({
    document,
    element: { tagName: 'BODY' },
    elements: [{ tagName: 'DIV' }, { tagName: 'DIV' }],
  });
  const context = {
    // Mirror the production pipeline: the completion value is ??-ed to null,
    // serialized in the page, and parsed back here.
    // 本番のパイプラインを再現する: 完了値は ?? で null に置き換えられ、ページ内でシリアライズされ、
    // ここで再びパースされる。
    call: vi.fn(async (_method: string, args: { script: string }) => {
      const value = await (vm.runInContext(
        `(async () => {\n${args.script}\n})()`,
        realm,
      ) as Promise<unknown>);
      return JSON.parse(serializeJson(value ?? null)) as unknown;
    }),
  } as unknown as BrowserSdkContext;
  const tab = new TabProxy(context, 'chrome', {
    id: 'tab-1',
    title: null,
    url: null,
  });
  return {
    document,
    page: tab.playwright,
    locator: tab.playwright.locator('div'),
  };
}

// 【補足】page.evaluate / locator.evaluate（1 要素）/ locator.evaluateAll（全要素）の 3 モードに
// 同じテスト群を適用する。describe.each はパラメータ化されたテストスイート。
describe.each(['page', 'one', 'all'] as const)(
  '%s evaluation scripts',
  (mode) => {
    const evaluate = (source: string, arg?: unknown) => {
      const f = fixture();
      return mode === 'page'
        ? f.page.evaluate(source, arg as never)
        : mode === 'one'
          ? f.locator.evaluate(source, arg as never)
          : f.locator.evaluateAll(source, arg as never);
    };

    // 【補足】NaN・Infinity・undefined・Date・RegExp・Map・関数など JSON で表せない引数は、
    // dispatch 前に拒否すること（暗黙の変換で値が変わるのを防ぐ）。
    it.each([
      NaN,
      Infinity,
      { value: -Infinity },
      { value: undefined },
      new Date(0),
      /pattern/,
      new Map(),
      [1, undefined],
      { value: () => 1 },
    ])('rejects non-JSON arguments before dispatch (%j)', (arg) => {
      expect(() => evaluate('arg', arg)).toThrow('must be JSON-serializable');
    });

    // 【補足】"__proto__" キーを含む JSON でもプロトタイプ汚染（prototype pollution）を起こさず、
    // 普通のキーとして保持すること。
    it('preserves JSON object keys without creating an argument prototype', async () => {
      const arg = JSON.parse('{"__proto__":{"polluted":true},"answer":42}');
      await expect(evaluate('Object.keys(arg).sort()', arg)).resolves.toEqual([
        '__proto__',
        'answer',
      ]);
      await expect(evaluate('arg.polluted === undefined', arg)).resolves.toBe(
        true,
      );
    });

    // 【補足】文字列ソースは式・文・末尾コメント・複数文・空白・Promise・オブジェクトリテラル・
    // 文字列リテラルのいずれでも、最後の文の「完了値」（eval と同様）を結果として返すこと。
    it.each<[string, unknown]>([
      ['document.title', 'Fixture'],
      ['document.title;', 'Fixture'],
      ['document.title // comment', 'Fixture'],
      ['var x = 1;\nx + 1;', 2],
      [' ', null],
      ['Promise.resolve(3);', 3],
      ['({ answer: 42 });', { answer: 42 }],
      [
        JSON.stringify('quoted "text"\nwith \\slashes'),
        'quoted "text"\nwith \\slashes',
      ],
    ])('returns the completion value of %s', async (source, expected) => {
      await expect(evaluate(source)).resolves.toEqual(expected);
    });

    // 【補足】文字列ソースの中から arg（引数）や element / elements（対象要素）を直接参照できること。
    it('preserves lexical argument and element access', async () => {
      const source =
        mode === 'page'
          ? 'arg.value;'
          : mode === 'one'
            ? 'element.tagName + arg.value;'
            : 'elements.length + arg.value;';
      await expect(evaluate(source, { value: 3 })).resolves.toBe(
        mode === 'page' ? 3 : mode === 'one' ? 'BODY3' : 5,
      );
    });

    it('accepts method shorthand, class method and async shorthand sources', async () => {
      const f = fixture();
      const run = (
        pageFunction: (...args: unknown[]) => number | Promise<number>,
      ) =>
        mode === 'page'
          ? f.page.evaluate(pageFunction, 'x')
          : mode === 'one'
            ? f.locator.evaluate(pageFunction, 'x')
            : f.locator.evaluateAll(pageFunction, 'x');
      // None of these stringify with a `function` keyword, so their source
      // is not an expression on its own.
      // これらはどれも `function` キーワード付きで文字列化されないため、そのソース単体では式にならない。
      // 【補足】`arity(...) {...}` のようなメソッド短縮記法を、SDK が正しく関数式に直して送れることを検証する。
      // bind() した関数は "[native code]" になりソースを取れないので、シリアライズ不可として拒否される。
      const helpers = {
        arity(...args: unknown[]) {
          return args.length;
        },
        async arityLater(...args: unknown[]) {
          return await Promise.resolve(args.length);
        },
      };
      class Reader {
        static arity(...args: unknown[]) {
          return args.length;
        }
      }
      const expected = mode === 'page' ? 1 : 2;

      await expect(run(helpers.arity)).resolves.toBe(expected);
      await expect(run(helpers.arityLater)).resolves.toBe(expected);
      await expect(run(Reader.arity)).resolves.toBe(expected);
      expect(() => run(helpers.arity.bind(helpers))).toThrow(
        'pageFunction is not serializable',
      );
    });

    // 【補足】文字列として渡された '() => {...}' はアロー関数の「値」として評価されるだけで呼び出されず、
    // 関数は JSON にできないので失敗すること（document.calls が増えないことで未実行を確認）。
    it('does not invoke a function-valued string', async () => {
      const f = fixture();
      const source = '() => { document.calls++; return 7; }';
      const result =
        mode === 'page'
          ? f.page.evaluate(source)
          : mode === 'one'
            ? f.locator.evaluate(source)
            : f.locator.evaluateAll(source);
      await expect(result).rejects.toThrow('Value must be JSON-serializable');
      expect(f.document.calls).toBe(0);
    });
  },
);

// 【補足】型レベルのテスト。下の ts-expect-error 指示コメントの行は「型エラーになるべき」ことを示し、エラーが出なければ
// 型チェック（tsc）が失敗する。Date の結果・引数が拒否されること、undefined を返す関数は
// Promise<null>、戻り値が void の関数は Promise<JsonSerializable>、それ以外は推論された型になることを検証する。
// check 関数は実行されず、型チェックのためだけに定義されている。
it('publishes JSON types and distinguishes undefined from void results', () => {
  const check = (tab: BrowserTab) => {
    const locator = tab.playwright.locator('button');
    // @ts-expect-error Date is not a JSON result.
    void tab.playwright.evaluate<Date>(() => new Date());
    // @ts-expect-error Inferred Date results must also be rejected.
    void locator.evaluate(() => new Date());
    // @ts-expect-error Nested Date results are not JSON data.
    void locator.evaluateAll(() => ({ date: new Date() }));
    // @ts-expect-error Date arguments must be rejected.
    void tab.playwright.evaluate(() => 1, new Date());
    expectTypeOf(tab.playwright.evaluate(() => undefined)).toEqualTypeOf<
      Promise<null>
    >();
    const discarded: () => void = () => 42;
    expectTypeOf(tab.playwright.evaluate(discarded)).toEqualTypeOf<
      Promise<JsonSerializable>
    >();
    expectTypeOf(locator.evaluate(async () => ({ value: 1 }))).toEqualTypeOf<
      Promise<{ value: number }>
    >();
    expectTypeOf(locator.evaluateAll(() => [1, 'two'] as const)).toEqualTypeOf<
      Promise<readonly [1, 'two']>
    >();
  };
  expectTypeOf(check).toBeFunction();
});

// 【補足】関数ソースで渡した場合も、同期・非同期の両方で引数と要素が正しく渡ること。
it('preserves synchronous and asynchronous function arguments', async () => {
  const f = fixture();
  await expect(
    f.page.evaluate((arg) => arg.value + 1, { value: 2 }),
  ).resolves.toBe(3);
  await expect(
    f.locator.evaluate((element, arg) => element.tagName + arg, 3),
  ).resolves.toBe('BODY3');
  await expect(
    f.locator.evaluateAll(
      async (elements, arg) => elements.length + (await Promise.resolve(arg)),
      3,
    ),
  ).resolves.toBe(5);
});
