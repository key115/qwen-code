/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  QuickJSContext,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import {
  DOWNLOAD_TYPES,
  MAX_COPY_BYTES,
  MAX_DOWNLOAD_BYTES,
  MAX_FILENAME_LENGTH,
  MAX_STATE_BYTES,
} from './runtime-contract.js';
import type {
  InputValues,
  UiEffect,
  UiEvent,
  UiPatch,
} from './runtime-contract.js';

// 【補足】このファイルの役割: モデルが生成した JavaScript を QuickJS（C 製 JS エンジンを WASM 化したもの）の中で
// 安全に実行するランタイム UiRuntime と、その中に注入する `ui` API（BRIDGE）を定義する。
// 使われる場所は 2 つ:
//   - ブラウザ: worker.ts（Web Worker 内）が UiRuntime を作り、初期化とイベント処理を行う
//   - サーバー: ../check.ts の checkDocument() が表示前の試し実行に使う
// 安全のための主な仕掛け:
//   1. メモリ 32 MiB・スタック 256 KiB・1 ラウンド 250 ms の実行時間制限（割り込みハンドラーで強制停止）
//   2. 生成コードには `ui` オブジェクトだけを渡し、ホスト側の関数や可変状態は見せない（BRIDGE のクロージャー内に隠す）
//   3. 出力（パッチ・状態・エフェクト）は BRIDGE 内で JSON 文字列として組み立て、件数・サイズ上限を厳密に確認する
//   4. 生成コードが JSON.parse や Object.prototype などの組み込みを書き換えても影響しないよう、
//      生成コードの実行前に必要な組み込み関数を BRIDGE / DESCRIBE 内のローカル定数に退避しておく
// 「ラウンド（round）」= 初期化 1 回、またはイベント 1 件の処理。1 ラウンドの結果がまとめて画面に適用される。

// 【補足】MAX_BATCH_SIZE は 1 ラウンドのパッチ JSON・入力スナップショット JSON の文字数/バイト数上限、
// MAX_INPUT_VALUE は入力値 1 つの最大文字数、VALID_ID は要素 ID の規則（surface.ts / check.ts と同じ）。
const MAX_BATCH_SIZE = 16_000;
const MAX_INPUT_VALUE = 2048;
const VALID_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

// This closure never exports its dispatcher or mutable state to generated code.
// Serialize primitive strings directly: guest toJSON hooks must not reach host data.
//
// 日本語
// このクロージャー（即時実行関数）は、ディスパッチャー関数や可変状態を生成コードに一切公開しない。
// プリミティブな文字列は直接シリアライズする。ゲスト（生成コード）の toJSON フックがホスト側データに触れてはならないため。
// 【補足】BRIDGE は QuickJS 内で評価される JavaScript ソース「文字列」（テンプレートリテラル）。
// ${...} の部分には、このモジュールの読み込み時に TypeScript 側の定数が埋め込まれる（上限値を両側で一致させるため）。
// 評価結果は function(command, payload) で、UiRuntime.call() から次のコマンドで呼ばれる:
//   - 'inputs': 現在の入力スナップショット（JSON）を受け取り、ui.input() が返す値を差し替える
//   - 'state' : 保存状態（JSON）を復元する（初期化時のみ）
//   - 'event' : ui.on で登録されたハンドラーを呼ぶ。ハンドラーがあれば true、無ければ false を返す
//               click のときだけ clicking = true になり、ui.copy / ui.download が許可される
//   - それ以外（'flush'）: このラウンドで溜まったパッチ・状態・エフェクトを JSON 文字列にまとめて返し、バッファをリセットする
// 生成コードから見えるのは globalThis.ui（freeze 済み・再定義不可）だけ。
// 文字列内の英語コメント（"True only while a click handler..." = クリックハンドラーとそのマイクロタスクの実行中だけ true、
// "Read only data properties..." = データプロパティだけを読み、コピーには toJSON フックを継承させない）は
// QuickJS に渡るソースの一部なので、ここで訳を示す。
// ui.state.set の stateCopy() は、プレーンなオブジェクト/配列/有限数/文字列/真偽値/null だけを再帰コピーし、
// getter・シンボルキー・独自プロトタイプ（クラスのインスタンス等）を拒否する。循環参照は WeakMap で同じコピーを再利用する。
// patch() の 1 ラウンド上限は 64 件、合計 16,000 文字/バイト。違反すると failed = true になり、以後の ui 操作もすべて失敗する。
const BRIDGE = `(() => {
  'use strict';
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const create = Object.create;
  const freeze = Object.freeze;
  const objectPrototype = Object.prototype;
  const getPrototypeOf = Object.getPrototypeOf;
  const setPrototypeOf = Object.setPrototypeOf;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const ownKeys = Reflect.ownKeys;
  const isArray = Array.isArray;
  const isFinite = Number.isFinite;
  const WeakMapType = WeakMap;
  const mapGet = WeakMap.prototype.get;
  const mapSet = WeakMap.prototype.set;
  const apply = Reflect.apply;
  const charCodeAt = String.prototype.charCodeAt;
  const indexOf = Array.prototype.indexOf;
  const join = Array.prototype.join;
  const hasOwn = Object.prototype.hasOwnProperty;
  const ErrorType = Error;
  const TypeErrorType = TypeError;
  const RangeErrorType = RangeError;
  const then = Promise.prototype.then;
  const resolve = Promise.resolve;
  const PromiseType = Promise;
  const handlers = create(null);
  let registrations = 0;
  let inputs = create(null);
  let output = '[';
  let outputBytes = 2;
  let count = 0;
  let failed = false;
  let state = 'null';
  let stateSet = false;
  // True only while a click handler and its microtasks run.
  let clicking = false;
  let effect = '';
  const downloadTypes = parse(${JSON.stringify(JSON.stringify(Object.keys(DOWNLOAD_TYPES)))});
  function fail() {
    failed = true;
    throw new ErrorType('Invalid UI operation or output limit exceeded.');
  }
  function codeAt(value, index) {
    return apply(charCodeAt, value, [index]);
  }
  function validId(id) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
    for (let i = 0; i < id.length; i++) {
      const code = codeAt(id, i);
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) continue;
      if (i > 0 && ((code >= 48 && code <= 57) || code === 45 || code === 95)) continue;
      return false;
    }
    return true;
  }
  function byteLength(value) {
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
      const code = codeAt(value, i);
      if (code < 128) bytes++;
      else if (code < 2048) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length &&
          codeAt(value, i + 1) >= 0xdc00 && codeAt(value, i + 1) <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }
  function patch(kind, id, value) {
    if (failed || !validId(id) || typeof value !== 'string' ||
        value.length > ${MAX_BATCH_SIZE} || count >= 64 ||
        (kind === 'value' && value.length > ${MAX_INPUT_VALUE})) fail();
    const entry = (count ? ',' : '') + '{"kind":' + stringify(kind) +
      ',"id":' + stringify(id) + ',"value":' + stringify(value) + '}';
    const bytes = byteLength(entry);
    if (output.length + entry.length + 1 > ${MAX_BATCH_SIZE} ||
        outputBytes + bytes > ${MAX_BATCH_SIZE}) fail();
    output += entry;
    outputBytes += bytes;
    count++;
  }
  const ui = create(null);
  ui.on = function(id, type, handler) {
    if (failed || !validId(id) ||
        (type !== 'input' && type !== 'change' && type !== 'click') ||
        typeof handler !== 'function') fail();
    const key = id + ':' + type;
    if (!handlers[key] && ++registrations > 192) fail();
    handlers[key] = handler;
  };
  ui.input = function(id) {
    if (failed || !validId(id)) fail();
    const input = inputs[id];
    return freeze({value: input ? input.value : '', checked: input ? input.checked : false});
  };
  ui.text = function(id, value) { patch('text', id, value); };
  ui.html = function(id, value) { patch('html', id, value); };
  ui.value = function(id, value) {
    patch('value', id, value);
    if (inputs[id]) inputs[id].value = value;
    else inputs[id] = {value: value, checked: false};
  };
  function stateCopy(value, seen) {
    if (value === null || typeof value === 'string' ||
        typeof value === 'boolean' || isFinite(value)) return value;
    if (typeof value !== 'object') throw new TypeErrorType(stateValueError);
    const previous = apply(mapGet, seen, [value]);
    if (previous) return previous;

    const array = isArray(value);
    const proto = getPrototypeOf(value);
    if (!array && proto !== objectPrototype && proto !== null)
      throw new TypeErrorType(stateValueError);
    const names = ownKeys(value);
    const length = array ? getOwnPropertyDescriptor(value, 'length').value : names.length;
    if (array && names.length !== length + 1)
      throw new TypeErrorType(stateValueError);

    // Read only data properties and give the copy no inherited toJSON hooks.
    const copy = array ? setPrototypeOf([], null) : create(null);
    apply(mapSet, seen, [value, copy]);
    for (let i = 0; i < length; i++) {
      const key = array ? i : names[i];
      const field = getOwnPropertyDescriptor(value, key);
      if (typeof key === 'symbol' || !field?.enumerable ||
          !apply(hasOwn, field, ['value'])) throw new TypeErrorType(stateValueError);
      copy[key] = stateCopy(field.value, seen);
    }
    return copy;
  }
  const stateValueError = 'ui.state.set needs a JSON value.';
  const uiState = create(null);
  uiState.get = function() {
    if (failed) fail();
    return parse(state);
  };
  uiState.set = function(value) {
    if (failed) fail();
    const json = stringify(stateCopy(value, new WeakMapType()));
    if (byteLength(json) > ${MAX_STATE_BYTES})
      throw new RangeErrorType('ui.state.set value exceeds 16 KiB.');
    state = json;
    stateSet = true;
  };
  ui.state = freeze(uiState);
  function claimEffect(name) {
    if (failed) fail();
    if (!clicking)
      throw new ErrorType(name + ' can only be called while handling a click.');
    if (effect) throw new ErrorType('A click can copy or download only once.');
  }
  function effectText(name, text, limit, label) {
    if (typeof text !== 'string' || text.length === 0)
      throw new TypeErrorType(name + ' needs non-empty text.');
    if (byteLength(text) > limit)
      throw new RangeErrorType(name + ' text exceeds ' + label + '.');
  }
  ui.copy = function(text) {
    claimEffect('ui.copy');
    effectText('ui.copy', text, ${MAX_COPY_BYTES}, '16 KiB');
    effect = '{"kind":"copy","text":' + stringify(text) + '}';
  };
  ui.download = function(filename, mimeType, text) {
    claimEffect('ui.download');
    if (typeof filename !== 'string' || filename.length === 0)
      throw new TypeErrorType('ui.download needs a file name.');
    if (filename.length > ${MAX_FILENAME_LENGTH})
      throw new RangeErrorType('ui.download file name exceeds ${MAX_FILENAME_LENGTH} characters.');
    if (typeof mimeType !== 'string' || apply(indexOf, downloadTypes, [mimeType]) < 0)
      throw new TypeErrorType('ui.download supports ' + apply(join, downloadTypes, [', ']) + '.');
    effectText('ui.download', text, ${MAX_DOWNLOAD_BYTES}, '64 KiB');
    effect = '{"kind":"download","filename":' + stringify(filename) +
      ',"mimeType":' + stringify(mimeType) + ',"text":' + stringify(text) + '}';
  };
  Object.defineProperty(globalThis, 'ui', {value: freeze(ui)});
  return function(command, payload) {
    if (failed) fail();
    if (command === 'inputs') {
      const parsed = parse(payload);
      inputs = create(null);
      for (const id in parsed) {
        if (apply(hasOwn, parsed, [id])) inputs[id] = parsed[id];
      }
    } else if (command === 'state') {
      parse(payload);
      state = payload;
    } else if (command === 'event') {
      const event = parse(payload);
      clicking = event.type === 'click';
      const handler = handlers[event.id + ':' + event.type];
      if (handler) {
        const result = handler(freeze(event));
        if (result !== undefined) {
          apply(then, apply(resolve, PromiseType, [result]), [undefined, fail]);
        }
        return true;
      }
      return false;
    } else {
      const result = '{"patches":' + output + ']' +
        (stateSet ? ',"state":' + stringify(state) : '') +
        (effect ? ',"effect":' + effect : '') + '}';
      output = '[';
      outputBytes = 2;
      count = 0;
      stateSet = false;
      clicking = false;
      effect = '';
      return result;
    }
  };
})()`;

// Reads a native error's own data properties without invoking guest getters or
// toString hooks; anything else describes as ''. Evaluated before generated
// code runs, so later changes to globals cannot reach these references.
//
// 日本語
// ネイティブエラー（Error や TypeError など）の自身のデータプロパティを、ゲストの getter や toString フックを
// 起動せずに読み取る。それ以外の値は '' として扱う。生成コードの実行前に評価するので、
// 後からグローバルが書き換えられてもここで保持した参照には影響しない。
// 【補足】返す文字列は "name\nmessage\nstack\nlineNumber" の 4 行形式で、下の formatScriptError() が解釈する。
// 生成コードが投げた例外をモデル向けの分かりやすいエラー文（行番号付き）にするために使う。
const DESCRIBE = `(() => {
  'use strict';
  const getPrototypeOf = Object.getPrototypeOf;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const natives = [Error.prototype, EvalError.prototype, RangeError.prototype,
    ReferenceError.prototype, SyntaxError.prototype, TypeError.prototype,
    URIError.prototype];
  function isNative(prototype) {
    for (let i = 0; i < natives.length; i++) if (natives[i] === prototype) return true;
    return false;
  }
  function data(object, key) {
    let current = object;
    for (let depth = 0; current !== null && depth < 8; depth++) {
      const descriptor = getOwnPropertyDescriptor(current, key);
      if (descriptor) return typeof descriptor.value === 'string' ? descriptor.value : '';
      if (isNative(current)) return '';
      current = getPrototypeOf(current);
    }
    return '';
  }
  return function (error) {
    if (error === null || typeof error !== 'object') return '';
    let current = getPrototypeOf(error);
    let native = false;
    for (let depth = 0; current !== null && depth < 8; depth++) {
      if (isNative(current)) { native = true; break; }
      current = getPrototypeOf(current);
    }
    if (!native) return '';
    const line = getOwnPropertyDescriptor(error, 'lineNumber');
    return data(error, 'name').slice(0, 40) + '\\n' +
      data(error, 'message').slice(0, 300) + '\\n' +
      data(error, 'stack').slice(0, 300) + '\\n' +
      (line && typeof line.value === 'number' ? String(line.value) : '');
  };
})()`;

const RUNTIME_LIMIT =
  'Generated JavaScript failed or exceeded a runtime limit.';
const SOURCE_NAME = 'generated-ui.js';
const SCRIPT_ERRORS = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
]);

/**
 * Formats an error description from DESCRIBE. Only ordinary script errors are
 * named; QuickJS InternalError (stack or memory exhaustion) and thrown
 * non-errors keep the generic runtime-limit message.
 *
 * 日本語
 * DESCRIBE が返したエラー記述を整形する。通常のスクリプトエラーだけを名前付きで表示し、
 * QuickJS の InternalError（スタックやメモリの枯渇）や、Error 以外の値が throw された場合は
 * 汎用の「実行時制限」メッセージのまま（undefined を返す）にする。
 * 【補足】例: "TypeError\nx is not a function\n    at <anonymous> (generated-ui.js:12:5)\n" →
 *   "Script error: TypeError: x is not a function (line 12, column 5)."
 * メッセージ中の制御文字・連続空白は 1 つの空白にまとめ、160 文字で切り詰め、末尾の句点は落とす。
 */
export function formatScriptError(description: string): string | undefined {
  const [name = '', message = '', stack = '', line = ''] =
    description.split('\n');
  if (!SCRIPT_ERRORS.has(name)) return undefined;
  const location = /generated-ui\.js:(\d+)(?::(\d+))?/.exec(stack);
  const lineNumber = location?.[1] ?? (/^\d+$/.test(line) ? line : undefined);
  const where = lineNumber
    ? ` (line ${lineNumber}${location?.[2] ? `, column ${location[2]}` : ''})`
    : '';
  let detail = message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  if (detail.length > 160) detail = `${detail.slice(0, 159)}…`;
  detail = detail.replace(/[.。]+$/u, '');
  const label = name === 'Error' ? detail || name : `${name}: ${detail}`;
  return `Script error: ${label.replace(/: $/, '')}${where}.`;
}

// 【補足】QuickJS に渡す前に入力スナップショットを検証して JSON にする（最大 64 個・ID 規則・値の長さ・型・合計サイズ）。
// 不正なら例外となり、そのラウンドは失敗（ランタイムは破棄）する。
function serializeInputs(inputs: InputValues): string {
  if (
    !inputs ||
    typeof inputs !== 'object' ||
    Object.keys(inputs).length > 64
  ) {
    throw new Error('Too many UI inputs.');
  }
  for (const [id, input] of Object.entries(inputs)) {
    if (
      !VALID_ID.test(id) ||
      !input ||
      typeof input.value !== 'string' ||
      input.value.length > MAX_INPUT_VALUE ||
      typeof input.checked !== 'boolean'
    ) {
      throw new Error('Invalid UI input.');
    }
  }
  const json = JSON.stringify(inputs);
  if (
    json.length > MAX_BATCH_SIZE ||
    new TextEncoder().encode(json).length > MAX_BATCH_SIZE
  ) {
    throw new Error('UI input limit exceeded.');
  }
  return json;
}

// 【補足】保存状態の JSON 文字列を検証する（16 KiB 以内で、JSON として解釈できること）。
function serializeState(state: string): string {
  if (
    typeof state !== 'string' ||
    new TextEncoder().encode(state).length > MAX_STATE_BYTES
  )
    throw new Error('Invalid saved view state.');
  JSON.parse(state);
  return state;
}

export interface RoundResult {
  patches: UiPatch[];
  /** JSON text of the state the round set, when it called ui.state.set. （このラウンドで ui.state.set が呼ばれた場合、その状態の JSON 文字列） */
  state?: string;
  effect?: UiEffect;
}

// 【補足】QuickJS の実行環境 1 つ分をラップするクラス。1 枚のカード（1 アクティベーション）につき 1 インスタンス。
// - initialize(): 生成 JS を 1 回だけ評価する（ハンドラー登録と初期描画）
// - dispatch(): ユーザー操作 1 件を、登録済みハンドラーに渡す
// - dispose(): WASM 側のメモリを解放する（QuickJS のハンドルは GC されないので明示的な dispose が必須）
// どのラウンドでも例外が出たら round() がランタイムを破棄するので、失敗後の再利用はできない。
export class UiRuntime {
  private readonly runtime: QuickJSRuntime;
  private readonly vm: QuickJSContext;
  private bridge?: QuickJSHandle;
  private describer?: QuickJSHandle;
  private deadline = Infinity;
  private interrupted = false;
  private initialized = false;
  private disposed = false;

  // 【補足】ランタイムを作り、メモリ/スタック上限と割り込みハンドラーを設定する。
  // 割り込みハンドラーは QuickJS が実行中に定期的に呼ぶコールバックで、true を返すと実行を中断する。
  // ここでは deadline（round() が設定する締め切り時刻）を過ぎたら中断し、無限ループでも 250 ms で止まるようにする。
  // ||= は「左辺が falsy のときだけ右辺を代入」。一度 true になったら同じラウンド中は true のまま。
  // 生成コードより先に DESCRIBE と BRIDGE を評価しておくのがポイント（組み込みの書き換えの影響を受けないため）。
  constructor(module: QuickJSWASMModule) {
    this.runtime = module.newRuntime();
    this.runtime.setMemoryLimit(32 * 1024 * 1024);
    this.runtime.setMaxStackSize(256 * 1024);
    this.runtime.setInterruptHandler(() => {
      this.interrupted ||= performance.now() >= this.deadline;
      return this.interrupted;
    });
    this.vm = this.runtime.newContext();
    this.describer = this.take(this.vm.evalCode(DESCRIBE, 'ui-describe.js'));
    this.bridge = this.take(this.vm.evalCode(BRIDGE, 'ui-bridge.js'));
  }

  // 【補足】初期化ラウンド。入力スナップショットと（あれば）保存状態を BRIDGE に渡してから、生成 JS を
  // グローバルスコープのスクリプトとして評価する（SOURCE_NAME はエラー位置の表示に使うファイル名）。
  // ソースは 24,000 文字/バイトまで（ツール結果全体の上限と同じ）。2 回目の呼び出しはエラー。
  initialize(
    javascript: string,
    inputs: InputValues,
    state: string | null = null,
  ): RoundResult {
    return this.round(() => {
      if (this.initialized)
        throw new Error('UI runtime is already initialized.');
      this.initialized = true;
      if (
        typeof javascript !== 'string' ||
        javascript.length > 24_000 ||
        new TextEncoder().encode(javascript).length > 24_000
      ) {
        throw new Error('Generated JavaScript source limit exceeded.');
      }
      this.call('inputs', serializeInputs(inputs)).dispose();
      if (state !== null) this.call('state', serializeState(state)).dispose();
      this.take(
        this.vm.evalCode(javascript, SOURCE_NAME, { type: 'global' }),
      ).dispose();
    });
  }

  // 【補足】イベントラウンド。イベント内容を検証し、最新の入力スナップショットを渡してから BRIDGE の 'event' を呼ぶ。
  // 戻り値の handled は、該当する (id, type) のハンドラーが登録されていたか（vm.eq で QuickJS の true と比較）。
  dispatch(
    event: UiEvent,
    inputs: InputValues,
  ): RoundResult & { handled: boolean } {
    let handled = false;
    const outcome = this.round(() => {
      if (!this.initialized) throw new Error('UI runtime is not initialized.');
      if (
        !event ||
        !VALID_ID.test(event.id) ||
        !['input', 'change', 'click'].includes(event.type) ||
        typeof event.value !== 'string' ||
        event.value.length > MAX_INPUT_VALUE ||
        typeof event.checked !== 'boolean'
      ) {
        throw new Error('Invalid UI event.');
      }
      this.call('inputs', serializeInputs(inputs)).dispose();
      const result = this.call('event', JSON.stringify(event));
      try {
        handled = this.vm.eq(result, this.vm.true);
      } finally {
        result.dispose();
      }
    });
    return { ...outcome, handled };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bridge?.dispose();
    this.describer?.dispose();
    this.vm.dispose();
    this.runtime.dispose();
  }

  // 【補足】QuickJS の評価結果（成功なら value、失敗なら error を持つ）から値を取り出す。
  // 失敗時はエラーを describe() で読める文に変換し、ホスト側（TypeScript）の Error として投げ直す。
  private take(result: ReturnType<QuickJSContext['evalCode']>): QuickJSHandle {
    if (result.error) {
      const message = this.describe(result.error) ?? RUNTIME_LIMIT;
      result.error.dispose();
      throw new Error(message);
    }
    return result.value;
  }

  // 【補足】ゲストのエラー値を DESCRIBE 関数で文字列化する。時間切れで中断済みなら説明は試みない（undefined）。
  private describe(error: QuickJSHandle): string | undefined {
    if (!this.describer || this.interrupted) return undefined;
    // Describing must not extend a round past its time budget.
    // （エラーの説明処理でラウンドの持ち時間を延長してはならない。残り時間か 50 ms の短いほうを締め切りにする）
    const deadline = this.deadline;
    this.deadline = Math.min(deadline, performance.now() + 50);
    try {
      const result = this.vm.callFunction(
        this.describer,
        this.vm.undefined,
        error,
      );
      if (result.error) {
        result.error.dispose();
        return undefined;
      }
      try {
        return formatScriptError(this.vm.getString(result.value));
      } finally {
        result.value.dispose();
      }
    } catch {
      return undefined;
    } finally {
      this.interrupted = false;
      this.deadline = deadline;
    }
  }

  // 【補足】BRIDGE が返したディスパッチャー関数を (command, payload) で呼ぶ。QuickJS 内の文字列は
  // ハンドルとして作られるので、使用後は finally で必ず dispose する。
  private call(command: string, payload = ''): QuickJSHandle {
    const commandHandle = this.vm.newString(command);
    const payloadHandle = this.vm.newString(payload);
    try {
      return this.take(
        this.vm.callFunction(
          this.bridge!,
          this.vm.undefined,
          commandHandle,
          payloadHandle,
        ),
      );
    } finally {
      commandHandle.dispose();
      payloadHandle.dispose();
    }
  }

  // 【補足】1 ラウンドの共通処理。手順:
  //   1. 締め切りを「今 + 250 ms」に設定
  //   2. execute()（初期化またはイベント処理）を実行
  //   3. 溜まったマイクロタスク（Promise の then 等）を最大 256 件まで実行。まだ残っていれば上限超過としてエラー
  //   4. BRIDGE の 'flush' で結果 JSON を受け取り、締め切りを過ぎていないか最終確認してから RoundResult として返す
  // どこかで失敗したら、ランタイムを破棄したうえで例外を投げ直す（時間切れなら時間超過のメッセージに統一）。
  private round(execute: () => void): RoundResult {
    if (this.disposed) throw new Error('UI runtime is stopped.');
    this.deadline = performance.now() + 250;
    this.interrupted = false;
    try {
      execute();
      const jobs = this.runtime.executePendingJobs(256);
      // QuickJS job execution errors are distinct from guest promise rejections.
      // （ここで扱うのは QuickJS のジョブ実行そのものの失敗で、生成コードの Promise の reject とは別物。
      //   ハンドラーが返した Promise の reject は BRIDGE 内で fail() に繋がれている）
      if (jobs.error) {
        jobs.error.dispose();
        throw new Error('Generated JavaScript microtask failed.');
      }
      if (this.runtime.hasPendingJob()) {
        throw new Error('Generated JavaScript microtask limit exceeded.');
      }
      const output = this.call('flush');
      let json: string;
      try {
        json = this.vm.getString(output);
      } finally {
        output.dispose();
      }
      if (this.interrupted || performance.now() >= this.deadline) {
        throw new Error('Generated JavaScript execution time limit exceeded.');
      }
      return JSON.parse(json) as RoundResult;
    } catch (error) {
      const timedOut = this.interrupted || performance.now() >= this.deadline;
      try {
        this.dispose();
      } catch {
        // A WASM trap can also break GC; the failed worker is discarded in full.
        // （WASM のトラップ（異常停止）で GC まで壊れていることがあり dispose も失敗しうるが、
        //   失敗した Worker は丸ごと破棄されるので、ここでは無視してよい）
      }
      if (timedOut) {
        throw new Error('Generated JavaScript execution time limit exceeded.');
      }
      throw error;
    }
  }
}
