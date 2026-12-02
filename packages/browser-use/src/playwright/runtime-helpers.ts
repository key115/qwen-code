/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Playwright ランタイム各所で使う小さな共通関数群。
// - ブリッジ応答の正規化: providerTabs / providerTab / orderOpenTabs
// - 引数の取り出し・変換: stringArg / numberArg / timeoutArg / clickOptions / modifiers など
// - キー入力の安全な実行: withModifiers / pressKeyChord / releaseChordKeys
// - その他: JPEG 寸法の読み取り、タイムアウト付き Promise、ログのリングバッファ等
// 利用側: playwright-runtime.ts、playwright-session.ts、input-operations.ts、locator-operations.ts、
// screenshot.ts など。状態を持たない純粋関数が中心。
import type { Buffer } from 'node:buffer';
import { clearTimeout, setTimeout } from 'node:timers';

import type { Page } from 'playwright-core';

import { BrowserRuntimeError } from '../core/errors.js';
import type {
  DispatchResult,
  LocatorMatcher,
  LogEntry,
} from '../core/primitives.js';
import type { Args, ProviderTab } from './runtime-state.js';

const DEFAULT_TIMEOUT_MS = 30_000;
// The claimTab schema caps title and url at this length; clamping once here
// gives the discovery record and the object handed to the model the same
// string, so the documented openTabs() -> claimTab() round trip survives a
// tab whose URL is longer.
//
// 日本語
// claimTab のスキーマはタイトルと URL をこの長さで上限設定している。ここで一度だけ切り詰めて
// おくことで、発見時の記録とモデルに渡すオブジェクトが同じ文字列になり、URL がそれより長い
// タブでも、ドキュメントに記載した openTabs() → claimTab() の往復が成立し続ける。
const MAX_TAB_TEXT_LENGTH = 20_000;

type KeyboardModifier = 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift';
type MouseButton = 'left' | 'middle' | 'right';

// 【補足】Chrome 拡張機能（ブリッジ）から返された信頼できない値を ProviderTab に正規化する。
// 型が想定外なら OPERATION_FAILED。任意フィールドは型が合うときだけ含める
// （`...(cond ? { k: v } : {})` はスプレッド構文で条件付きにプロパティを追加する定石）。
export function providerTabs(value: unknown): ProviderTab[] {
  if (!Array.isArray(value))
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      'Chrome extension returned an invalid tab list',
    );
  return value.map(providerTab);
}

export function providerTab(value: unknown): ProviderTab {
  const tab = record(value);
  if (typeof tab.providerTabId !== 'number')
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      'Chrome extension returned an invalid tab',
    );
  return {
    providerTabId: tab.providerTabId,
    title:
      typeof tab.title === 'string'
        ? tab.title.slice(0, MAX_TAB_TEXT_LENGTH)
        : null,
    url:
      typeof tab.url === 'string'
        ? tab.url.slice(0, MAX_TAB_TEXT_LENGTH)
        : null,
    ...(typeof tab.active === 'boolean' ? { active: tab.active } : {}),
    ...(typeof tab.lastOpened === 'string'
      ? { lastOpened: tab.lastOpened }
      : {}),
    ...(typeof tab.tabGroup === 'string' ? { tabGroup: tab.tabGroup } : {}),
    ...(typeof tab.derivedFromProviderTabId === 'number'
      ? { derivedFromProviderTabId: tab.derivedFromProviderTabId }
      : {}),
  };
}

// The model-facing contract promises an http(s)-only listing ordered by
// lastOpened descending; establish that here rather than in prose. An entry
// without a parseable lastOpened sorts last, and ties keep the relay's order.
//
// 日本語
// モデル向けの契約では「http(s) のタブのみを lastOpened の降順で並べる」と約束しているので、
// それを説明文ではなくここ（コード）で保証する。解析できる lastOpened を持たない項目は末尾に
// 並び、同値の場合は中継元（ブリッジ）の順序を保つ（Array.prototype.sort は安定ソート）。
// 【補足】url が null のタブは除外しない点に注意（URL 不明でも一覧に残す）。
export function orderOpenTabs(tabs: readonly ProviderTab[]): ProviderTab[] {
  const opened = (tab: ProviderTab): number => {
    const time =
      tab.lastOpened === undefined ? NaN : Date.parse(tab.lastOpened);
    return Number.isNaN(time) ? -Infinity : time;
  };
  return tabs
    .filter((tab) => tab.url === null || /^https?:/.test(tab.url))
    .sort((left, right) => {
      const a = opened(left);
      const b = opened(right);
      return a === b ? 0 : a > b ? -1 : 1;
    });
}

// 【補足】JSON 形式のマッチャー（{ regex, flags }）を Playwright が受け取る RegExp に戻す。
// 不正な正規表現は INVALID_ARGUMENT とする。
export function matcher(value: LocatorMatcher): string | RegExp {
  if (typeof value === 'string') return value;
  try {
    return new RegExp(value.regex, value.flags ?? '');
  } catch (error) {
    throw new BrowserRuntimeError(
      'INVALID_ARGUMENT',
      `Invalid locator regex: ${(error as Error).message}`,
    );
  }
}

// 【補足】ナビゲーション系の Playwright オプションを組み立てる。waitUntil の既定は 'load'。
// 以下の timeoutArg / clickOptions 等も含め、未指定時は DEFAULT_TIMEOUT_MS（30 秒）を使う。
export function navigationOptions(args: Args): {
  timeout: number;
  waitUntil: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
} {
  return {
    timeout: timeoutArg(args),
    waitUntil:
      args.waitUntil === 'commit' ||
      args.waitUntil === 'domcontentloaded' ||
      args.waitUntil === 'networkidle'
        ? args.waitUntil
        : 'load',
  };
}

export function loadState(
  value: unknown,
): 'domcontentloaded' | 'load' | 'networkidle' {
  return value === 'domcontentloaded' || value === 'networkidle'
    ? value
    : 'load';
}

export function timeoutArg(args: Args, fallback = DEFAULT_TIMEOUT_MS): number {
  return typeof args.timeoutMs === 'number' ? args.timeoutMs : fallback;
}

export function timeoutOption(args: Args): { timeout: number } {
  return { timeout: timeoutArg(args) };
}

export function clickOptions(
  args: Args,
  fallback = DEFAULT_TIMEOUT_MS,
): {
  timeout: number;
  button: MouseButton;
  modifiers: KeyboardModifier[];
  force?: boolean;
} {
  return {
    timeout: timeoutArg(args, fallback),
    button: mouseButton(args.button),
    modifiers: modifiers(args.modifiers),
    ...(args.force === true ? { force: true } : {}),
  };
}

// 【補足】cua の数値ボタン（1/2/3）と locator の名前（'left' 等）の両方を Playwright の
// ボタン名に変換する。4/5（戻る/進む）は Playwright 非対応なのでここではエラー
// （cua.click では input-operations.ts が事前に CDP 経由へ振り分けている）。
export function mouseButton(value: unknown): MouseButton {
  switch (value) {
    case undefined:
    case 1:
    case 'left':
      return 'left';
    case 2:
    case 'middle':
      return 'middle';
    case 3:
    case 'right':
      return 'right';
    default:
      throw new BrowserRuntimeError(
        'INVALID_ARGUMENT',
        'Playwright supports left, middle and right mouse buttons',
      );
  }
}

// 【補足】修飾キー名を正規化する。空白・_・- を除いて小文字化し、別名（option→Alt,
// ctrl→Control, command/cmd→Meta など）を Playwright のキー名にそろえる。
export function modifiers(value: unknown): KeyboardModifier[] {
  if (value === undefined) return [];
  const values = stringArray(value);
  return values.map((item) => {
    const normalized = item.replace(/[\s_-]/g, '').toLowerCase();
    if (normalized === 'alt' || normalized === 'option') return 'Alt';
    if (normalized === 'control' || normalized === 'ctrl') return 'Control';
    if (
      normalized === 'meta' ||
      normalized === 'command' ||
      normalized === 'cmd'
    )
      return 'Meta';
    if (normalized === 'shift') return 'Shift';
    if (normalized === 'controlormeta' || normalized === 'ctrlormeta')
      return 'ControlOrMeta';
    throw new BrowserRuntimeError(
      'INVALID_ARGUMENT',
      `Unsupported modifier key: ${item}`,
    );
  });
}

// 【補足】修飾キーを順に押し下げた状態で action を実行し、最後に必ず逆順で離す。
// pressed には実際に押そうとしたキーだけを記録するので、途中で失敗しても押したぶんだけ離せる。
export async function withModifiers(
  page: Page,
  value: unknown,
  action: () => Promise<void>,
): Promise<void> {
  const keys = modifiers(value);
  const pressed: string[] = [];
  try {
    for (const key of keys) {
      pressed.push(key);
      await page.keyboard.down(key);
    }
    await action();
  } finally {
    // A failed release must not rewrite a completed action into a failure;
    // the action's own rejection propagates through this finally on its own.
    // キーの解放に失敗しても、完了した操作を失敗扱いに書き換えてはならない（そのため
    // allSettled で失敗を無視する）。action 自体の reject は、この finally を通ってそのまま伝わる。
    await Promise.allSettled(
      pressed.reverse().map((key) => page.keyboard.up(key)),
    );
  }
}

// 【補足】キー配列（例: ["Control", "a"]）を "Control+a" に連結して Playwright の
// keyboard.press で押す。失敗時は押されたままのキーを解放してから例外を再送出する。
export async function pressKeyChord(page: Page, value: unknown): Promise<void> {
  const keys = stringArray(value);
  const chord = keys.join('+');
  try {
    await page.keyboard.press(chord);
  } catch (error) {
    await releaseChordKeys(page, chordTokens(chord));
    throw error;
  }
}

// Playwright's Keyboard.press splits the chord itself: '+' separates only
// after a non-empty token, so a standalone '+' is a literal key. The derived
// tokens are the keys it actually holds, so the recovery must release these
// rather than the caller's array elements.
//
// 日本語
// Playwright の Keyboard.press はコード（chord）文字列を自分で分割する。'+' は空でないトークンの
// 後でのみ区切りとして扱われるため、単独の '+' はリテラルのキーになる。ここで導出したトークンが
// 実際に押されているキーなので、回復処理は呼び出し側の配列要素ではなくこれらを解放する必要がある。
// 【補足】例: "Control++" → ["Control", "+"]、"+" → ["+"]。
export function chordTokens(chord: string): string[] {
  const tokens: string[] = [];
  let building = '';
  for (const char of chord) {
    if (char === '+' && building !== '') {
      tokens.push(building);
      building = '';
    } else {
      building += char;
    }
  }
  tokens.push(building);
  return tokens;
}

// Playwright presses chord tokens left to right and never releases them when
// a later token is rejected; release the chord's own tokens so the tab is
// not left with a key physically held.
// Playwright はコードのトークンを左から順に押し、後続のトークンが拒否されても押したキーを
// 離さない。タブにキーが押しっぱなしで残らないよう、そのコード自身のトークンを（逆順に）解放する。
export async function releaseChordKeys(
  page: Page,
  chord: readonly string[],
): Promise<void> {
  await Promise.allSettled(
    [...chord].reverse().map((key) => page.keyboard.up(key)),
  );
}

// 【補足】selectOption の引数（文字列 / 記述子オブジェクト / それらの配列）を Playwright の
// 形式に変換する。配列に記述子が 1 つでも混ざれば、文字列要素を { value } に揃える。
export function selectOptions(
  value: unknown,
):
  | string
  | string[]
  | { value?: string; label?: string; index?: number }
  | Array<{ value?: string; label?: string; index?: number }> {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const mapped = value.map((item) =>
      typeof item === 'string' ? item : selectOptionRecord(item),
    );
    // Playwright accepts an all-string or all-descriptor array, never mixed.
    // Playwright が受け付けるのは全要素が文字列か全要素が記述子の配列で、混在は不可。
    if (mapped.some((item) => typeof item !== 'string'))
      return mapped.map((item) =>
        typeof item === 'string' ? { value: item } : item,
      );
    return mapped as string[];
  }
  return selectOptionRecord(value);
}

export function selectOptionRecord(value: unknown): {
  value?: string;
  label?: string;
  index?: number;
} {
  const item = record(value);
  return {
    ...(typeof item.value === 'string' ? { value: item.value } : {}),
    ...(typeof item.label === 'string' ? { label: item.label } : {}),
    ...(typeof item.index === 'number' ? { index: item.index } : {}),
  };
}

export function consoleLevel(value: string): LogEntry['level'] {
  // Playwright reports console.warn as 'warning'; the contract stores 'warn'.
  // Playwright は console.warn を 'warning' と報告するが、契約（LogEntry）では 'warn' として保存する。
  if (value === 'warning') return 'warn';
  if (
    value === 'debug' ||
    value === 'info' ||
    value === 'warn' ||
    value === 'error'
  )
    return value;
  return 'log';
}

// 【補足】`value is {...}` はユーザー定義の型ガード。true を返した分岐では、TypeScript が
// value をその型として扱う（Java の instanceof 後のキャスト不要化に近い）。
export function isClip(value: unknown): value is {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const clip = record(value);
  return (
    typeof clip.x === 'number' &&
    typeof clip.y === 'number' &&
    typeof clip.width === 'number' &&
    typeof clip.height === 'number'
  );
}

// 【補足】JPEG のバイト列を直接解析して画像の幅と高さを得る（画像ライブラリ不要）。
// 手順: SOI マーカー（0xFFD8）を確認 → 各セグメント（0xFF + マーカー + 2 バイト長）を順に
// 読み飛ばし → SOF0/1/2（0xC0〜0xC2）セグメントの高さ（offset+5）と幅（offset+7）を返す。
// SOS（0xDA）/ EOI（0xD9）に達したり長さが不正なら打ち切り、OPERATION_FAILED を投げる。
export function jpegDimensions(buffer: Buffer): {
  width: number;
  height: number;
} {
  if (buffer.length >= 4 && buffer.readUInt16BE(0) === 0xffd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length && buffer[offset] === 0xff) {
      const marker = buffer[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xda || marker === 0xd9) break;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > buffer.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (length < 8) break;
        return {
          width: buffer.readUInt16BE(offset + 7),
          height: buffer.readUInt16BE(offset + 5),
        };
      }
      offset += 2 + length;
    }
  }
  throw new BrowserRuntimeError(
    'OPERATION_FAILED',
    'Chrome returned an invalid JPEG screenshot',
  );
}

export function staleTabError(): BrowserRuntimeError {
  return new BrowserRuntimeError(
    'STALE_TAB',
    'The Chrome tab is closed or stale; claim a tab again to continue',
  );
}

export function isoTimestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return new Date(value).toISOString();
  throw new BrowserRuntimeError(
    'INVALID_ARGUMENT',
    'Expected an ISO date string',
  );
}

// 【補足】検証済み引数から型付きで値を取り出すヘルパー群（型が違えば INVALID_ARGUMENT）。
// record() は object 以外を空オブジェクトとして扱い、プロパティ参照で落ちないようにする。
export function stringArg(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== 'string')
    throw new BrowserRuntimeError(
      'INVALID_ARGUMENT',
      `Missing string argument: ${name}`,
    );
  return value;
}

export function numberArg(args: Args, name: string): number {
  const value = args[name];
  if (typeof value !== 'number')
    throw new BrowserRuntimeError(
      'INVALID_ARGUMENT',
      `Missing number argument: ${name}`,
    );
  return value;
}

export function stringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    throw new BrowserRuntimeError(
      'INVALID_ARGUMENT',
      'Expected a string array',
    );
  return value;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

// 【補足】上限付きの追加。上限（既定 1000）を超えたら古い要素を先頭から捨てる
// （コンソールログなどがメモリを無制限に消費しないようにする）。
export function pushBounded<T>(array: T[], value: T, limit = 1_000): void {
  array.push(value);
  if (array.length > limit) array.splice(0, array.length - limit);
}

// 【補足】任意の値を JSON 往復（stringify → parse）させて、JSON として表現可能な値
// （DispatchResult）にする。undefined は null に、循環参照などは OPERATION_FAILED にする。
export function jsonResult(value: unknown): DispatchResult {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as DispatchResult;
  } catch {
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      'Browser evaluation returned a non-serializable value',
    );
  }
}

// 【補足】Promise.race で「元の Promise」と「timeout ミリ秒後に reject する Promise」を競わせ、
// 先に決着した方を採用する。finally でタイマーを必ず解除し、イベントループに残さない。
// 注意: 元の Promise 自体は中断されない（結果が無視されるだけ）。
export async function withTimeout<T>(
  promise: Promise<T>,
  timeout: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new BrowserRuntimeError(
                'OPERATION_TIMEOUT',
                `Operation timed out after ${timeout}ms`,
              ),
            ),
          timeout,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// page.title() accepts no timeout and never settles while the page has no
// main-world execution context (a discarded tab or a dead renderer), so an
// unbounded read wedges the caller — and, during registration, session stop.
//
// 日本語
// page.title() はタイムアウトを受け付けず、ページにメインワールドの実行コンテキストがない間
// （破棄されたタブや死んだレンダラー）は決して決着しない。そのため上限なしで読むと呼び出し側が
// 固まり、登録処理中であればセッションの停止まで固まってしまう。
const TITLE_TIMEOUT_MS = 5_000;

export async function pageTitle(page: Page): Promise<string> {
  return await withTimeout(page.title(), TITLE_TIMEOUT_MS);
}
