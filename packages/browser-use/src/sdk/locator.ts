/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の Locator（要素の探し方）実装と、関連する引数整形ヘルパー。
// - LocatorProxy / FrameLocatorProxy は Playwright の Locator 風 API を提供するが、ブラウザ側の
//   オブジェクトは持たない。getByRole() 等のチェーンは「ステップ（LocatorStep）の配列」を
//   積み上げるだけで、click() 等を呼んだ時点で { tabId, steps, ... } を BrowserSdkContext.call() で
//   バックエンドに送る。バックエンド（src/playwright/locator-operations.ts）がステップ列を
//   本物の Playwright Locator に組み立て直して実行する。
// - evaluate 系では、モデルが渡した関数を文字列化し、ページ内で実行する JS スクリプトに変換する
//   （pageEvaluateScript / locatorEvaluateScript）。
// 利用元: src/sdk/tab.ts（PlaywrightProxy・DomCUAProxy などがヘルパーを import）。
// ここでの検査は利用者に早く分かりやすいエラーを返すためのもので、最終的な検証は
// src/core/schemas.ts の zod スキーマがバックエンド側で行う。
import { types as utilTypes } from 'node:util';
import { Script } from 'node:vm';

import {
  SNAPSHOT_REF_PATTERN,
  type BrowserSelectOption,
  type LocatorMatcher,
  type LocatorStep,
} from '../core/primitives.js';
import type { BrowserSdkContext } from './context.js';
import { serializeJson } from '../core/serialize-json.js';
import type {
  BrowserFrameLocator,
  BrowserLocator,
  LocatorCheckOptions,
  LocatorClickOptions,
  LocatorFilterOptions,
  LocatorLocatorOptions,
  LocatorRoleOptions,
  LocatorTextOptions,
  LocatorWaitOptions,
  PageWaitForURLOptions,
  JsonEvaluationResult,
  JsonSerializable,
  TimeoutOptions,
} from './types.js';

type Args = Record<string, unknown>;

// Mirrors the contract's nth index range and locator step cap; a client
// guard that disagreed with either would turn a late schema error into a
// wrong early rejection.
//
// 日本語
// 契約（スキーマ）側の nth インデックス範囲とロケータのステップ数上限に合わせている。
// クライアント側のガードがどちらかと食い違うと、本来は後でスキーマエラーになるはずの入力を
// 誤って早期に拒否してしまうことになる。
// 【補足】対応するのは src/core/schemas.ts の index: min(-10_000).max(10_000) と
// locatorStepsSchema の max(32)。値を変えるときは両方を揃える必要がある。
const MAX_NTH_INDEX = 10_000;
const MAX_LOCATOR_STEPS = 32;

// 【補足】オプション引数がプレーンなオブジェクトであることを実行時に確認する（未指定なら空オブジェクト）。
// モデルが書く JS コードは TypeScript の型検査を受けないため、こうした実行時チェックが必要になる。
function optionRecord(value: unknown, label: string): Args {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(`${label} must be an object`);
  return value as Args;
}

// 【補足】文字列または正規表現（RegExp）を、JSON で送れる形に変換する。RegExp オブジェクトは
// JSON 化できないので { regex: source, flags } に分解する。util.types.isRegExp は別の realm
// （REPL の vm コンテキスト等）で作られた RegExp も判定できる（instanceof だと失敗し得る）。
function matcher(value: unknown): LocatorMatcher {
  if (utilTypes.isRegExp(value))
    return { regex: value.source, flags: value.flags };
  if (typeof value !== 'string')
    throw new TypeError('Text matcher must be a string or RegExp');
  return value;
}

export function timeoutOptions(options?: TimeoutOptions): Args {
  const value = optionRecord(options, 'options');
  return value.timeoutMs === undefined ? {} : { timeoutMs: value.timeoutMs };
}

export function navigationOptions(options?: PageWaitForURLOptions): Args {
  const value = optionRecord(options, 'navigation options');
  const result: Args = timeoutOptions(options);
  if (value.waitUntil !== undefined) result.waitUntil = value.waitUntil;
  return result;
}

function actionOptions(options?: LocatorCheckOptions): Args {
  const value = optionRecord(options, 'action options');
  const result = timeoutOptions(options);
  if (value.force !== undefined) result.force = value.force;
  return result;
}

// 【補足】evaluate の引数を、ページ内スクリプトに埋め込める JS 式の文字列にする。
// 例: { a: 1 } → `JSON.parse("{\"a\":1}")`。二重に JSON 化することで、値をコードとしてではなく
// 文字列リテラルとして埋め込み、スクリプト注入を防いでいる。
function evaluateArg(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return 'JSON.parse(' + JSON.stringify(serializeJson(value)) + ')';
  } catch (error) {
    const wrapped = new TypeError(
      'playwright.evaluate arg must be JSON-serializable',
    );
    wrapped.cause = error;
    throw wrapped;
  }
}

// 【補足】node:vm の Script で構文解析だけを行い、式として有効な JS かを判定する（実行はしない）。
function compiles(expression: string): boolean {
  try {
    new Script(expression);
    return true;
  } catch {
    return false;
  }
}

// A method shorthand from an object literal or class body stringifies as
// `name(args) { ... }`, which is not an expression, so the parenthesized form
// is a page-side SyntaxError; as Playwright's own normalizer does, recover it
// by prefixing `function `. The candidates are only compiled here, never run.
//
// 日本語
// オブジェクトリテラルやクラス本体のメソッド省略記法は文字列化すると `name(args) { ... }` になり、
// これは式ではないので、括弧で囲んだ形はページ側で SyntaxError になる。Playwright 自身の正規化処理と
// 同様に、先頭に `function ` を付けて復元する。候補はここでコンパイル（構文検査）するだけで、
// 実行はしない。
// 【補足】例: `({ run(x) { return x } }).run.toString()` は "run(x) { return x }" になる。
// 1. そのまま "(run(x) { ... })" を試す → 構文エラー
// 2. "(function run(x) { ... })" を試す → 成功し、これを返す
// アロー関数や通常の function 式は 1 の段階で成功する。
function functionExpression(source: string, method: string): string {
  const prefixed = source.startsWith('async ')
    ? 'async function ' + source.slice('async '.length)
    : 'function ' + source;
  for (const candidate of [source, prefixed]) {
    const expression = '(' + candidate + ')';
    if (compiles(expression)) return expression;
  }
  throw new TypeError(method + ' pageFunction is not serializable');
}

// 【補足】tab.playwright.evaluate() 用に、ページ内で実行するスクリプト本文を作る。
// - 文字列の場合: `const arg = ...; return eval("<文字列>");`（式として評価）
// - 関数の場合: 関数のソースを `__playwrightEvaluate` に代入し、`await __playwrightEvaluate(arg)` を返す
// 生成した本文はバックエンド（src/playwright/locator-operations.ts）で AsyncFunction の本体として実行される。
// 関数はクロージャ（外側の変数）を持ち込めないので、必要な値は arg で渡す必要がある。
export function pageEvaluateScript(
  pageFunction: unknown,
  arg: unknown,
): string {
  const serializedArg = evaluateArg(arg);
  if (typeof pageFunction === 'string') {
    if (pageFunction.length === 0)
      throw new TypeError('playwright.evaluate requires a pageFunction');
    return (
      'const arg = ' +
      serializedArg +
      ';\nreturn eval(' +
      JSON.stringify(pageFunction) +
      ');'
    );
  }
  if (typeof pageFunction === 'function') {
    return [
      'const arg = ' + serializedArg + ';',
      'const __playwrightEvaluate = ' +
        functionExpression(pageFunction.toString(), 'playwright.evaluate') +
        ';',
      'return await __playwrightEvaluate(arg);',
    ].join('\n');
  }
  throw new TypeError('playwright.evaluate requires a string or function');
}

// 【補足】locator.evaluate / evaluateAll 用。pageEvaluateScript とほぼ同じだが、関数の第 1 引数に
// 一致した要素（'one' なら element、'all' なら elements 配列）を渡すスクリプトにする。
// element / elements はバックエンド側で AsyncFunction の仮引数として与えられる。
function locatorEvaluateScript(
  pageFunction: unknown,
  arg: unknown,
  mode: 'one' | 'all',
): string {
  const serializedArg = evaluateArg(arg);
  const method = mode === 'all' ? 'locator.evaluateAll' : 'locator.evaluate';
  if (typeof pageFunction === 'string') {
    if (pageFunction.length === 0)
      throw new TypeError(method + ' requires a pageFunction');
    return (
      'const arg = ' +
      serializedArg +
      ';\nreturn eval(' +
      JSON.stringify(pageFunction) +
      ');'
    );
  }
  if (typeof pageFunction === 'function') {
    return [
      'const arg = ' + serializedArg + ';',
      'const __playwrightEvaluate = ' +
        functionExpression(pageFunction.toString(), method) +
        ';',
      'return await __playwrightEvaluate(' +
        (mode === 'all' ? 'elements' : 'element') +
        ', arg);',
    ].join('\n');
  }
  throw new TypeError(method + ' requires a string or function');
}

function clickOptions(options?: LocatorClickOptions): Args {
  const value = optionRecord(options, 'click options');
  const result: Args = { ...timeoutOptions(options) };
  if (value.button !== undefined) result.button = value.button;
  if (value.modifiers !== undefined) result.modifiers = value.modifiers;
  if (value.force !== undefined) result.force = value.force;
  return result;
}

// 【補足】dom_cua 系の node_id を検証・正規化（前後の空白除去）する。形式は SNAPSHOT_REF_PATTERN
// （"e12" や iframe 内の "f1e3"）。実際に現在のスナップショットに存在するかは
// バックエンドの src/playwright/snapshot.ts の snapshotRefLocator() が確認する。
export function snapshotRef(nodeId: string): string {
  if (typeof nodeId !== 'string')
    throw new TypeError('node_id must be a string');
  const ref = nodeId.trim();
  if (!SNAPSHOT_REF_PATTERN.test(ref))
    throw new TypeError(
      'node_id must be a Playwright snapshot ref such as "e12" or "f1e3" inside a frame',
    );
  return ref;
}

export function frameStep(selector: string): LocatorStep {
  return { kind: 'frame', selector };
}

// 【補足】`Extract<LocatorStep, { kind: typeof kind }>` は、ユニオン型 LocatorStep のうち
// kind が一致するメンバー型だけを取り出すユーティリティ型。ステップの形を型安全に作るために使う。
export function textStep(
  kind: 'getByText' | 'getByLabel' | 'getByPlaceholder',
  text: string | RegExp,
  options?: LocatorTextOptions,
): LocatorStep {
  optionRecord(options, 'text locator options');
  const step: Extract<LocatorStep, { kind: typeof kind }> = {
    kind,
    text: matcher(text),
  };
  if (options?.exact !== undefined) step.exact = options.exact;
  return step;
}

export function roleStep(
  role: string,
  options?: LocatorRoleOptions,
): LocatorStep {
  optionRecord(options, 'role locator options');
  const step: Extract<LocatorStep, { kind: 'getByRole' }> = {
    kind: 'getByRole',
    role,
  };
  if (options && options.name !== undefined) step.name = matcher(options.name);
  if (options?.exact !== undefined) step.exact = options.exact;
  return step;
}

// 【補足】SDK の Locator 実装。不変（immutable）オブジェクトで、チェーンするたびに
// ステップを 1 つ足した新しい LocatorProxy を返す（append()）。steps は Object.freeze で凍結し、
// 利用者が後から書き換えられないようにしている。
export class LocatorProxy implements BrowserLocator {
  declare readonly tabId: string;
  declare readonly steps: readonly LocatorStep[];
  declare private readonly context: BrowserSdkContext;

  constructor(
    context: BrowserSdkContext,
    tabId: string,
    steps: readonly LocatorStep[],
  ) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId, enumerable: false });
    Object.defineProperty(this, 'steps', {
      value: Object.freeze(steps.map((step) => Object.freeze({ ...step }))),
      enumerable: false,
    });
  }

  private append(step: LocatorStep): LocatorProxy {
    return new LocatorProxy(this.context, this.tabId, [...this.steps, step]);
  }
  // 【補足】and/or/filter(has/hasNot) に渡された別の Locator を、ステップ配列として取り込む前の検査。
  // 同じセッション（context）・同じタブ・同じフレーム階層（frame ステップのセレクタ列が一致）で
  // 作られた LocatorProxy でなければ TypeError にする。別タブや別フレームの Locator を
  // 組み合わせても、バックエンドでは意味のある検索にならないため。
  private operandSteps(other: BrowserLocator, label: string): LocatorStep[] {
    if (!(other instanceof LocatorProxy))
      throw new TypeError(`${label} expects a Locator`);
    if (other.context !== this.context || other.tabId !== this.tabId)
      throw new TypeError(
        `${label} expects a Locator from the same tab and browser session`,
      );
    const frames = this.steps.filter((step) => step.kind === 'frame');
    const otherFrames = other.steps.filter((step) => step.kind === 'frame');
    if (
      frames.length !== otherFrames.length ||
      frames.some(
        (frame, index) => frame.selector !== otherFrames[index]?.selector,
      )
    )
      throw new TypeError(`${label} expects a Locator from the same frame`);
    return [...other.steps];
  }
  locator(selector: string, options?: LocatorLocatorOptions): BrowserLocator {
    const next = this.append({ kind: 'locator', selector });
    return options === undefined ? next : next.filter(options);
  }
  getByRole(role: string, options?: LocatorRoleOptions): BrowserLocator {
    return this.append(roleStep(role, options));
  }
  getByText(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return this.append(textStep('getByText', text, options));
  }
  getByLabel(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return this.append(textStep('getByLabel', text, options));
  }
  getByPlaceholder(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return this.append(textStep('getByPlaceholder', text, options));
  }
  getByTestId(testId: string): BrowserLocator {
    return this.append({ kind: 'getByTestId', testId });
  }
  first(): BrowserLocator {
    return this.append({ kind: 'first' });
  }
  last(): BrowserLocator {
    return this.append({ kind: 'last' });
  }
  nth(index: number): BrowserLocator {
    if (
      !Number.isInteger(index) ||
      index < -MAX_NTH_INDEX ||
      index > MAX_NTH_INDEX
    )
      throw new TypeError(
        `nth index must be an integer between -${MAX_NTH_INDEX} and ${MAX_NTH_INDEX}`,
      );
    return this.append({ kind: 'nth', index });
  }
  filter(options: LocatorFilterOptions = {}): BrowserLocator {
    optionRecord(options, 'filter options');
    const step: Extract<LocatorStep, { kind: 'filter' }> = { kind: 'filter' };
    if (options.hasText !== undefined) step.hasText = matcher(options.hasText);
    if (options.hasNotText !== undefined)
      step.hasNotText = matcher(options.hasNotText);
    if (options.visible !== undefined) step.visible = options.visible;
    if (options.has !== undefined) {
      step.has = this.operandSteps(options.has, 'filter has');
    }
    if (options.hasNot !== undefined) {
      step.hasNot = this.operandSteps(options.hasNot, 'filter hasNot');
    }
    return this.append(step);
  }
  and(other: BrowserLocator): BrowserLocator {
    return this.append({ kind: 'and', steps: this.operandSteps(other, 'and') });
  }
  or(other: BrowserLocator): BrowserLocator {
    return this.append({ kind: 'or', steps: this.operandSteps(other, 'or') });
  }
  async all(): Promise<BrowserLocator[]> {
    // Each returned locator appends an nth step, so fail closed instead of
    // handing back locators that would only be rejected on first use.
    // 返す各ロケータには nth ステップが 1 つ追加されるので、最初に使った時点で拒否されるだけの
    // ロケータを返すのではなく、ここで安全側に倒して（fail closed）失敗させる。
    // 【補足】一致数を count() で数え、nth(0)〜nth(count-1) の Locator 配列を返す。
    if (this.steps.length >= MAX_LOCATOR_STEPS)
      throw new RangeError(
        `all() cannot extend a locator that already has ${MAX_LOCATOR_STEPS} steps; narrow the locator`,
      );
    const count = await this.count();
    if (count > MAX_NTH_INDEX + 1)
      throw new RangeError(
        `all() matched ${count} elements, more than nth() can address; narrow the locator`,
      );
    return Array.from({ length: count }, (_, index) => this.nth(index));
  }

  // 【補足】以降の操作メソッドはすべて { tabId, steps, ...追加引数 } を 'locator.*' コマンドとして送る。
  private args(extra: object = {}): Args {
    return { tabId: this.tabId, steps: this.steps, ...extra };
  }
  count(): Promise<number> {
    return this.context.call<number>('locator.count', this.args());
  }
  evaluate<
    Result extends JsonSerializable | void = JsonSerializable,
    Arg extends JsonSerializable = JsonSerializable,
  >(
    pageFunction:
      | string
      | ((element: Element, arg: Arg) => Result | Promise<Result>),
    arg?: Arg,
    options?: TimeoutOptions,
  ): Promise<JsonEvaluationResult<Result>> {
    return this.context.call<JsonEvaluationResult<Result>>(
      'locator.evaluate',
      this.args({
        script: locatorEvaluateScript(pageFunction, arg, 'one'),
        ...timeoutOptions(options),
      }),
    );
  }
  evaluateAll<
    Result extends JsonSerializable | void = JsonSerializable,
    Arg extends JsonSerializable = JsonSerializable,
  >(
    pageFunction:
      | string
      | ((elements: Element[], arg: Arg) => Result | Promise<Result>),
    arg?: Arg,
    options?: TimeoutOptions,
  ): Promise<JsonEvaluationResult<Result>> {
    return this.context.call<JsonEvaluationResult<Result>>(
      'locator.evaluateAll',
      this.args({
        script: locatorEvaluateScript(pageFunction, arg, 'all'),
        ...timeoutOptions(options),
      }),
    );
  }
  allTextContents(options?: TimeoutOptions): Promise<string[]> {
    return this.context.call<string[]>(
      'locator.allTextContents',
      this.args(timeoutOptions(options)),
    );
  }
  innerText(options?: TimeoutOptions): Promise<string> {
    return this.context.call<string>(
      'locator.innerText',
      this.args(timeoutOptions(options)),
    );
  }
  textContent(options?: TimeoutOptions): Promise<string | null> {
    return this.context.call<string | null>(
      'locator.textContent',
      this.args(timeoutOptions(options)),
    );
  }
  getAttribute(name: string, options?: TimeoutOptions): Promise<string | null> {
    return this.context.call<string | null>(
      'locator.getAttribute',
      this.args({ name, ...timeoutOptions(options) }),
    );
  }
  isEnabled(): Promise<boolean> {
    return this.context.call<boolean>('locator.isEnabled', this.args());
  }
  isVisible(): Promise<boolean> {
    return this.context.call<boolean>('locator.isVisible', this.args());
  }
  click(options?: LocatorClickOptions): Promise<void> {
    return this.context.call<void>(
      'locator.click',
      this.args(clickOptions(options)),
    );
  }
  dblclick(options?: LocatorClickOptions): Promise<void> {
    return this.context.call<void>(
      'locator.dblclick',
      this.args(clickOptions(options)),
    );
  }
  downloadMedia(options: TimeoutOptions = {}): Promise<void> {
    return this.context.call<void>(
      'locator.downloadMedia',
      this.args(timeoutOptions(options)),
    );
  }
  fill(value: string, options?: TimeoutOptions): Promise<void> {
    return this.context.call<void>(
      'locator.fill',
      this.args({ value, ...timeoutOptions(options) }),
    );
  }
  type(value: string, options?: TimeoutOptions): Promise<void> {
    return this.context.call<void>(
      'locator.type',
      this.args({ value, ...timeoutOptions(options) }),
    );
  }
  press(value: string, options?: TimeoutOptions): Promise<void> {
    return this.context.call<void>(
      'locator.press',
      this.args({ value, ...timeoutOptions(options) }),
    );
  }
  selectOption(
    value: BrowserSelectOption | readonly BrowserSelectOption[],
    options?: TimeoutOptions,
  ): Promise<void> {
    return this.context.call<void>(
      'locator.selectOption',
      this.args({ value, ...timeoutOptions(options) }),
    );
  }
  check(options?: LocatorCheckOptions): Promise<void> {
    return this.context.call<void>(
      'locator.check',
      this.args(actionOptions(options)),
    );
  }
  uncheck(options?: LocatorCheckOptions): Promise<void> {
    return this.context.call<void>(
      'locator.uncheck',
      this.args(actionOptions(options)),
    );
  }
  setChecked(checked: boolean, options?: LocatorCheckOptions): Promise<void> {
    return this.context.call<void>(
      'locator.setChecked',
      this.args({ checked, ...actionOptions(options) }),
    );
  }
  waitFor(options: LocatorWaitOptions): Promise<void> {
    return this.context.call<void>(
      'locator.waitFor',
      this.args({
        state: options.state,
        ...timeoutOptions(options),
      }),
    );
  }
  toJSON(): Args {
    return { type: 'Locator', tabId: this.tabId, steps: this.steps.length };
  }
}

// Scopes locators to an iframe's document: the steps before the frame step
// identify the <iframe>; steps after it run inside that frame.
// ロケータの対象を iframe の文書に限定する。frame ステップより前のステップが <iframe> 要素を特定し、
// それより後のステップはそのフレームの内部で実行される。
export class FrameLocatorProxy implements BrowserFrameLocator {
  declare readonly tabId: string;
  declare readonly steps: readonly LocatorStep[];
  declare private readonly context: BrowserSdkContext;

  constructor(
    context: BrowserSdkContext,
    tabId: string,
    steps: readonly LocatorStep[],
  ) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'tabId', { value: tabId, enumerable: false });
    Object.defineProperty(this, 'steps', {
      value: Object.freeze(steps.map((step) => Object.freeze({ ...step }))),
      enumerable: false,
    });
  }
  private inner(step: LocatorStep): LocatorProxy {
    return new LocatorProxy(this.context, this.tabId, [...this.steps, step]);
  }
  locator(selector: string): BrowserLocator {
    return this.inner({ kind: 'locator', selector });
  }
  getByRole(role: string, options?: LocatorRoleOptions): BrowserLocator {
    return this.inner(roleStep(role, options));
  }
  getByText(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return this.inner(textStep('getByText', text, options));
  }
  getByLabel(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return this.inner(textStep('getByLabel', text, options));
  }
  getByPlaceholder(
    text: string | RegExp,
    options?: LocatorTextOptions,
  ): BrowserLocator {
    return this.inner(textStep('getByPlaceholder', text, options));
  }
  getByTestId(testId: string): BrowserLocator {
    return this.inner({ kind: 'getByTestId', testId });
  }
  frameLocator(selector: string): BrowserFrameLocator {
    return new FrameLocatorProxy(this.context, this.tabId, [
      ...this.steps,
      frameStep(selector),
    ]);
  }
  toJSON(): Args {
    return {
      type: 'FrameLocator',
      tabId: this.tabId,
      steps: this.steps.length,
    };
  }
}
