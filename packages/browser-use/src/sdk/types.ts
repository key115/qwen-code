/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use SDK の公開型定義（モデルが Node REPL から使う API の形）。
// src/index.ts が `export type * from './sdk/types.js'` で再エクスポートし、dist/sdk/types.d.ts として
// パッケージに同梱される。実装は src/sdk/browser.ts（Agent/Browsers/Browser/Tabs）、
// src/sdk/tab.ts（BrowserTab とその playwright/cua/dom_cua/dev 名前空間）、src/sdk/locator.ts（Locator）。
// オブジェクト階層: BrowserAgent.browsers → Browser → tabs（BrowserTabs）→ BrowserTab → playwright 等。
// ここにあるのは型だけで実行時コードは無い（interface は Java の interface に近いが、
// 構造的型付け（structural typing）なので implements 宣言が無くても形が合えば代入できる）。
import type {
  Box,
  BrowserHistoryEntry,
  BrowserInfo,
  BrowserSelectOption,
  BrowserUserTabInfo,
  FinalizeTabStatus,
  LogEntry,
  TabInfo,
} from '../core/primitives.js';

// 【補足】`export type { ... } from` は型だけの再エクスポート。実行時の JS には何も残らない。
export type {
  Box,
  BrowserHistoryEntry,
  BrowserInfo,
  BrowserSelectOption,
  BrowserUserTabInfo,
  FinalizeTabStatus,
  LogEntry,
  TabInfo,
} from '../core/primitives.js';

// 【補足】JSON として安全にやり取りできる値の再帰的なユニオン型（union type: 「A または B または…」）。
// SDK とバックエンドの間は JSON 境界（context.ts の jsonBoundary()）を通るため、
// evaluate() の引数・戻り値はこの型に制限される。
export type JsonSerializable =
  | string
  | number
  | boolean
  | null
  | readonly JsonSerializable[]
  | { readonly [key: string]: JsonSerializable };

// 【補足】条件型（conditional type: `A extends B ? X : Y`）で evaluate() の戻り値型を決める。
// 関数が何も返さない（undefined）場合は JSON 化で null になるので null、
// 型引数が void（戻り値型が不明）なら任意の JsonSerializable、それ以外は指定した Result 型そのもの。
export type JsonEvaluationResult<Result extends JsonSerializable | void> =
  Result extends undefined
    ? null
    : Result extends void
      ? JsonSerializable
      : Result;

export interface TimeoutOptions {
  timeoutMs?: number;
}

export interface PageWaitForURLOptions extends TimeoutOptions {
  waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
}

export interface LocatorTextOptions {
  exact?: boolean;
}

export interface LocatorRoleOptions extends LocatorTextOptions {
  name?: string | RegExp;
}

export interface LocatorFilterOptions {
  hasText?: string | RegExp;
  hasNotText?: string | RegExp;
  has?: BrowserLocator;
  hasNot?: BrowserLocator;
  visible?: boolean;
}

// 【補足】Omit<T, K> は T から K のプロパティを除いた型（Pick の逆）。
export type LocatorLocatorOptions = Omit<LocatorFilterOptions, 'visible'>;

export type KeyboardModifier =
  | 'Alt'
  | 'Control'
  | 'ControlOrMeta'
  | 'Meta'
  | 'Shift';

export interface LocatorClickOptions extends TimeoutOptions {
  button?: 'left' | 'middle' | 'right';
  modifiers?: readonly KeyboardModifier[];
  force?: boolean;
}

export interface LocatorCheckOptions extends TimeoutOptions {
  force?: boolean;
}

export interface LocatorWaitOptions extends TimeoutOptions {
  state: 'attached' | 'detached' | 'visible' | 'hidden';
}

// 【補足】Playwright の Locator API のサブセット。チェーン系メソッド（getByRole/filter/nth 等）は
// 同期的に新しい Locator を返すだけで、実際のブラウザ操作は click() 等の async メソッドで初めて行われる
// （実装: src/sdk/locator.ts の LocatorProxy）。
export interface BrowserLocator {
  locator(selector: string, options?: LocatorLocatorOptions): BrowserLocator;
  getByRole(role: string, options?: LocatorRoleOptions): BrowserLocator;
  getByText(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByLabel(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByPlaceholder(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByTestId(testId: string): BrowserLocator;
  first(): BrowserLocator;
  last(): BrowserLocator;
  nth(index: number): BrowserLocator;
  filter(options?: LocatorFilterOptions): BrowserLocator;
  and(other: BrowserLocator): BrowserLocator;
  or(other: BrowserLocator): BrowserLocator;
  all(): Promise<BrowserLocator[]>;
  count(): Promise<number>;
  evaluate<
    Result extends JsonSerializable | void = JsonSerializable,
    Arg extends JsonSerializable = JsonSerializable,
  >(
    pageFunction:
      | string
      | ((element: Element, arg: Arg) => Result | Promise<Result>),
    arg?: Arg,
    options?: TimeoutOptions,
  ): Promise<JsonEvaluationResult<Result>>;
  evaluateAll<
    Result extends JsonSerializable | void = JsonSerializable,
    Arg extends JsonSerializable = JsonSerializable,
  >(
    pageFunction:
      | string
      | ((elements: Element[], arg: Arg) => Result | Promise<Result>),
    arg?: Arg,
    options?: TimeoutOptions,
  ): Promise<JsonEvaluationResult<Result>>;
  allTextContents(options?: TimeoutOptions): Promise<string[]>;
  innerText(options?: TimeoutOptions): Promise<string>;
  textContent(options?: TimeoutOptions): Promise<string | null>;
  getAttribute(name: string, options?: TimeoutOptions): Promise<string | null>;
  isEnabled(): Promise<boolean>;
  isVisible(): Promise<boolean>;
  click(options?: LocatorClickOptions): Promise<void>;
  dblclick(options?: LocatorClickOptions): Promise<void>;
  downloadMedia(options?: TimeoutOptions): Promise<void>;
  fill(value: string, options?: TimeoutOptions): Promise<void>;
  type(value: string, options?: TimeoutOptions): Promise<void>;
  press(value: string, options?: TimeoutOptions): Promise<void>;
  selectOption(
    value: BrowserSelectOption | readonly BrowserSelectOption[],
    options?: TimeoutOptions,
  ): Promise<void>;
  check(options?: LocatorCheckOptions): Promise<void>;
  uncheck(options?: LocatorCheckOptions): Promise<void>;
  setChecked(checked: boolean, options?: LocatorCheckOptions): Promise<void>;
  waitFor(options: LocatorWaitOptions): Promise<void>;
}

export interface BrowserFrameLocator {
  locator(selector: string): BrowserLocator;
  getByRole(role: string, options?: LocatorRoleOptions): BrowserLocator;
  getByText(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByLabel(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByPlaceholder(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByTestId(testId: string): BrowserLocator;
  frameLocator(selector: string): BrowserFrameLocator;
}

export interface BrowserFileChooser {
  isMultiple(): boolean;
  setFiles(
    files: string | readonly string[],
    options?: TimeoutOptions,
  ): Promise<void>;
}

// 【補足】プロパティを持たない読み取り専用オブジェクト型。ダウンロード完了を待つだけの印として使う。
export type BrowserDownload = Readonly<Record<never, never>>;

export interface NavigationExpectationOptions extends TimeoutOptions {
  url?: string;
  waitUntil?: 'domcontentloaded' | 'load' | 'networkidle';
}

export interface LoadStateOptions extends TimeoutOptions {
  state?: 'domcontentloaded' | 'load' | 'networkidle';
}

// 【補足】tab.playwright 名前空間。Playwright の Page に相当する操作（セレクタ検索、evaluate、
// DOM スナップショット、イベント待ち、ナビゲーション待ち）を提供する。
// waitForEvent はオーバーロード（同名メソッドを引数の型違いで複数宣言）で、イベント名により戻り値型が変わる。
export interface BrowserPlaywright {
  locator(selector: string): BrowserLocator;
  getByRole(role: string, options?: LocatorRoleOptions): BrowserLocator;
  getByText(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByLabel(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByPlaceholder(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator;
  getByTestId(testId: string): BrowserLocator;
  frameLocator(selector: string): BrowserFrameLocator;
  evaluate<
    Result extends JsonSerializable | void = JsonSerializable,
    Arg extends JsonSerializable = JsonSerializable,
  >(
    pageFunction: string | ((arg: Arg) => Result | Promise<Result>),
    arg?: Arg,
    options?: TimeoutOptions,
  ): Promise<JsonEvaluationResult<Result>>;
  domSnapshot(): Promise<string>;
  waitForEvent(
    event: 'download',
    options?: TimeoutOptions,
  ): Promise<BrowserDownload>;
  waitForEvent(
    event: 'filechooser',
    options?: TimeoutOptions,
  ): Promise<BrowserFileChooser>;
  waitForURL(url: string, options?: PageWaitForURLOptions): Promise<void>;
  expectNavigation<Result>(
    action: () => Result | Promise<Result>,
    options?: NavigationExpectationOptions,
  ): Promise<Awaited<Result>>;
  waitForLoadState(options?: LoadStateOptions): Promise<void>;
  waitForTimeout(timeoutMs: number): Promise<void>;
}

export interface CoordinateClickOptions {
  x: number;
  y: number;
  button?: number;
  keypress?: readonly string[];
}

// 【補足】tab.cua 名前空間。CUA（Computer Use Agent）方式の、スクリーンショット上の
// 座標（CSS ピクセル）を使ったマウス・キーボード操作。メソッド名がスネークケースなのは
// 外部の CUA ツール仕様に合わせたものと思われる【推測】。
export interface BrowserCUA {
  click(options: CoordinateClickOptions): Promise<void>;
  double_click(
    options: Pick<CoordinateClickOptions, 'x' | 'y' | 'keypress'>,
  ): Promise<void>;
  drag(options: {
    path: ReadonlyArray<{ x: number; y: number }>;
    keys?: readonly string[];
  }): Promise<void>;
  keypress(options: { keys: readonly string[] }): Promise<void>;
  move(options: {
    x: number;
    y: number;
    keys?: readonly string[];
  }): Promise<void>;
  scroll(options: {
    x: number;
    y: number;
    scrollX: number;
    scrollY: number;
    keypress?: readonly string[];
  }): Promise<void>;
  type(options: { text: string }): Promise<void>;
}

interface DomCuaTargetOptions {
  node_id: string;
}

// 【補足】tab.dom_cua 名前空間。座標ではなく DOM スナップショットの ref（node_id、例: "e12"）で
// 要素を指定して操作する方式。get_visible_dom() がスナップショットを返す。
export interface BrowserDomCUA {
  get_visible_dom(): Promise<unknown>;
  click(options: DomCuaTargetOptions): Promise<void>;
  double_click(options: DomCuaTargetOptions): Promise<void>;
  type(options: { text: string }): Promise<void>;
  keypress(options: { keys: readonly string[] }): Promise<void>;
  /**
   * x and y are wheel deltas in CSS pixels (negative scrolls up or left),
   * not viewport coordinates; unlike BrowserCUA.scroll, which anchors at
   * {x, y} and scrolls by scrollX/scrollY.
   *
   * 日本語
   * x と y は CSS ピクセル単位のホイール移動量（負の値は上または左へスクロール）であり、
   * ビューポート座標ではない。{x, y} を基点にして scrollX/scrollY だけスクロールする
   * BrowserCUA.scroll とは意味が異なるので注意。
   */
  scroll(options: { node_id?: string; x: number; y: number }): Promise<void>;
}

export interface BrowserDev {
  logs(options?: {
    filter?: string;
    levels?: ReadonlyArray<
      'debug' | 'info' | 'log' | 'warn' | 'warning' | 'error'
    >;
    limit?: number;
  }): Promise<LogEntry[]>;
}

interface BrowserDialogBase {
  readonly message: string;
  dismiss(): Promise<void>;
}

export interface BrowserAlertDialog extends BrowserDialogBase {
  readonly type: 'alert';
}

export interface BrowserBeforeUnloadDialog extends BrowserDialogBase {
  readonly type: 'beforeunload';
  accept(): Promise<void>;
}

export interface BrowserConfirmDialog extends BrowserDialogBase {
  readonly type: 'confirm';
  accept(): Promise<void>;
}

export interface BrowserPromptDialog extends BrowserDialogBase {
  readonly type: 'prompt';
  readonly defaultValue: string;
  accept(text: string): Promise<void>;
}

// 【補足】判別可能なユニオン型（discriminated union）。共通の `type` プロパティの値で
// どのダイアログかを判別でき、`if (d.type === 'prompt')` の後では accept(text) が使えるように
// 型が絞り込まれる（Java の sealed interface + パターンマッチに近い）。
export type BrowserDialog =
  | BrowserAlertDialog
  | BrowserBeforeUnloadDialog
  | BrowserConfirmDialog
  | BrowserPromptDialog;

export interface TabScreenshotOptions {
  clip?: Box;
  fullPage?: boolean;
}

export interface BrowserScreenshot {
  readonly bytes: Uint8Array;
  readonly mimeType: 'image/jpeg';
  readonly metadata: {
    readonly width: number;
    readonly height: number;
    readonly viewport: {
      readonly width: number;
      readonly height: number;
    };
    readonly devicePixelRatio: number;
    readonly coordinateSpace: 'css-pixels';
    /** Document point of the image's top-left pixel. （画像の左上ピクセルの文書座標。） */
    readonly origin: {
      readonly x: number;
      readonly y: number;
    };
  };
}

// 【補足】1 つのタブを表すハンドル。操作方式ごとに playwright / cua / dom_cua / dev の名前空間を持つ。
// getJsDialog() は alert/confirm 等の JS ダイアログが開いていればそれを返す。
export interface BrowserTab {
  readonly id: string;
  readonly playwright: BrowserPlaywright;
  readonly cua: BrowserCUA;
  readonly dom_cua: BrowserDomCUA;
  readonly dev: BrowserDev;
  goto(url: string): Promise<void>;
  url(): Promise<string | null>;
  title(): Promise<string | null>;
  back(): Promise<void>;
  forward(): Promise<void>;
  reload(): Promise<void>;
  close(): Promise<void>;
  screenshot(options?: TabScreenshotOptions): Promise<BrowserScreenshot>;
  getJsDialog(): Promise<BrowserDialog | undefined>;
}

export interface FinalizeTabsOptions {
  keep?: ReadonlyArray<{
    tab: string | BrowserTab | TabInfo;
    status: FinalizeTabStatus;
  }>;
}

export interface BrowserTabs {
  new: () => Promise<BrowserTab>;
  list(): Promise<TabInfo[]>;
  get(tabId: string): Promise<BrowserTab>;
  selected(): Promise<BrowserTab | undefined>;
  finalize(options: FinalizeTabsOptions): Promise<void>;
}

export interface BrowserHistoryOptions {
  limit?: number;
  queries?: readonly string[];
  from?: string | Date;
  to?: string | Date;
}

// 【補足】browser.user 名前空間。ユーザー自身が開いているタブの一覧取得・エージェントへの引き取り
// （claimTab）・閲覧履歴の検索を行う。ユーザーのブラウザ状態に触れる操作群。
export interface BrowserUser {
  openTabs(): Promise<BrowserUserTabInfo[]>;
  claimTab(tab: string | BrowserUserTabInfo): Promise<BrowserTab>;
  history(options?: BrowserHistoryOptions): Promise<BrowserHistoryEntry[]>;
}

export interface Browser {
  readonly browserId: string;
  readonly tabs: BrowserTabs;
  readonly user: BrowserUser;
  documentation(): Promise<string>;
  nameSession(name: string): Promise<void>;
}

export interface Browsers {
  list(): Promise<BrowserInfo[]>;
  get(id: string): Promise<Browser>;
}

// 【補足】SDK のルートオブジェクト。src/index.ts の setupBrowserRuntime() が返す。
export interface BrowserAgent {
  readonly browsers: Browsers;
}
