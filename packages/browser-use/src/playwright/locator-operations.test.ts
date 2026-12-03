/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: locator-operations.ts の executeLocatorOperation（locator.* 系
// コマンドの実行。playwright-runtime.ts のディスパッチから呼ばれる）の単体テスト。
// 本物のブラウザは使わず、Playwright の Locator / Page を必要なメソッドだけ持つ偽オブジェクトで
// 置き換え、次を検証する。
// - locator.type / fill: 入力が効いたかの検査（INPUT_BLOCKED）と JSHandle の後始末、入力長に応じた期限
// - locator.press: キーコード失敗時のキー解放
// - 読み取り系の既定タイムアウトとドキュメント（モデル向け説明文）の一致
// - buildLocator: ロケーター手順（LocatorStep[]）→ Playwright のメソッド呼び出し列への変換
// - count / allTextContents / evaluate / evaluateAll の締め切り処理
// - downloadMedia: ページ内で実行されるダウンロード処理（URL 選択・fetch・<a download> クリック）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHROME_DOCUMENTATION } from '../core/chrome-runtime-documentation.js';
import type { LocatorStep } from '../core/primitives.js';
import { executeLocatorOperation } from './locator-operations.js';
import type { TabState } from './runtime-state.js';

// 【補足】ページ内コールバック（evaluate に渡す関数）は本来ブラウザで実行されるが、ここでは
// Node 上で直接呼び出す。そのため instanceof HTMLInputElement などの判定が動くよう、
// DOM クラスの代わりとなる最小限のクラスを用意する。matches は ':focus-within' 判定の代役。
class ElementFixture {
  isConnected = true;
  isContentEditable = false;
  textContent = '';
  matches = vi.fn(() => true);
}
class InputFixture extends ElementFixture {
  value = '';
}

// 【補足】vi.stubGlobal でグローバルの HTMLElement などを上記の偽クラスに差し替え、
// afterEach の unstubAllGlobals で元に戻す（Node には DOM クラスが存在しないため）。
beforeEach(() => {
  vi.stubGlobal('HTMLElement', ElementFixture);
  vi.stubGlobal('HTMLInputElement', InputFixture);
  vi.stubGlobal('HTMLTextAreaElement', class extends ElementFixture {});
  vi.stubGlobal('HTMLSelectElement', class extends ElementFixture {});
});
afterEach(() => vi.unstubAllGlobals());

// 【補足】locator.type / locator.fill 用のフィクスチャ。
// - locator.evaluateHandle: typeIntoLocator が作る「値が変わっていないか」判定関数をその場で生成し、
//   handle.evaluate がその判定関数を実行するように差し替える（ページ側の JSHandle の模倣）
// - replace(): 同じロケーターが指す要素を別の要素に入れ替える（再描画で要素が作り直された状況）
// - dispatchEvent は常に失敗させ、余計な第 2 の操作が走らないことの検出に使う
// - type() / fill(): executeLocatorOperation を対応するコマンド名で呼ぶ近道
function fixture(initial = new InputFixture() as ElementFixture) {
  let target = initial;
  const handle = {
    evaluate: vi.fn(async (read: (check: () => boolean) => boolean) =>
      read(() => false),
    ),
    dispose: vi.fn(async () => undefined),
  };
  const locator = {
    evaluate: vi.fn(async (read: (element: ElementFixture) => unknown) =>
      read(target),
    ),
    evaluateHandle: vi.fn(
      async (capture: (element: ElementFixture) => () => boolean) => {
        const check = capture(target);
        handle.evaluate.mockImplementation(async (read) => read(check));
        return handle;
      },
    ),
    pressSequentially: vi.fn(
      async (_value: string, _options?: { timeout: number }) => undefined,
    ),
    fill: vi.fn(async () => undefined),
    dispatchEvent: vi.fn(async () => {
      throw new Error('Target was removed');
    }),
  };
  const tab = { page: { locator: () => locator } } as unknown as TabState;
  const args = {
    steps: [{ kind: 'locator', selector: '#target' }],
    value: 'a',
    timeoutMs: 100,
  };
  return {
    initial,
    handle,
    locator,
    tab,
    replace(next: ElementFixture) {
      target = next;
    },
    type(value = 'a') {
      return executeLocatorOperation('locator.type', { ...args, value }, tab);
    },
    fill() {
      return executeLocatorOperation('locator.fill', args, tab);
    },
  };
}

// 【補足】入力系コマンドの「入力が実際に反映されたか」の判定と後始末を検証する。
// type は入力前の値を記録し、入力後も要素が接続・フォーカス中なのに値が変わらなければ
// INPUT_BLOCKED（ページのスクリプトが入力を握りつぶした等）を返す。
describe('locator input completion', () => {
  // 【補足】fill は Playwright の fill に 1 回だけ委ね、追加の操作（dispatchEvent など）をしないことを確認する。
  it('does not run a second action after Playwright fills the target', async () => {
    const f = fixture();
    await expect(f.fill()).resolves.toBeNull();
    expect(f.locator.fill).toHaveBeenCalledExactlyOnceWith('a', {
      timeout: 100,
    });
    expect(f.locator.dispatchEvent).not.toHaveBeenCalled();
  });

  // 【補足】pressSequentially 後も値が '' のまま、要素は接続・フォーカス中 → INPUT_BLOCKED。
  // エラー時でも判定用ハンドルが 1 回 dispose されることを確認する。
  it('reports blocked input on the original focused editable target', async () => {
    const f = fixture();
    await expect(f.type()).rejects.toMatchObject({ code: 'INPUT_BLOCKED' });
    expect(f.handle.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】入力で値が 'a' に変わった場合は成功し、ハンドルを解放することを確認する。
  it('accepts changed input and releases the browser handle', async () => {
    const input = new InputFixture();
    const f = fixture(input);
    f.locator.pressSequentially.mockImplementation(async () => {
      input.value = 'a';
    });
    await expect(f.type()).resolves.toBeNull();
    expect(f.handle.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】入力中に元の要素が DOM から外れ（isConnected = false）、同じセレクターの新要素に
  // 置き換わった場合、新要素と比較せず（判定は入力前に捕捉した元要素に対して行う）成功扱いにする。
  it('does not compare against a replacement element with the same locator', async () => {
    const f = fixture();
    f.locator.pressSequentially.mockImplementation(async () => {
      f.initial.isConnected = false;
      f.replace(new InputFixture());
    });
    await expect(f.type()).resolves.toBeNull();
    expect(f.handle.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】value も contentEditable も持たない要素（キーボード操作で動くウィジェット）は
  // 値の変化を比較できないので、INPUT_BLOCKED にせず成功とすることを確認する。
  it('allows keyboard widgets without editable values', async () => {
    const f = fixture(new ElementFixture());
    await expect(f.type()).resolves.toBeNull();
    expect(f.locator.pressSequentially).toHaveBeenCalledExactlyOnceWith('a', {
      timeout: 100,
    });
  });

  // 【補足】入力によってフォーカスが他へ移った（matches(':focus-within') が false）場合は、
  // 入力が別の要素へ渡った可能性があるため INPUT_BLOCKED にしない。
  it('does not report blocked input after focus moves away', async () => {
    const f = fixture();
    f.locator.pressSequentially.mockImplementation(async () => {
      f.initial.matches.mockReturnValue(false);
    });
    await expect(f.type()).resolves.toBeNull();
  });

  // 【補足】入力でページ遷移が起き、判定用の実行コンテキストが破棄されても（evaluate が reject）、
  // 入力自体は成功として扱うことを確認する。
  it('preserves input success when navigation destroys the probe context', async () => {
    const f = fixture();
    f.locator.pressSequentially.mockImplementation(async () => {
      f.handle.evaluate.mockRejectedValue(
        new Error('Execution context was destroyed'),
      );
    });
    await expect(f.type()).resolves.toBeNull();
    expect(f.handle.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】入力自体が失敗した場合は判定を行わず、dispose の失敗に上書きされずに元のエラーが伝わる。
  it('preserves the input error even when handle cleanup fails', async () => {
    const f = fixture();
    const failure = new Error('Input failed');
    f.locator.pressSequentially.mockRejectedValue(failure);
    f.handle.dispose.mockRejectedValue(new Error('Context closed'));
    await expect(f.type()).rejects.toBe(failure);
    expect(f.handle.evaluate).not.toHaveBeenCalled();
    expect(f.handle.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】空文字の入力では変化を期待できないので、判定用ハンドルを作らないことを確認する。
  it('does not create a probe for empty input', async () => {
    const f = fixture();
    await expect(f.type('')).resolves.toBeNull();
    expect(f.locator.evaluateHandle).not.toHaveBeenCalled();
  });

  // 【補足】timeoutMs 未指定時の入力期限は「1 文字あたり 2ms（TYPE_CHAR_BUDGET_MS）」で伸び、
  // 既定の 5 秒より長くなれば伸ばす（10,000 文字 → 20 秒）。上限は 120 秒（60,000 文字でも 120 秒）。
  // timeoutMs を明示した場合はその値（500ms）がそのまま使われる。
  it('grows the typing deadline with the input length unless one is given', async () => {
    const input = new InputFixture();
    const f = fixture(input);
    f.locator.pressSequentially.mockImplementation(async (value: string) => {
      input.value = value;
    });
    const steps = [{ kind: 'locator', selector: '#target' }] as const;
    await executeLocatorOperation(
      'locator.type',
      { steps, value: 'a'.repeat(10_000) },
      f.tab,
    );
    expect(f.locator.pressSequentially).toHaveBeenCalledWith(
      'a'.repeat(10_000),
      { timeout: 20_000 },
    );
    await executeLocatorOperation(
      'locator.type',
      { steps, value: 'a'.repeat(60_000) },
      f.tab,
    );
    expect(f.locator.pressSequentially).toHaveBeenLastCalledWith(
      'a'.repeat(60_000),
      { timeout: 120_000 },
    );
    await executeLocatorOperation(
      'locator.type',
      { steps, value: 'a'.repeat(10_000), timeoutMs: 500 },
      f.tab,
    );
    expect(f.locator.pressSequentially).toHaveBeenLastCalledWith(
      'a'.repeat(10_000),
      { timeout: 500 },
    );
  });
});

// 【補足】locator.press がキーコードの失敗時に、Playwright が押したままにしたキーを解放することを検証する。
describe('locator.press', () => {
  // 【補足】locator.press と page.keyboard.up だけを持つ偽オブジェクトを作る。
  function pressFixture() {
    const keyboard = { up: vi.fn(async () => undefined) };
    const locator = { press: vi.fn(async () => undefined) };
    const tab = {
      page: { locator: () => locator, keyboard },
    } as unknown as TabState;
    const args = {
      steps: [{ kind: 'locator', selector: '#target' }],
      value: 'Control+Esc',
    };
    return { keyboard, locator, tab, args };
  }

  // 【補足】"Control+Esc" の Esc が不明なキーとして拒否されたら、Esc → Control の逆順で離す。
  it('releases every held token when a later chord token is rejected', async () => {
    const f = pressFixture();
    f.locator.press.mockRejectedValue(new Error('Unknown key: "Esc"'));
    await expect(
      executeLocatorOperation('locator.press', f.args, f.tab),
    ).rejects.toThrow('Unknown key');
    expect(f.keyboard.up).toHaveBeenCalledTimes(2);
    expect(f.keyboard.up.mock.calls).toEqual([['Esc'], ['Control']]);
  });

  // 【補足】"Control+++Bogus" は単純に '+' で分割すると空要素ができるが、Playwright の規則では
  // Control, +, Bogus の 3 キーになる。その 3 つを逆順に解放することを確認する。
  // press のオプション（既定 5 秒、noWaitAfter: true）も合わせて検証している。
  it('releases the tokens Playwright derives, not a naive split of the chord', async () => {
    const f = pressFixture();
    f.args.value = 'Control+++Bogus';
    f.locator.press.mockRejectedValue(new Error('Unknown key: "Bogus"'));
    await expect(
      executeLocatorOperation('locator.press', f.args, f.tab),
    ).rejects.toThrow('Unknown key');
    expect(f.locator.press).toHaveBeenCalledExactlyOnceWith('Control+++Bogus', {
      timeout: 5_000,
      noWaitAfter: true,
    });
    expect(f.keyboard.up.mock.calls).toEqual([['Bogus'], ['+'], ['Control']]);
  });

  // 【補足】成功時は追加の keyup を呼ばないことを確認する。
  it('leaves the keyboard alone when the press succeeds', async () => {
    const f = pressFixture();
    await expect(
      executeLocatorOperation('locator.press', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.locator.press).toHaveBeenCalledExactlyOnceWith('Control+Esc', {
      timeout: 5_000,
      noWaitAfter: true,
    });
    expect(f.keyboard.up).not.toHaveBeenCalled();
  });
});

// 【補足】読み取り系コマンドで timeoutMs 未指定時に、既定値 1 秒（DEFAULT_READ_TIMEOUT_MS）が
// 使われ、その値がモデル向けドキュメント DEFAULT_CHROME_DOCUMENTATION の記載と一致することを検証する。
describe('locator read defaults', () => {
  // The model learns the read default from the documentation string, so the
  // runtime constant and the documented figure must move together.
  // 日本語
  // モデルは読み取りの既定値をドキュメント文字列から学ぶので、ランタイムの定数と
  // ドキュメントに記載された数値は必ず一緒に変更しなければならない。
  const READ_TIMEOUT_MS = 1_000;

  it('waits the documented default when a read passes no timeoutMs', async () => {
    const locator = {
      innerText: vi.fn(async (_options: { timeout: number }) => 'text'),
      textContent: vi.fn(async (_options: { timeout: number }) => 'text'),
      getAttribute: vi.fn(
        async (_name: string, _options: { timeout: number }) => 'value',
      ),
      isEnabled: vi.fn(async (_options: { timeout: number }) => true),
    };
    const tab = { page: { locator: () => locator } } as unknown as TabState;
    const steps = [{ kind: 'locator', selector: '#row' }];

    await expect(
      executeLocatorOperation('locator.innerText', { steps }, tab),
    ).resolves.toBe('text');
    await expect(
      executeLocatorOperation('locator.textContent', { steps }, tab),
    ).resolves.toBe('text');
    await expect(
      executeLocatorOperation(
        'locator.getAttribute',
        { steps, name: 'href' },
        tab,
      ),
    ).resolves.toBe('value');
    await expect(
      executeLocatorOperation('locator.isEnabled', { steps }, tab),
    ).resolves.toBe(true);

    expect(locator.innerText).toHaveBeenCalledExactlyOnceWith({
      timeout: READ_TIMEOUT_MS,
    });
    expect(locator.textContent).toHaveBeenCalledExactlyOnceWith({
      timeout: READ_TIMEOUT_MS,
    });
    expect(locator.getAttribute).toHaveBeenCalledExactlyOnceWith('href', {
      timeout: READ_TIMEOUT_MS,
    });
    expect(locator.isEnabled).toHaveBeenCalledExactlyOnceWith({
      timeout: READ_TIMEOUT_MS,
    });
    expect(DEFAULT_CHROME_DOCUMENTATION).toContain(
      `Reads default to a ${READ_TIMEOUT_MS / 1_000}s timeout`,
    );
  });
});

// 【補足】ロケーター手順（LocatorStep の配列）から Playwright のメソッド呼び出しが正しい順序・引数で
// 組み立てられるかを、呼び出しを記録する偽オブジェクト（recorder）で検証する。
// buildLocator は非公開関数なので、locator.count コマンド経由で間接的に呼び出している。
describe('buildLocator', () => {
  // 【補足】Call は名前付きタプル型（[呼び出し元のパス, メソッド名, 引数]）。
  // PATH は Symbol をキーにして、偽オブジェクトに「どの呼び出し連鎖で作られたか」を持たせる。
  type Call = [scope: string, method: string, args: unknown[]];
  const PATH = Symbol('path');
  const chainMethods = [
    'locator',
    'getByRole',
    'getByText',
    'getByLabel',
    'getByPlaceholder',
    'getByTestId',
    'contentFrame',
    'filter',
    'first',
    'last',
    'nth',
    'and',
    'or',
  ] as const;

  // Every chain method records its receiver's path and returns a child, so
  // a dispatched plan yields the exact Playwright call sequence it produces.
  // 日本語
  // 各チェーンメソッドは呼び出し元（レシーバー）のパスを記録して子ノードを返すので、
  // 手順を実行すると、それが生み出す Playwright の呼び出し列がそのまま得られる。
  // 【補足】describeArg は引数中の偽オブジェクトをパス文字列に置き換え、比較しやすくする
  // （例: and の引数は 'page.getByText' という文字列になる）。
  function recorder() {
    const calls: Call[] = [];
    const describeArg = (value: unknown): unknown => {
      if (
        value === null ||
        typeof value !== 'object' ||
        value instanceof RegExp
      )
        return value;
      if (PATH in value) return value[PATH];
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, describeArg(item)]),
      );
    };
    const node = (path: string): Record<string | symbol, unknown> => {
      const self: Record<string | symbol, unknown> = {
        [PATH]: path,
        count: vi.fn(async () => 0),
      };
      for (const method of chainMethods) {
        self[method] = (...args: unknown[]) => {
          calls.push([path, method, args.map(describeArg)]);
          return node(`${path}.${method}`);
        };
      }
      return self;
    };
    return { calls, tab: { page: node('page') } as unknown as TabState };
  }

  // 【補足】代表的な手順の組み合わせごとに期待する呼び出し列を表にしたテーブル駆動テスト。
  // - frame: page.locator(セレクター).contentFrame() で iframe 内へスコープを移す
  // - and / or: オペランド側の手順は page を起点に組み立てて、直前の Locator に渡す
  // - filter: hasText の { regex, flags } は RegExp に戻され、has は入れ子の Locator になる
  // - nth / last などの位置指定は、直前の Locator に対して適用される
  it.each<[string, LocatorStep[], Call[]]>([
    [
      'frame scoping',
      [
        { kind: 'frame', selector: 'iframe#pay' },
        { kind: 'getByRole', role: 'button', name: 'Pay' },
      ],
      [
        ['page', 'locator', ['iframe#pay']],
        ['page.locator', 'contentFrame', []],
        ['page.locator.contentFrame', 'getByRole', ['button', { name: 'Pay' }]],
      ],
    ],
    [
      'an and operand',
      [
        { kind: 'locator', selector: 'button' },
        { kind: 'and', steps: [{ kind: 'getByText', text: 'Submit' }] },
      ],
      [
        ['page', 'locator', ['button']],
        ['page', 'getByText', ['Submit', {}]],
        ['page.locator', 'and', ['page.getByText']],
      ],
    ],
    [
      'an or operand',
      [
        { kind: 'locator', selector: 'button' },
        { kind: 'or', steps: [{ kind: 'getByText', text: 'Submit' }] },
      ],
      [
        ['page', 'locator', ['button']],
        ['page', 'getByText', ['Submit', {}]],
        ['page.locator', 'or', ['page.getByText']],
      ],
    ],
    [
      'a filter with text and a nested has operand',
      [
        { kind: 'getByTestId', testId: 'row' },
        {
          kind: 'filter',
          hasText: { regex: '^a', flags: 'i' },
          has: [
            { kind: 'getByRole', role: 'cell', name: 'Total', exact: true },
          ],
          visible: true,
        },
      ],
      [
        ['page', 'getByTestId', ['row']],
        ['page', 'getByRole', ['cell', { name: 'Total', exact: true }]],
        [
          'page.getByTestId',
          'filter',
          [{ hasText: /^a/i, has: 'page.getByRole', visible: true }],
        ],
      ],
    ],
    [
      'positional steps',
      [
        { kind: 'getByLabel', text: 'Name', exact: true },
        { kind: 'nth', index: -1 },
        { kind: 'getByPlaceholder', text: 'Search' },
        { kind: 'last' },
      ],
      [
        ['page', 'getByLabel', ['Name', { exact: true }]],
        ['page.getByLabel', 'nth', [-1]],
        ['page.getByLabel.nth', 'getByPlaceholder', ['Search', {}]],
        ['page.getByLabel.nth.getByPlaceholder', 'last', []],
      ],
    ],
  ])(
    'reconstructs %s in Playwright call order',
    async (_name, steps, expected) => {
      const f = recorder();
      await expect(
        executeLocatorOperation('locator.count', { steps }, f.tab),
      ).resolves.toBe(0);
      expect(f.calls).toEqual(expected);
    },
  );

  // 【補足】frame で終わる手順は要素を指していないため INVALID_LOCATOR になることを確認する。
  it('rejects a plan that ends inside a frame without an element selector', async () => {
    const f = recorder();
    await expect(
      executeLocatorOperation(
        'locator.count',
        { steps: [{ kind: 'frame', selector: 'iframe' }] },
        f.tab,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
  });
});

// 【補足】ページが応答しなくなった（count が決着しない）場合でも、呼び出し側の timeoutMs で
// OPERATION_TIMEOUT として打ち切られることを検証する（withTimeout による上限）。
describe('locator.count', () => {
  it('bounds the read by the caller deadline when the page stops answering', async () => {
    const locator = { count: vi.fn(() => new Promise<number>(() => {})) };
    const tab = { page: { locator: () => locator } } as unknown as TabState;
    await expect(
      executeLocatorOperation(
        'locator.count',
        { steps: [{ kind: 'locator', selector: '.row' }], timeoutMs: 50 },
        tab,
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });
});

// 【補足】allTextContents は Playwright 側で待機しないため、先に first().waitFor({ state: 'attached' })
// で最初の要素の出現を待ってから読む。その待機・読み取りの期限の扱いを検証する。
describe('locator.allTextContents', () => {
  function textsFixture() {
    const handle = { waitFor: vi.fn(async () => undefined) };
    const locator = {
      first: vi.fn(() => handle),
      allTextContents: vi.fn(async () => ['a']),
    };
    const tab = { page: { locator: () => locator } } as unknown as TabState;
    const args = {
      steps: [{ kind: 'locator', selector: '.row' }],
      timeoutMs: 50,
    };
    return { handle, locator, tab, args };
  }

  // 【補足】待機が呼び出し側の予算（50ms）と state: 'attached' で行われることを確認する。
  it('waits for the first match within the caller budget before reading', async () => {
    const f = textsFixture();
    await expect(
      executeLocatorOperation('locator.allTextContents', f.args, f.tab),
    ).resolves.toEqual(['a']);
    expect(f.handle.waitFor).toHaveBeenCalledExactlyOnceWith({
      state: 'attached',
      timeout: 50,
    });
  });

  // 【補足】期限内に要素が現れなくても（TimeoutError）エラーにせず、空配列で返すことを確認する。
  it('resolves an empty read when nothing attaches in time', async () => {
    const f = textsFixture();
    const timeout = new Error('Timeout 50ms exceeded');
    timeout.name = 'TimeoutError';
    f.handle.waitFor.mockRejectedValue(timeout);
    f.locator.allTextContents.mockResolvedValue([]);
    await expect(
      executeLocatorOperation('locator.allTextContents', f.args, f.tab),
    ).resolves.toEqual([]);
  });

  // 【補足】タイムアウト以外の待機失敗（タブのクラッシュ等）は握りつぶさずに伝えることを確認する。
  it('propagates a wait failure that is not a timeout', async () => {
    const f = textsFixture();
    f.handle.waitFor.mockRejectedValue(new Error('Target crashed'));
    await expect(
      executeLocatorOperation('locator.allTextContents', f.args, f.tab),
    ).rejects.toThrow('Target crashed');
  });

  // 【補足】読み取り自体が決着しない場合も OPERATION_TIMEOUT で打ち切られることを確認する。
  it('bounds the read by the caller deadline when the page stops answering', async () => {
    const f = textsFixture();
    f.locator.allTextContents.mockReturnValue(new Promise<string[]>(() => {}));
    await expect(
      executeLocatorOperation('locator.allTextContents', f.args, f.tab),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  // 【補足】待機が予算（30ms）をすべて使い切った場合、読み取りを始めずに [] を返すことを確認する
  // （待機と読み取りで別々に予算を使うと、合計時間が約束の 2 倍になり得るため）。
  it('resolves [] without reading once the attach wait consumes the budget', async () => {
    const f = textsFixture();
    f.handle.waitFor.mockImplementation(
      () =>
        new Promise<undefined>((_resolve, reject) =>
          setTimeout(() => {
            const timeout = new Error('Timeout 30ms exceeded');
            timeout.name = 'TimeoutError';
            reject(timeout);
          }, 30),
        ),
    );
    f.locator.allTextContents.mockImplementation(
      () =>
        new Promise<string[]>((resolve) =>
          setTimeout(() => resolve(['late']), 5),
        ),
    );
    await expect(
      executeLocatorOperation(
        'locator.allTextContents',
        { ...f.args, timeoutMs: 30 },
        f.tab,
      ),
    ).resolves.toEqual([]);
    expect(f.locator.allTextContents).not.toHaveBeenCalled();
  });
});

// 【補足】ページ内で実行されるコールバックを Node 上でそのまま実行し、ユーザースクリプトから
// 自由変数 element / elements が参照できることを検証する。
describe('locator.evaluate bindings', () => {
  // The SDK emits scripts that read the free variables `element` and
  // `elements`; the runtime binds them when it compiles the script inside
  // the page. Run the real page-side callbacks here so a renamed binding on
  // either side surfaces as the ReferenceError it would be in production.
  // 日本語
  // SDK が生成するスクリプトは自由変数 `element` と `elements` を参照する。ランタイムはページ内で
  // スクリプトをコンパイルする際にそれらを束縛する。ここでは実際のページ側コールバックを実行し、
  // どちらか一方で束縛名が変更された場合に、本番と同じ ReferenceError として表面化させる。
  it('binds element and elements for the page-side script', async () => {
    const evaluate = vi.fn(
      async (
        run: (element: unknown, source: string) => Promise<string>,
        source: string,
      ) => run({ tagName: 'BODY' }, source),
    );
    const evaluateAll = vi.fn(
      async (
        run: (elements: unknown[], source: string) => Promise<string>,
        source: string,
      ) => run([{}, {}], source),
    );
    const handle = { waitFor: vi.fn(async () => undefined) };
    const locator = { first: vi.fn(() => handle), evaluate, evaluateAll };
    const tab = { page: { locator: () => locator } } as unknown as TabState;
    const steps = [{ kind: 'locator', selector: 'body' }];
    await expect(
      executeLocatorOperation(
        'locator.evaluate',
        { steps, script: 'return element.tagName;', timeoutMs: 50 },
        tab,
      ),
    ).resolves.toBe('BODY');
    await expect(
      executeLocatorOperation(
        'locator.evaluateAll',
        { steps, script: 'return elements.length;', timeoutMs: 50 },
        tab,
      ),
    ).resolves.toBe(2);
  });
});

// 【補足】evaluateAll の待機と締め切りの扱いを検証する（allTextContents と同じ方針）。
// フィクスチャの evaluateAll は JSON 文字列を返し、ランタイム側で JSON.parse される。
describe('locator.evaluateAll', () => {
  function evaluateAllFixture() {
    const handle = { waitFor: vi.fn(async () => undefined) };
    const locator = {
      first: vi.fn(() => handle),
      evaluateAll: vi.fn(async () => '["a"]'),
    };
    const tab = { page: { locator: () => locator } } as unknown as TabState;
    const args = {
      steps: [{ kind: 'locator', selector: '.row' }],
      script: 'return elements.length;',
      timeoutMs: 50,
    };
    return { handle, locator, tab, args };
  }

  // 【補足】評価前に最初の一致要素のアタッチを予算内で待つことを確認する。
  it('waits for the first match within the caller budget before evaluating', async () => {
    const f = evaluateAllFixture();
    await expect(
      executeLocatorOperation('locator.evaluateAll', f.args, f.tab),
    ).resolves.toEqual(['a']);
    expect(f.handle.waitFor).toHaveBeenCalledExactlyOnceWith({
      state: 'attached',
      timeout: 50,
    });
  });

  // 【補足】期限内に要素が現れなければ評価せず [] を返すことを確認する。
  it('resolves an empty evaluation when nothing attaches in time', async () => {
    const f = evaluateAllFixture();
    const timeout = new Error('Timeout 50ms exceeded');
    timeout.name = 'TimeoutError';
    f.handle.waitFor.mockRejectedValue(timeout);
    f.locator.evaluateAll.mockResolvedValue('[]');
    await expect(
      executeLocatorOperation('locator.evaluateAll', f.args, f.tab),
    ).resolves.toEqual([]);
  });

  // 【補足】偽タイマーで、待機が 50ms の予算を使い切った後は評価を呼ばずに [] で終わることを確認する。
  // try/finally で必ず本物のタイマーへ戻す。
  it('shares one deadline between the attach wait and the evaluation', async () => {
    const f = evaluateAllFixture();
    vi.useFakeTimers();
    try {
      // The wait consumes the whole caller budget; the read never settles.
      // The single documented deadline must settle the call as [] instead
      // of opening a second full window for the read.
      // 日本語
      // 待機が呼び出し側の予算をすべて使い切り、読み取りは決して決着しない。
      // 文書化された単一の締め切りでこの呼び出しを [] として決着させるべきであり、
      // 読み取りのためにもう一度まるごと別の時間枠を開いてはならない。
      f.handle.waitFor.mockImplementation(
        () =>
          new Promise<undefined>((_resolve, reject) =>
            setTimeout(() => {
              const timeout = new Error('Timeout 50ms exceeded');
              timeout.name = 'TimeoutError';
              reject(timeout);
            }, 50),
          ),
      );
      f.locator.evaluateAll.mockReturnValue(new Promise<string>(() => {}));
      const result = executeLocatorOperation(
        'locator.evaluateAll',
        f.args,
        f.tab,
      );
      await vi.advanceTimersByTimeAsync(50);
      await expect(result).resolves.toEqual([]);
      expect(f.locator.evaluateAll).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】タイムアウト以外の待機失敗はそのまま伝えることを確認する。
  it('propagates a wait failure that is not a timeout', async () => {
    const f = evaluateAllFixture();
    f.handle.waitFor.mockRejectedValue(new Error('Target crashed'));
    await expect(
      executeLocatorOperation('locator.evaluateAll', f.args, f.tab),
    ).rejects.toThrow('Target crashed');
  });
});

// 【補足】locator.downloadMedia のページ内処理（locator.evaluate に渡すコールバック）を Node 上で実行し、
// どの URL を選んで fetch し、どんなファイル名でダウンロードさせるかを検証する。
// 優先順位: (1) ロケーターが指すアンカー自身の href（HTML ページが返れば不採用）
// → (2) 候補要素の currentSrc → (3) src / srcset → (4) 子孫や祖先の href。
describe('locator.downloadMedia', () => {
  // 【補足】ダウンロード処理用のフィクスチャ。media は element.closest() が返す要素（祖先/自身の候補）。
  // - fetch / document / setTimeout を vi.stubGlobal で差し替える（setTimeout は revokeObjectURL 用の
  //   遅延処理を実行させないため）
  // - anchor は document.createElement('a') が返す一時的な <a>。href/download/click を後で検証する
  // - locator.evaluate は渡されたコールバックを、偽の element と締め切り時刻で直接呼び出す
  function downloadFixture(media: Record<string, unknown>) {
    const anchor = {
      href: '',
      download: '',
      rel: '',
      style: {} as Record<string, string>,
      click: vi.fn(),
      remove: vi.fn(),
    };
    const fetchMock = vi.fn(
      async (
        _url: string,
      ): Promise<{
        ok: boolean;
        status?: number;
        headers: Headers;
        blob: () => Promise<Blob>;
      }> => ({
        ok: true,
        headers: new Headers({ 'content-type': 'application/octet-stream' }),
        blob: async () => new Blob(['bytes']),
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', {
      createElement: () => anchor,
      body: { append: vi.fn() },
      baseURI: 'https://site.example/',
    });
    vi.stubGlobal(
      'setTimeout',
      vi.fn(() => 0),
    );
    const element = {
      scrollIntoView: vi.fn(),
      closest: vi.fn((): unknown => media),
      querySelectorAll: vi.fn((_selector: string): unknown[] => []),
    };
    const locator = {
      evaluate: vi.fn(
        async (
          read: (element: unknown, deadline: number) => unknown,
          deadline?: number,
        ) => read(element, deadline ?? Date.now() + 100),
      ),
    };
    const tab = { page: { locator: () => locator } } as unknown as TabState;
    const args = {
      steps: [{ kind: 'locator', selector: 'img' }],
      timeoutMs: 100,
    };
    return { anchor, element, fetchMock, locator, tab, args };
  }

  // 【補足】クロスオリジンの URL を直接 <a> でクリックすると（download 属性が無視され）タブが遷移して
  // しまうため、fetch した Blob の blob: URL をダウンロードさせることを確認する。
  // fetch には中断用の AbortSignal が渡され、ファイル名は URL パスの末尾（video.mp4）になる。
  it('downloads a fetched object URL so a cross-origin URL cannot navigate the tab', async () => {
    const f = downloadFixture({
      currentSrc: 'https://cdn.example.com/media/video.mp4',
    });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/media/video.mp4',
      { signal: expect.any(AbortSignal) },
    );
    expect(f.anchor.href.startsWith('blob:')).toBe(true);
    expect(f.anchor.download).toBe('video.mp4');
    expect(f.anchor.click).toHaveBeenCalledOnce();
  });

  // 【補足】blob: / data: URL からは意味のあるファイル名が取れないため、download 属性を空にして
  // ブラウザに MIME タイプから命名させることを確認する。
  it.each([
    'blob:https://page.example/7c9e6679-7425-40de-944b-e07fc1f90ae7',
    'data:image/png;base64,iVBORw0KGgo=',
  ])('lets the browser name a download from %s by MIME type', async (url) => {
    const f = downloadFixture({ currentSrc: url });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.anchor.download).toBe('');
    expect(f.anchor.click).toHaveBeenCalledOnce();
  });

  // 【補足】ファイル名にクエリ（?w=1）やフラグメント（#preview）が混ざらないことを確認する。
  it.each([
    'https://cdn.example.com/photo.jpg#preview',
    'https://cdn.example.com/photo.jpg?w=1#preview',
  ])(
    'strips the query and the fragment from the file name of %s',
    async (url) => {
      const f = downloadFixture({ currentSrc: url });
      await expect(
        executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
      ).resolves.toBeNull();
      expect(f.anchor.download).toBe('photo.jpg');
    },
  );

  // 【補足】ロケーターが包含要素を指し、祖先にリンク（href: '/product'）がある場合でも、
  // 内包する画像（inner.webp）を優先することを確認する。
  it('prefers media contained in a located wrapper over an ancestor link', async () => {
    const f = downloadFixture({ href: '/product' });
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ currentSrc: 'https://cdn.example.com/inner.webp' }]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/inner.webp',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】子孫に <a href> と画像の両方があっても、文書順に関係なく画像を優先することを確認する。
  it('prefers a contained image over an anchor that precedes it in document order', async () => {
    const f = downloadFixture({});
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ currentSrc: 'https://cdn.example.com/photo.jpg' }]
        : [{ href: 'https://example.com/product' }],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/photo.jpg',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】ロケーターが指すアンカー自身の href が http(s) 等の絶対 URL でない（'/products/42'）場合は
  // 先行 fetch の対象外となり、内包メディアが選ばれることを確認する。
  it('prefers contained media over the located anchor\u2019s own href', async () => {
    const f = downloadFixture({});
    Object.assign(f.element, { href: '/products/42' });
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ src: 'https://cdn.example.com/photo.jpg' }]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/photo.jpg',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】メディアを内包しないアンカーは、その href のファイル（report.pdf）をダウンロードする。
  it('downloads the located anchor\u2019s own href when it wraps no media', async () => {
    const f = downloadFixture({});
    Object.assign(f.element, { href: 'https://example.com/report.pdf' });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://example.com/report.pdf',
      { signal: expect.any(AbortSignal) },
    );
    expect(f.anchor.download).toBe('report.pdf');
  });

  // 【補足】アンカーがアイコン画像だけを含む場合、アイコンではなくリンク先のファイル（annual.pdf）を
  // 優先することを確認する（アンカー自身の href を先に fetch し、HTML でなければ採用するため）。
  it('downloads the file a located anchor links to when it wraps only an icon', async () => {
    const f = downloadFixture({});
    Object.assign(f.element, { href: 'https://example.com/files/annual.pdf' });
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ src: 'https://cdn.example.com/icons/pdf.png' }]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://example.com/files/annual.pdf',
      { signal: expect.any(AbortSignal) },
    );
    expect(f.anchor.download).toBe('annual.pdf');
  });

  // 【補足】アンカーの href を fetch して text/html（商品ページなどのカード型リンク）が返った場合は
  // 不採用とし、2 回目の fetch で内包画像（photo.jpg）をダウンロードすることを確認する。
  it('falls back to the contained media when the located anchor links to a page', async () => {
    const f = downloadFixture({});
    Object.assign(f.element, { href: 'https://example.com/products/42' });
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ src: 'https://cdn.example.com/photo.jpg' }]
        : [],
    );
    f.fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      headers: new Headers({
        'content-type': url.endsWith('/42')
          ? 'text/html; charset=utf-8'
          : 'image/jpeg',
      }),
      blob: async () => new Blob(['bytes']),
    }));
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.com/products/42',
      { signal: expect.any(AbortSignal) },
    );
    expect(f.fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://cdn.example.com/photo.jpg',
      { signal: expect.any(AbortSignal) },
    );
    expect(f.anchor.download).toBe('photo.jpg');
  });

  // 【補足】src が無い <source> では srcset の最初の候補（1x の hero.webp）を使うことを確認する。
  // currentSrc → src/srcset の順で探すため、後続要素の src より先に srcset が採用される。
  it('reads the first srcset URL when a matched source exposes no src', async () => {
    const f = downloadFixture({});
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [
            {
              srcset:
                'https://cdn.example.com/hero.webp 1x, https://cdn.example.com/hero@2x.webp 2x',
            },
            { src: 'https://cdn.example.com/hero.png' },
          ]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/hero.webp',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】実際に描画されている URL（currentSrc）が、先に並んでいる候補の srcset より優先されることを確認する。
  it('prefers the rendered currentSrc over an earlier source candidate', async () => {
    const f = downloadFixture({});
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [
            { src: '', srcset: '/hero-small.webp 600w' },
            {
              src: '/hero.png',
              currentSrc: 'https://cdn.example.com/hero-large.webp',
            },
          ]
        : [],
    );
    await executeLocatorOperation('locator.downloadMedia', f.args, f.tab);
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/hero-large.webp',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】ファイルリンク（report.pdf）の fetch が HTTP 500 や CORS 拒否で失敗した場合、
  // 代わりにアイコン画像をダウンロードするのではなくエラーを報告することを確認する
  // （fetch は 1 回だけで、<a> のクリックも行わない）。
  it.each(['HTTP 500', 'cross-origin without CORS'])(
    'reports %s on a file link instead of downloading its icon',
    async (message) => {
      const f = downloadFixture({});
      Object.assign(f.element, { href: 'https://example.com/report.pdf' });
      f.element.querySelectorAll.mockReturnValue([
        { src: 'https://example.com/pdf-icon.png' },
      ]);
      if (message === 'HTTP 500') {
        f.fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 500,
          headers: new Headers(),
          blob: async () => new Blob(),
        });
      } else {
        f.fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      }
      await expect(
        executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
      ).rejects.toThrow(message);
      expect(f.fetchMock).toHaveBeenCalledOnce();
      expect(f.anchor.click).not.toHaveBeenCalled();
    },
  );

  // 【補足】Date.now() をモックして各段階の直後に時刻を締め切り（1,000 + 100ms）超えへ進め、
  // どの段階で期限切れになっても「timed out」で止まりクリックしないことを確認する。
  // fetches は各段階までに行われる fetch の回数。anchor insertion の場合は一時 <a> を必ず削除する。
  it.each([
    ['locator resolution', 0],
    ['HTML probe', 1],
    ['response body', 1],
    ['anchor insertion', 1],
  ] as const)('stops an expired download after %s', async (stage, fetches) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const f = downloadFixture({});
      Object.assign(f.element, { href: 'https://example.com/file' });
      f.element.querySelectorAll.mockReturnValue([
        { src: 'https://example.com/photo.jpg' },
      ]);
      f.locator.evaluate.mockImplementationOnce(async (read, deadline) => {
        if (stage === 'locator resolution') now.mockReturnValue(1_101);
        return read(f.element, deadline ?? 0);
      });
      f.fetchMock.mockImplementationOnce(async () => {
        if (stage === 'HTML probe') now.mockReturnValue(1_101);
        return {
          ok: true,
          headers: new Headers({
            'content-type': stage === 'HTML probe' ? 'text/html' : 'image/jpeg',
          }),
          blob: async () => {
            if (stage === 'response body') now.mockReturnValue(1_101);
            return new Blob(['bytes']);
          },
        };
      });
      if (stage === 'anchor insertion') {
        vi.mocked(document.body.append).mockImplementationOnce(() => {
          now.mockReturnValue(1_101);
        });
      }
      await expect(
        executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
      ).rejects.toThrow('timed out');
      expect(f.fetchMock).toHaveBeenCalledTimes(fetches);
      expect(f.anchor.click).not.toHaveBeenCalled();
      if (stage === 'anchor insertion') {
        expect(f.anchor.remove).toHaveBeenCalledOnce();
      }
    } finally {
      now.mockRestore();
    }
  });

  // 【補足】srcset の相対 URL は document.baseURI を基準に絶対 URL へ解決してから fetch する。
  it('resolves a relative srcset candidate against the document base', async () => {
    const f = downloadFixture({});
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ srcset: '/images/hero.webp 1x, /images/hero@2x.webp 2x' }]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://site.example/images/hero.webp',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】srcset の URL 自体にカンマが含まれていても（画像 CDN の変換パラメーター等）、
  // カンマで切らず空白までを 1 つの URL として扱うことを確認する。
  it('keeps a srcset URL that itself contains a comma whole', async () => {
    const f = downloadFixture({});
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ srcset: '/c_fill,w_400/hero.jpg 1x' }]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://site.example/c_fill,w_400/hero.jpg',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】<video> 自身が未読み込み（currentSrc / src が空）なら、子の <source> の src を使う。
  it('falls back to a source child when the located video has not loaded', async () => {
    const f = downloadFixture({});
    Object.assign(f.element, { currentSrc: '', src: '' });
    f.element.querySelectorAll.mockImplementation((selector: string) =>
      selector === 'img, video, source'
        ? [{ src: 'https://cdn.example.com/movie.mp4' }]
        : [],
    );
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/movie.mp4',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】CORS で読めない場合の TypeError を、原因が分かるメッセージに変換して報告することを確認する。
  it('reports the cross-origin policy when the page cannot read the resource', async () => {
    const f = downloadFixture({
      currentSrc: 'https://cdn.example.com/media/video.mp4',
    });
    f.fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).rejects.toThrow('cross-origin without CORS');
    expect(f.anchor.click).not.toHaveBeenCalled();
  });

  // 【補足】ページ側が制御する URL に file: などの非対応スキームが来た場合、fetch せずに拒否する
  // （ローカルファイルの読み取りなどを防ぐセキュリティ上の確認）。
  it('rejects a page-controlled URL with an unsupported scheme', async () => {
    const f = downloadFixture({ href: 'file:///etc/passwd' });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).rejects.toThrow('Unsupported media URL scheme');
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】ページ内の転送全体が決着しない場合でも、呼び出し側の期限で OPERATION_TIMEOUT になることを確認する。
  it('bounds the page-side transfer by the caller deadline', async () => {
    const f = downloadFixture({
      currentSrc: 'https://cdn.example.com/media/video.mp4',
    });
    f.locator.evaluate.mockReturnValue(new Promise(() => {}));
    await expect(
      executeLocatorOperation(
        'locator.downloadMedia',
        { ...f.args, timeoutMs: 50 },
        f.tab,
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  // 【補足】未読み込み要素の currentSrc は '' なので、それを飛ばして src を使うことを確認する。
  it('falls back past an unloaded element\u2019s empty currentSrc', async () => {
    const f = downloadFixture({
      currentSrc: '',
      src: 'https://cdn.example.com/image.png',
    });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).resolves.toBeNull();
    expect(f.fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/image.png',
      { signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】fetch が HTTP 403 を返した場合はクリックせず「HTTP 403」でエラーにすることを確認する。
  it('fails loudly when the fetch yields no body', async () => {
    const f = downloadFixture({ src: 'https://cdn.example.com/a.png' });
    f.fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers(),
      blob: async () => new Blob([]),
    });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).rejects.toThrow('HTTP 403');
    expect(f.anchor.click).not.toHaveBeenCalled();
  });

  // 【補足】ダウンロード可能な URL がどこにも無い場合は、fetch せずにエラーにすることを確認する。
  it('fails when the element exposes no downloadable URL', async () => {
    const f = downloadFixture({ currentSrc: '', src: '', href: '' });
    await expect(
      executeLocatorOperation('locator.downloadMedia', f.args, f.tab),
    ).rejects.toThrow('does not expose a downloadable URL');
    expect(f.fetchMock).not.toHaveBeenCalled();
  });
});
