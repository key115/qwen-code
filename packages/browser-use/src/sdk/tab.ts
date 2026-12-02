/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の BrowserTab 実装（TabProxy）と、タブ配下の名前空間
// tab.playwright（PlaywrightProxy）、tab.cua（CUAProxy）、tab.dom_cua（DomCUAProxy）、
// tab.dev（DevProxy）、およびファイル選択ダイアログ（PlaywrightFileChooser）の実装。
// どのメソッドも BrowserSdkContext.call() に 'tab.*' / 'playwright.*' / 'cua.*' などのコマンドを
// 送るだけで、実処理は src/playwright/playwright-runtime.ts の dispatch() と
// src/playwright/input-operations.ts 等が行う。
// TabProxy は src/sdk/browser.ts の TabsProxy / BrowserUserProxy から生成される。
import type { LogEntry, TabInfo } from '../core/primitives.js';
import type { BrowserSdkContext } from './context.js';
import {
  FrameLocatorProxy,
  LocatorProxy,
  frameStep,
  navigationOptions,
  pageEvaluateScript,
  snapshotRef,
  roleStep,
  textStep,
  timeoutOptions,
} from './locator.js';
import type {
  BrowserCUA,
  BrowserDev,
  BrowserDialog,
  BrowserDomCUA,
  BrowserDownload,
  BrowserFileChooser,
  BrowserFrameLocator,
  BrowserLocator,
  BrowserPlaywright,
  BrowserScreenshot,
  BrowserTab,
  LoadStateOptions,
  LocatorRoleOptions,
  LocatorTextOptions,
  NavigationExpectationOptions,
  PageWaitForURLOptions,
  TabScreenshotOptions,
  JsonEvaluationResult,
  JsonSerializable,
  TimeoutOptions,
} from './types.js';

type Args = Record<string, unknown>;

// 【補足】waitForEvent('filechooser') が返すファイル選択ダイアログのハンドル。バックエンド側で
// 保持しているダイアログを chooserId で識別し、setFiles() でアップロードするファイルを指定する。
class PlaywrightFileChooser implements BrowserFileChooser {
  declare readonly tabId: string;
  declare readonly chooserId: string;
  declare readonly multiple: boolean;
  declare private readonly context: BrowserSdkContext;

  constructor(
    context: BrowserSdkContext,
    tabId: string,
    descriptor: { chooserId: string; multiple: boolean },
  ) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId, enumerable: false });
    Object.defineProperty(this, 'chooserId', {
      value: descriptor.chooserId,
      enumerable: false,
    });
    Object.defineProperty(this, 'multiple', {
      value: descriptor.multiple === true,
      enumerable: false,
    });
  }
  isMultiple(): boolean {
    return this.multiple;
  }
  setFiles(
    files: string | readonly string[],
    options: TimeoutOptions = {},
  ): Promise<void> {
    const list = Array.isArray(files) ? files : [files];
    return this.context.call<void>('fileChooser.setFiles', {
      tabId: this.tabId,
      chooserId: this.chooserId,
      files: list,
      ...timeoutOptions(options),
    });
  }
  toJSON(): Args {
    return { type: 'PlaywrightFileChooser', multiple: this.multiple };
  }
}

// 【補足】tab.playwright の実装。locator 系メソッドは最初のステップを持つ LocatorProxy を
// 同期的に作るだけで、通信は発生しない（src/sdk/locator.ts 参照）。
class PlaywrightProxy implements BrowserPlaywright {
  declare readonly tabId: string;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, tabId: string) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId });
  }
  locator(selector: string): BrowserLocator {
    return new LocatorProxy(this.context, this.tabId, [
      { kind: 'locator', selector },
    ]);
  }
  getByRole(role: string, options?: LocatorRoleOptions): BrowserLocator {
    return new LocatorProxy(this.context, this.tabId, [
      roleStep(role, options),
    ]);
  }
  getByText(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return new LocatorProxy(this.context, this.tabId, [
      textStep('getByText', text, options),
    ]);
  }
  getByLabel(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return new LocatorProxy(this.context, this.tabId, [
      textStep('getByLabel', text, options),
    ]);
  }
  getByPlaceholder(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return new LocatorProxy(this.context, this.tabId, [
      textStep('getByPlaceholder', text, options),
    ]);
  }
  getByTestId(testId: string): BrowserLocator {
    return new LocatorProxy(this.context, this.tabId, [
      { kind: 'getByTestId', testId },
    ]);
  }
  frameLocator(selector: string): BrowserFrameLocator {
    return new FrameLocatorProxy(this.context, this.tabId, [
      frameStep(selector),
    ]);
  }
  evaluate<
    Result extends JsonSerializable | void = JsonSerializable,
    Arg extends JsonSerializable = JsonSerializable,
  >(
    pageFunction: string | ((arg: Arg) => Result | Promise<Result>),
    arg?: Arg,
    options?: TimeoutOptions,
  ): Promise<JsonEvaluationResult<Result>> {
    return this.context.call<JsonEvaluationResult<Result>>(
      'playwright.evaluate',
      {
        tabId: this.tabId,
        script: pageEvaluateScript(pageFunction, arg),
        ...timeoutOptions(options),
      },
    );
  }
  domSnapshot(): Promise<string> {
    return this.context.call<string>('playwright.domSnapshot', {
      tabId: this.tabId,
    });
  }
  waitForEvent(
    event: 'download',
    options?: TimeoutOptions,
  ): Promise<BrowserDownload>;
  waitForEvent(
    event: 'filechooser',
    options?: TimeoutOptions,
  ): Promise<BrowserFileChooser>;
  // 【補足】上の 2 つはオーバーロードのシグネチャ宣言、これが実装本体。TypeScript では
  // Java と違い実装は 1 つだけで、引数の値（event）を見て処理を分岐する。
  // filechooser の場合は返ってきた記述子（chooserId, multiple）を PlaywrightFileChooser に包む。
  waitForEvent(
    event: 'download' | 'filechooser',
    options: TimeoutOptions = {},
  ): Promise<BrowserDownload | BrowserFileChooser> {
    if (event !== 'download' && event !== 'filechooser') {
      throw new TypeError(
        'waitForEvent supports only "download" and "filechooser"',
      );
    }
    const args = {
      tabId: this.tabId,
      event,
      ...timeoutOptions(options),
    };
    if (event === 'filechooser') {
      return this.context
        .call<{
          chooserId: string;
          multiple: boolean;
        }>('playwright.waitForEvent', args)
        .then(
          (descriptor) =>
            new PlaywrightFileChooser(this.context, this.tabId, descriptor),
        );
    }
    return this.context.call<BrowserDownload>('playwright.waitForEvent', args);
  }
  waitForURL(url: string, options: PageWaitForURLOptions = {}): Promise<void> {
    if (typeof url !== 'string')
      throw new TypeError('waitForURL expects a string');
    return this.context.call<void>('playwright.waitForURL', {
      tabId: this.tabId,
      url,
      ...navigationOptions(options),
    });
  }
  // 【補足】「action を実行し、それによって起きるナビゲーションを待つ」ための 3 段階プロトコル:
  //   1. 'playwright.expectNavigation.begin' でバックエンドに待機者（waiter）を先に登録し、waiterId を得る
  //      （action より前に登録しないと、速いナビゲーションを取りこぼすため）
  //   2. action() を SDK 側（REPL のプロセス内）で実行し、'...wait' で完了を待つ
  //   3. どこかで失敗したら '...cancel' で待機者を破棄してから元の例外を投げ直す
  // Awaited<Result> は Promise を剥がした型（action が Promise<T> を返すなら T）。
  async expectNavigation<Result>(
    action: () => Result | Promise<Result>,
    options: NavigationExpectationOptions = {},
  ): Promise<Awaited<Result>> {
    if (typeof action !== 'function')
      throw new TypeError('expectNavigation expects an action function');
    const args: Args = {
      tabId: this.tabId,
      ...navigationOptions(options),
    };
    if (options.url !== undefined) args.url = options.url;
    const waiterId = await this.context.call<string>(
      'playwright.expectNavigation.begin',
      args,
    );
    let value: Awaited<Result>;
    try {
      value = await action();
      await this.context.call<void>('playwright.expectNavigation.wait', {
        tabId: this.tabId,
        waiterId,
      });
    } catch (error) {
      try {
        await this.context.call<void>('playwright.expectNavigation.cancel', {
          tabId: this.tabId,
          waiterId,
        });
      } catch {
        // Preserve the original failure when waiter cleanup also fails.
        // 待機者の後片付けも失敗した場合は、元の失敗の方を保持して投げる。
      }
      throw error;
    }
    return value;
  }
  waitForLoadState(options: LoadStateOptions = {}): Promise<void> {
    const args: Args = { tabId: this.tabId, ...timeoutOptions(options) };
    if (options.state !== undefined) args.state = options.state;
    return this.context.call<void>('playwright.waitForLoadState', args);
  }
  waitForTimeout(timeoutMs: number): Promise<void> {
    return this.context.call<void>('playwright.waitForTimeout', {
      tabId: this.tabId,
      timeoutMs,
    });
  }
}

// 【補足】tab.cua の実装。座標ベースの操作をそのまま 'cua.*' コマンドに転送する。
// `Parameters<BrowserCUA['click']>[0]` は「BrowserCUA.click の第 1 引数の型」を取り出す書き方で、
// 型定義（types.ts）を二重に書かずに済ませている。
// 【補足】ここでは `{ tabId, ...options }` の順でスプレッドしているため、options に tabId が
// 含まれていればそちらが優先される（下の DomCUAProxy は逆順で、tabId が常に優先）。
// 型上は options に tabId は無いが、実行時の JS からは渡せてしまう点に留意。
class CUAProxy implements BrowserCUA {
  declare readonly tabId: string;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, tabId: string) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId, enumerable: false });
  }
  click(options: Parameters<BrowserCUA['click']>[0]): Promise<void> {
    return this.context.call<void>('cua.click', {
      tabId: this.tabId,
      ...options,
    });
  }
  double_click(
    options: Parameters<BrowserCUA['double_click']>[0],
  ): Promise<void> {
    return this.context.call<void>('cua.double_click', {
      tabId: this.tabId,
      ...options,
    });
  }
  drag(options: Parameters<BrowserCUA['drag']>[0]): Promise<void> {
    return this.context.call<void>('cua.drag', {
      tabId: this.tabId,
      ...options,
    });
  }
  keypress(options: Parameters<BrowserCUA['keypress']>[0]): Promise<void> {
    return this.context.call<void>('cua.keypress', {
      tabId: this.tabId,
      ...options,
    });
  }
  move(options: Parameters<BrowserCUA['move']>[0]): Promise<void> {
    return this.context.call<void>('cua.move', {
      tabId: this.tabId,
      ...options,
    });
  }
  scroll(options: Parameters<BrowserCUA['scroll']>[0]): Promise<void> {
    return this.context.call<void>('cua.scroll', {
      tabId: this.tabId,
      ...options,
    });
  }
  type(options: Parameters<BrowserCUA['type']>[0]): Promise<void> {
    return this.context.call<void>('cua.type', {
      tabId: this.tabId,
      ...options,
    });
  }
}

// DOM CUA keeps its own command identity while the backend delegates each ref
// action to the matching locator primitive.
// DOM CUA は独自のコマンド名（dom_cua.*）を保ったまま、バックエンドが各 ref 操作を
// 対応するロケータの基本操作（クリック等）に委譲する。
// 【補足】node_id は snapshotRef() で形式検査してから送る。バックエンドでは
// src/playwright/input-operations.ts が snapshotRefLocator() で Locator に変換する。
class DomCUAProxy implements BrowserDomCUA {
  declare readonly tabId: string;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, tabId: string) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId, enumerable: false });
  }
  get_visible_dom(): Promise<unknown> {
    return this.context.call<unknown>('dom_cua.get_visible_dom', {
      tabId: this.tabId,
    });
  }
  click(options: Parameters<BrowserDomCUA['click']>[0]): Promise<void> {
    return this.context.call<void>('dom_cua.click', {
      ...options,
      tabId: this.tabId,
      node_id: snapshotRef(options.node_id),
    });
  }
  double_click(
    options: Parameters<BrowserDomCUA['double_click']>[0],
  ): Promise<void> {
    return this.context.call<void>('dom_cua.double_click', {
      ...options,
      tabId: this.tabId,
      node_id: snapshotRef(options.node_id),
    });
  }
  type(options: Parameters<BrowserDomCUA['type']>[0]): Promise<void> {
    return this.context.call<void>('dom_cua.type', {
      ...options,
      tabId: this.tabId,
    });
  }
  keypress(options: Parameters<BrowserDomCUA['keypress']>[0]): Promise<void> {
    return this.context.call<void>('dom_cua.keypress', {
      ...options,
      tabId: this.tabId,
    });
  }
  scroll(options: Parameters<BrowserDomCUA['scroll']>[0]): Promise<void> {
    return this.context.call<void>('dom_cua.scroll', {
      ...options,
      tabId: this.tabId,
      ...(options.node_id === undefined
        ? {}
        : { node_id: snapshotRef(options.node_id) }),
    });
  }
}

// 【補足】tab.dev の実装。ページのコンソールログ（playwright-session.ts の 'console' イベントで
// 蓄積されたもの）を、フィルタ・レベル・件数を指定して取得する。
class DevProxy implements BrowserDev {
  declare readonly tabId: string;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, tabId: string) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId, enumerable: false });
  }
  logs(options: Parameters<BrowserDev['logs']>[0] = {}): Promise<LogEntry[]> {
    const args: Args = { tabId: this.tabId };
    if (options.filter !== undefined) args.filter = options.filter;
    if (options.levels !== undefined) args.levels = options.levels;
    if (options.limit !== undefined) args.limit = options.limit;
    return this.context.call<LogEntry[]>('dev.logs', args);
  }
}

// 【補足】BrowserTab の実装。id と各名前空間は enumerable（REPL 表示や Object.keys で見える）、
// context と browserId は非列挙にしている。
export class TabProxy implements BrowserTab {
  declare readonly browserId: string;
  declare readonly id: string;
  declare readonly playwright: BrowserPlaywright;
  declare readonly cua: BrowserCUA;
  declare readonly dom_cua: BrowserDomCUA;
  declare readonly dev: BrowserDev;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, browserId: string, info: TabInfo) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'browserId', {
      value: browserId,
      enumerable: false,
    });
    Object.defineProperty(this, 'id', { value: info.id, enumerable: true });
    Object.defineProperty(this, 'playwright', {
      value: new PlaywrightProxy(context, info.id),
      enumerable: true,
    });
    Object.defineProperty(this, 'cua', {
      value: new CUAProxy(context, info.id),
      enumerable: true,
    });
    Object.defineProperty(this, 'dom_cua', {
      value: new DomCUAProxy(context, info.id),
      enumerable: true,
    });
    Object.defineProperty(this, 'dev', {
      value: new DevProxy(context, info.id),
      enumerable: true,
    });
  }
  goto(url: string): Promise<void> {
    return this.context.call<void>('tab.goto', {
      tabId: this.id,
      url,
    });
  }
  url(): Promise<string | null> {
    return this.context.call<string | null>('tab.url', { tabId: this.id });
  }
  title(): Promise<string | null> {
    return this.context.call<string | null>('tab.title', { tabId: this.id });
  }
  back(): Promise<void> {
    return this.context.call<void>('tab.back', { tabId: this.id });
  }
  forward(): Promise<void> {
    return this.context.call<void>('tab.forward', { tabId: this.id });
  }
  reload(): Promise<void> {
    return this.context.call<void>('tab.reload', { tabId: this.id });
  }
  close(): Promise<void> {
    return this.context.call<void>('tab.close', { tabId: this.id });
  }
  screenshot(options: TabScreenshotOptions = {}): Promise<BrowserScreenshot> {
    return this.context.screenshotCall('tab.screenshot', {
      tabId: this.id,
      ...options,
    });
  }
  // 【補足】開いている JS ダイアログ（alert/confirm/prompt/beforeunload）を取得する。無ければ undefined。
  // 種類に応じて accept の有無・引数が違うオブジェクトを作り、Object.freeze で凍結して返す。
  // dismiss/accept は dialogId を閉じ込めたクロージャで、'tab.dialog.dismiss' / 'tab.dialog.accept' を送る。
  // `info == null` は null と undefined の両方に一致する（== の意図的な使用）。
  async getJsDialog(): Promise<BrowserDialog | undefined> {
    const info = await this.context.call<{
      dialogId: string;
      type: 'alert' | 'beforeunload' | 'confirm' | 'prompt';
      message: string;
      defaultPrompt: string;
    } | null>('tab.getJsDialog', { tabId: this.id });
    if (info == null) return undefined;
    const tabId = this.id;
    const dialogId = info.dialogId;
    const context = this.context;
    const dismiss = (): Promise<void> =>
      context.call<void>('tab.dialog.dismiss', { tabId, dialogId });
    const base = {
      type: info.type,
      message: info.message,
      dismiss,
    };
    if (info.type === 'confirm' || info.type === 'beforeunload') {
      return Object.freeze({
        ...base,
        type: info.type,
        accept: (): Promise<void> =>
          context.call<void>('tab.dialog.accept', { tabId, dialogId }),
      });
    }
    if (info.type === 'prompt') {
      return Object.freeze({
        ...base,
        type: info.type,
        defaultValue: info.defaultPrompt,
        accept: (text: string): Promise<void> => {
          if (typeof text !== 'string')
            throw new TypeError('Prompt dialog accept expects text');
          return context.call<void>('tab.dialog.accept', {
            tabId,
            dialogId,
            promptText: text,
          });
        },
      });
    }
    return Object.freeze({ ...base, type: info.type });
  }
  toJSON(): Args {
    return { type: 'Tab', id: this.id };
  }
}
