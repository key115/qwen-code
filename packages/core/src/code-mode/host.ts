/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コードモードの「子プロセス側ホスト」。host-client.ts から別プロセスとして
// 起動され（配布物では esbuild で codeModeHost.js にバンドル）、stdin で execute メッセージを受け取ると
// QuickJS（WebAssembly 版の軽量 JavaScript エンジン）上でゲストコードを実行する。
// Node.js の機能（process / require / fetch など）はゲストから見えず、JS 標準の組み込み（JSON、Promise など）以外で
// ゲストが使えるのは、ここで注入した tools / ALL_TOOLS / text / image / audio / generatedImage / setTimeout /
// clearTimeout / exit だけ、というサンドボックス構成になっている。
// 主な制約: メモリ 64MiB、スタック 1MiB、CPU 時間予算 timeoutMs、タイマー 1024 個まで、出力・メディア上限。
// 【補足】QuickJS の値は「ハンドル（QuickJSHandle）」として扱い、使い終わったら dispose() で明示的に
// 解放する必要がある（GC 任せにできない WASM 側メモリのため）。コード中の dispose() はそのため。

import { boundCodeModeOutput } from './output.js';

import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import {
  CODE_MODE_MAX_MEDIA_BYTES,
  CODE_MODE_MAX_MEDIA_ITEMS,
  CODE_MODE_MAX_OUTPUT_CHARS,
  CODE_MODE_MAX_SOURCE_CHARS,
  CODE_MODE_TIMEOUT_MS,
  encodeFrame,
  FrameDecoder,
  type CodeModeContentItem,
  type ExecuteMessage,
  type HostMessage,
  type ParentMessage,
  type ToolResultMessage,
} from './protocol.js';

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const STACK_LIMIT_BYTES = 1024 * 1024;
const MAX_LIVE_TIMERS = 1024;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// 【補足】親プロセスへフレーム化したメッセージを stdout で送る。
function write(message: HostMessage): void {
  process.stdout.write(encodeFrame(message));
}

// 【補足】任意の値（Error オブジェクト、ゲストから dump した値など）を人が読めるエラー文字列に変換する。
// message があればそれを、無ければ JSON 化を試み、stack があれば後ろに連結し、最後に上限内へ切り詰める。
function errorMessage(value: unknown): string {
  let message: string;
  if (value && typeof value === 'object') {
    const error = value as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    try {
      message =
        typeof error.message === 'string'
          ? error.message
          : JSON.stringify(value) || String(value);
    } catch {
      message = String(value);
    }
    message =
      typeof error.stack === 'string' ? `${message}\n${error.stack}` : message;
  } else {
    message = String(value);
  }
  return boundCodeModeOutput(message, CODE_MODE_MAX_OUTPUT_CHARS);
}

// 【補足】ホスト（Node 側）の値を QuickJS 内の値へ変換する。JSON 文字列を二重に stringify して
// `JSON.parse("...")` というソースを作り、VM 内で評価することで値を複製する
// （【推測】JSON で表せる値だけをゲストへ渡すため）。
function jsonHandle(vm: QuickJSContext, value: unknown): QuickJSHandle {
  const source = `JSON.parse(${JSON.stringify(JSON.stringify(value))})`;
  const parsed = vm.evalCode(source, 'host-value.js');
  if (parsed.error) {
    const dumped = vm.dump(parsed.error);
    parsed.error.dispose();
    throw new Error(`Cannot marshal host value: ${errorMessage(dumped)}`);
  }
  return parsed.value;
}

// 【補足】ゲストの text() 呼び出し内容を出力に追記する（2 回目以降は改行区切り）。文字列以外は JSON 化。
function appendBounded(
  output: string,
  value: unknown,
  maxOutputChars: number,
): string {
  const text =
    typeof value === 'string'
      ? value
      : value === undefined
        ? 'undefined'
        : JSON.stringify(value);
  const next = output.length === 0 ? text : `\n${text}`;
  return boundCodeModeOutput(output + next, maxOutputChars);
}

// 【補足】ゲストコードの戻り値（return した値）を上限内に収める。上限内ならそのまま返し、
// 超える場合は「切り詰め済み」プレフィックス付きの JSON 文字列に置き換える。
function boundedValue(value: unknown, maxChars: number): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return '[Code mode value could not be serialized]';
  }
  if (serialized === undefined) return String(value).slice(0, maxChars);
  if (serialized.length <= maxChars) return value;
  const prefix = '[Code mode value truncated] ';
  return (prefix + serialized).slice(0, maxChars);
}

interface NormalizedMedia {
  type: 'image' | 'audio';
  mimeType: string;
  data: string;
  bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】MIME タイプと base64 文字列を検証して正規化する。検証内容:
// MIME が `${kind}/` で始まる / base64 文字種のみ / 長さ % 4 が 1 でない（base64 として不可能な長さ）/
// パディングがある場合は長さが 4 の倍数。bytes はデコード後のおおよそのバイト数。不正なら undefined。
function normalizeBase64Media(
  kind: 'image' | 'audio',
  mimeTypeValue: unknown,
  dataValue: unknown,
): NormalizedMedia | undefined {
  if (typeof mimeTypeValue !== 'string' || typeof dataValue !== 'string') {
    return undefined;
  }
  const mimeType = mimeTypeValue.toLowerCase();
  const data = dataValue;
  const hasPadding = data.endsWith('=');
  if (
    !mimeType.startsWith(`${kind}/`) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
    data.length % 4 === 1 ||
    (hasPadding && data.length % 4 !== 0)
  ) {
    return undefined;
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return {
    type: kind,
    mimeType,
    data,
    bytes: Math.floor((data.length * 3) / 4) - padding,
  };
}

// 【補足】ゲストの image() / audio() の引数を受け付ける形式に正規化する。
// 画像は MCP の ImageContent 形式（{ type: 'image', mimeType, data }）か data URL、
// 音声は data URL（`data:audio/xxx;base64,...`）のみ。それ以外は例外でゲストへエラーを返す。
function normalizeMedia(
  kind: 'image' | 'audio',
  value: unknown,
): NormalizedMedia {
  if (kind === 'image' && isRecord(value) && value['type'] === 'image') {
    const media = normalizeBase64Media(kind, value['mimeType'], value['data']);
    if (media) return media;
    throw new Error(
      'image() expects Qwen MCP ImageContent with base64 data and an image MIME type.',
    );
  }
  if (typeof value !== 'string') {
    throw new Error(
      kind === 'image'
        ? 'image() expects a base64 data URL or Qwen MCP ImageContent.'
        : 'audio() expects a base64 data URL.',
    );
  }
  const match =
    /^data:([a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(
      value,
    );
  const media = normalizeBase64Media(kind, match?.[1], match?.[2]);
  if (!media) {
    throw new Error(
      `${kind}() expects a base64 data URL with a ${kind} MIME type.`,
    );
  }
  return media;
}

// 【補足】ゲストの generatedImage() 用。tools.image_gen() の成功結果オブジェクトをそのまま受け取り、
// 中の画像群と出力テキスト（ヒント）を取り出す。形が合わなければ例外。
function normalizeGeneratedImage(value: unknown): {
  images: NormalizedMedia[];
  outputHint: string;
} {
  if (
    !isRecord(value) ||
    typeof value['callId'] !== 'string' ||
    value['name'] !== 'image_gen' ||
    value['status'] !== 'success' ||
    typeof value['output'] !== 'string' ||
    !Array.isArray(value['content']) ||
    value['content'].length === 0
  ) {
    throw new Error(
      'generatedImage() expects the successful result returned by tools.image_gen().',
    );
  }
  return {
    images: value['content'].map((item) => normalizeMedia('image', item)),
    outputHint: value['output'],
  };
}

// 【補足】ゲストコードを 1 回実行する本体。手順:
//   1. 上限値のクランプと QuickJS ランタイム/コンテキストの生成（メモリ・スタック制限と割り込みハンドラ設定）
//   2. ホスト関数（__callTool 等）をグローバルに登録
//   3. setup.js を評価して、ホスト関数をクロージャに閉じ込めた安全な API（tools 等）を定義し、
//      危険なグローバル（process, require, fetch など）を削除
//   4. ゲストソースを async 即時関数で包んで評価し、その Promise の決着・ホスト障害・terminate の
//      いずれか早いものを待つ（Promise.race）
//   5. complete か error を親へ送信し、finally でタイマー・保留 Promise・VM を解放
// 【補足】CPU 予算: 割り込みハンドラ（setInterruptHandler）が true を返すと QuickJS が実行を中断する。
// ツール結果待ちやタイマー待ちの間（cpuPaused）は予算を消費しないよう一時停止している。
async function execute(message: ExecuteMessage): Promise<void> {
  if (message.source.length > CODE_MODE_MAX_SOURCE_CHARS) {
    throw new Error('JavaScript source exceeds the size limit.');
  }
  const timeoutMs = Math.min(
    Math.max(1, message.timeoutMs || CODE_MODE_TIMEOUT_MS),
    CODE_MODE_TIMEOUT_MS,
  );
  const maxOutputChars = Math.min(
    Math.max(1, message.maxOutputChars || CODE_MODE_MAX_OUTPUT_CHARS),
    CODE_MODE_MAX_OUTPUT_CHARS,
  );
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(STACK_LIMIT_BYTES);
  let remainingCpuMs = timeoutMs;
  let cpuDeadline = Date.now() + remainingCpuMs;
  let cpuPaused = false;
  runtime.setInterruptHandler(() => !cpuPaused && Date.now() >= cpuDeadline);
  const vm = runtime.newContext();
  const pending = new Map<string, QuickJSDeferredPromise>();
  const timers = new Map<
    number,
    { handle: ReturnType<typeof setTimeout>; callback: QuickJSHandle }
  >();
  let output = '';
  const content: CodeModeContentItem[] = [];
  let mediaBytes = 0;
  let mediaItems = 0;
  const toolNames = message.tools.map((tool) => tool.jsName);
  let nextId = 0;
  let nextTimerId = 1;

  const pauseCpuBudget = (): void => {
    if (cpuPaused) return;
    remainingCpuMs = Math.max(0, cpuDeadline - Date.now());
    cpuPaused = true;
  };
  const resumeCpuBudget = (): void => {
    if (!cpuPaused) return;
    cpuDeadline = Date.now() + remainingCpuMs;
    cpuPaused = false;
  };
  // 【補足】QuickJS 内の保留ジョブ（Promise の then コールバック等のマイクロタスク）を実行する。
  // QuickJS は自動ではイベントループを回さないため、ツール結果の反映やタイマー発火のたびに手動で呼ぶ。
  // 実行後もツール待ちやタイマーが残っていれば CPU 予算を一時停止する。
  const executePendingJobs = (): void => {
    resumeCpuBudget();
    const jobs = runtime.executePendingJobs();
    if (pending.size > 0 || timers.size > 0) pauseCpuBudget();
    if (jobs.error) {
      const dumped = jobs.error.context.dump(jobs.error);
      jobs.error.dispose();
      throw new Error(errorMessage(dumped));
    }
  };

  const appendMedia = (items: NormalizedMedia[]): void => {
    if (mediaItems + items.length > CODE_MODE_MAX_MEDIA_ITEMS) {
      throw new Error(
        `Code mode supports at most ${CODE_MODE_MAX_MEDIA_ITEMS} media outputs.`,
      );
    }
    const addedBytes = items.reduce((sum, item) => sum + item.bytes, 0);
    if (mediaBytes + addedBytes > CODE_MODE_MAX_MEDIA_BYTES) {
      throw new Error(
        `Code mode media output exceeds the ${CODE_MODE_MAX_MEDIA_BYTES / (1024 * 1024)}MB limit.`,
      );
    }
    mediaBytes += addedBytes;
    mediaItems += items.length;
    for (const { bytes: _bytes, ...item } of items) content.push(item);
  };

  // 【補足】終了待ち用の Promise を 2 つ用意する。
  //   - termination: 親から terminate が来たら undefined で解決（ゲストの結果を待たずに終わる）
  //   - hostFailure: タイマーコールバック内の例外など、ホスト側の障害で reject
  // `let x!: T` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション
  // （Promise コンストラクタ内で代入するため、通常の初期化チェックを回避している）。
  let resolveTermination!: () => void;
  const termination = new Promise<undefined>((resolve) => {
    resolveTermination = () => resolve(undefined);
  });
  let rejectHostFailure!: (reason: Error) => void;
  const hostFailure = new Promise<never>((_resolve, reject) => {
    rejectHostFailure = reject;
  });
  let hostFailed = false;
  const failHost = (error: unknown): void => {
    if (hostFailed) return;
    hostFailed = true;
    rejectHostFailure(
      error instanceof Error ? error : new Error(errorMessage(error)),
    );
  };

  const clearTimer = (timerId: number): void => {
    const timer = timers.get(timerId);
    if (!timer) return;
    timers.delete(timerId);
    clearTimeout(timer.handle);
    timer.callback.dispose();
  };
  // 【補足】Node の setTimeout から呼ばれ、登録済みのゲスト側コールバックを VM 内で実行する。
  const fireTimer = (timerId: number): void => {
    const timer = timers.get(timerId);
    if (!timer) return;
    timers.delete(timerId);
    resumeCpuBudget();
    try {
      const called = vm.callFunction(timer.callback, vm.undefined);
      if (called.error) {
        const dumped = vm.dump(called.error);
        called.error.dispose();
        throw new Error(errorMessage(dumped));
      }
      called.value.dispose();
      executePendingJobs();
    } catch (error) {
      failHost(error);
    } finally {
      timer.callback.dispose();
    }
  };

  // 【補足】親から届いた tool_result を、ゲスト側で待っている Promise（deferred）に反映する。
  // 成功なら結果を VM 内の値に変換して resolve、失敗ならゲストの Error として reject する。
  const settleTool = (toolResult: ToolResultMessage): void => {
    const deferred = pending.get(toolResult.id);
    if (!deferred) return;
    pending.delete(toolResult.id);
    try {
      if (toolResult.ok && toolResult.result) {
        const handle = jsonHandle(vm, toolResult.result);
        deferred.resolve(handle);
        handle.dispose();
      } else {
        const handle = vm.newError(
          toolResult.error ?? 'Nested tool call failed.',
        );
        deferred.reject(handle);
        handle.dispose();
      }
      executePendingJobs();
    } finally {
      deferred.dispose();
    }
  };

  const decoder = new FrameDecoder<ParentMessage>();
  const onData = (chunk: Buffer) => {
    try {
      for (const item of decoder.push(chunk)) {
        if (item.type === 'terminate') {
          resolveTermination();
          break;
        }
        if (item.type === 'tool_result') settleTool(item);
      }
    } catch (error) {
      failHost(error);
    }
  };
  process.stdin.on('data', onData);

  // 【補足】ゲストの tools.xxx(args) の実体。名前と引数を検証し、連番 ID と VM 内 Promise を作って
  // 親へ tool_call を送り、その Promise をゲストへ返す（結果は後で settleTool が決着させる）。
  try {
    const callTool = vm.newFunction('__callTool', (nameHandle, argsHandle) => {
      const name = vm.getString(nameHandle);
      if (!toolNames.includes(name)) {
        throw new Error(`Tool "${name}" is not available in code mode.`);
      }
      const args = vm.dump(argsHandle);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(`tools.${name} expects one object argument.`);
      }
      const id = String(++nextId);
      const deferred = vm.newPromise();
      pending.set(id, deferred);
      write({
        type: 'tool_call',
        id,
        name,
        args: args as Record<string, unknown>,
      });
      return deferred.handle;
    });
    vm.setProp(vm.global, '__callTool', callTool);
    callTool.dispose();

    const appendText = vm.newFunction('__appendText', (valueHandle) => {
      output = appendBounded(output, vm.dump(valueHandle), maxOutputChars);
    });
    vm.setProp(vm.global, '__appendText', appendText);
    appendText.dispose();

    for (const kind of ['image', 'audio'] as const) {
      const appendMediaHelper = vm.newFunction(
        `__append_${kind}`,
        (valueHandle) => {
          appendMedia([normalizeMedia(kind, vm.dump(valueHandle))]);
        },
      );
      vm.setProp(vm.global, `__append_${kind}`, appendMediaHelper);
      appendMediaHelper.dispose();
    }

    const appendGeneratedImage = vm.newFunction(
      '__appendGeneratedImage',
      (valueHandle) => {
        const generated = normalizeGeneratedImage(vm.dump(valueHandle));
        appendMedia(generated.images);
        if (generated.outputHint) {
          output = appendBounded(output, generated.outputHint, maxOutputChars);
        }
      },
    );
    vm.setProp(vm.global, '__appendGeneratedImage', appendGeneratedImage);
    appendGeneratedImage.dispose();

    // 【補足】ゲスト用の setTimeout。コールバックのハンドルを dup()（参照を複製して保持）し、
    // Node 側の実タイマーで発火させる。遅延は 0〜2^31-1 ms に丸め、同時に生存できるタイマー数も制限する。
    const setTimeoutHelper = vm.newFunction(
      '__setTimeout',
      (callbackHandle, delayHandle) => {
        if (!callbackHandle || vm.typeof(callbackHandle) !== 'function') {
          throw new TypeError('setTimeout expects a function callback.');
        }
        if (timers.size >= MAX_LIVE_TIMERS) {
          throw new Error(
            `Code mode supports at most ${MAX_LIVE_TIMERS} live timers.`,
          );
        }
        const delayValue = delayHandle ? vm.getNumber(delayHandle) : 0;
        const delayMs =
          Number.isFinite(delayValue) && delayValue > 0
            ? Math.min(Math.trunc(delayValue), MAX_TIMER_DELAY_MS)
            : 0;
        const timerId = nextTimerId++;
        const callback = callbackHandle.dup();
        const handle = setTimeout(() => fireTimer(timerId), delayMs);
        timers.set(timerId, { handle, callback });
        return vm.newNumber(timerId);
      },
    );
    vm.setProp(vm.global, '__setTimeout', setTimeoutHelper);
    setTimeoutHelper.dispose();

    const clearTimeoutHelper = vm.newFunction(
      '__clearTimeout',
      (timerIdHandle) => {
        if (!timerIdHandle) return;
        const timerId = vm.getNumber(timerIdHandle);
        if (!Number.isFinite(timerId) || timerId <= 0) return;
        clearTimer(Math.trunc(timerId));
      },
    );
    vm.setProp(vm.global, '__clearTimeout', clearTimeoutHelper);
    clearTimeoutHelper.dispose();

    // 【補足】以下の setup.js（テンプレートリテラル内のゲスト側コード）で行うこと:
    //   - 登録した __xxx ホスト関数をローカル変数に退避してからグローバルから削除（ゲストが直接触れない）
    //   - tools を Proxy で包み、未知のツール名へのアクセスを例外にする（タイプミスを早期に検知）
    //   - tools / text / exit などを書き換え・再定義不可（writable/configurable: false）で定義
    //   - exit() は特別な凍結オブジェクトを throw し、ゲストの外側ラッパーがそれを正常終了として扱う
    //   - process / require / fetch / WebAssembly など外部アクセスや並行処理に使えるグローバルを削除
    const toolEntries = toolNames
      .map(
        (name) =>
          `[${JSON.stringify(name)}]: (args) => hostCall(${JSON.stringify(name)}, args)`,
      )
      .join(',');
    const setup = vm.evalCode(
      `(() => {
      const hostCall = globalThis.__callTool;
      const hostText = globalThis.__appendText;
      const hostImage = globalThis.__append_image;
      const hostAudio = globalThis.__append_audio;
      const hostGeneratedImage = globalThis.__appendGeneratedImage;
      const hostSetTimeout = globalThis.__setTimeout;
      const hostClearTimeout = globalThis.__clearTimeout;
      delete globalThis.__callTool;
      delete globalThis.__appendText;
      delete globalThis.__append_image;
      delete globalThis.__append_audio;
      delete globalThis.__appendGeneratedImage;
      delete globalThis.__setTimeout;
      delete globalThis.__clearTimeout;
      const toolTarget = Object.freeze(Object.assign(Object.create(null), {${toolEntries}}));
      const tools = Object.freeze(new Proxy(toolTarget, {
        get(target, property) {
          if (typeof property !== 'string' || property in target) return target[property];
          throw new Error('Unknown or unavailable code mode tool: ' + property);
        },
      }));
      const ALL_TOOLS = Object.freeze(${JSON.stringify(message.tools)}.map(Object.freeze));
      const text = (value) => hostText(value);
      const image = (value) => hostImage(value);
      const audio = (value) => hostAudio(value);
      const generatedImage = (value) => hostGeneratedImage(value);
      const setTimeout = (callback, delayMs) => hostSetTimeout(callback, delayMs);
      const clearTimeout = (timeoutId) => hostClearTimeout(timeoutId);
      const exit = () => { throw Object.freeze({ __codeModeExit: true }); };
      Object.defineProperties(globalThis, {
        tools: { value: tools, writable: false, configurable: false },
        ALL_TOOLS: { value: ALL_TOOLS, writable: false, configurable: false },
        text: { value: text, writable: false, configurable: false },
        image: { value: image, writable: false, configurable: false },
        audio: { value: audio, writable: false, configurable: false },
        generatedImage: { value: generatedImage, writable: false, configurable: false },
        setTimeout: { value: setTimeout, writable: false, configurable: false },
        clearTimeout: { value: clearTimeout, writable: false, configurable: false },
        exit: { value: exit, writable: false, configurable: false },
      });
      for (const name of ['process','require','module','Buffer','console','fetch','XMLHttpRequest','WebSocket','setInterval','setImmediate','queueMicrotask','Atomics','SharedArrayBuffer','WebAssembly']) {
        try { delete globalThis[name]; } catch {}
      }
    })()`,
      'setup.js',
    );
    if (setup.error) {
      const dumped = vm.dump(setup.error);
      setup.error.dispose();
      throw new Error(errorMessage(dumped));
    }
    setup.value.dispose();

    // 【補足】ゲストソースを async 関数本体として埋め込む。これによりゲストはトップレベルで
    // await や return を書ける。exit() による脱出（__codeModeExit）は undefined を返す正常終了扱い。
    const evaluated = vm.evalCode(
      `
      (async () => {
        try {
          return await (async () => {${message.source}\n})();
        } catch (error) {
          if (error && error.__codeModeExit === true) return undefined;
          throw error;
        }
      })()
    `,
      'exec.js',
    );
    if (evaluated.error) {
      const dumped = vm.dump(evaluated.error);
      evaluated.error.dispose();
      throw new Error(errorMessage(dumped));
    }
    const promiseHandle = evaluated.value;
    const nativePromise = vm.resolvePromise(promiseHandle);
    promiseHandle.dispose();
    executePendingJobs();
    const settled = await Promise.race([
      nativePromise,
      hostFailure,
      termination,
    ]);
    if (settled?.error) {
      const dumped = vm.dump(settled.error);
      settled.error.dispose();
      throw new Error(errorMessage(dumped));
    }
    const value = settled ? vm.dump(settled.value) : undefined;
    settled?.value.dispose();
    write({
      type: 'complete',
      output,
      ...(value === undefined
        ? {}
        : { value: boundedValue(value, maxOutputChars) }),
      ...(content.length === 0 ? {} : { content }),
    });
  } catch (error) {
    write({
      type: 'error',
      error: error instanceof Error ? error.message : errorMessage(error),
      output,
      ...(content.length === 0 ? {} : { content }),
    });
  } finally {
    process.stdin.off('data', onData);
    for (const timerId of [...timers.keys()]) clearTimer(timerId);
    for (const deferred of pending.values()) deferred.dispose();
    vm.dispose();
    runtime.dispose();
  }
}

// 【補足】プロセスのエントリポイント（モジュール読み込み時に実行される）。stdin から最初の execute を
// 受け取ったら 1 度だけ実行する（started フラグ）。2 回目以降の execute や他種別はここでは無視し、
// tool_result / terminate は execute() 内で登録した別リスナーが処理する。
// 実行完了後は stdin を pause してイベントループを空にし、プロセスを自然終了させる。
const decoder = new FrameDecoder<ParentMessage>();
let started = false;
process.stdin.on('data', (chunk: Buffer) => {
  try {
    for (const message of decoder.push(chunk)) {
      if (message.type !== 'execute' || started) continue;
      started = true;
      void execute(message)
        .catch((error) => write({ type: 'error', error: errorMessage(error) }))
        .finally(() => {
          process.exitCode = 0;
          process.stdin.pause();
        });
    }
  } catch (error) {
    write({ type: 'error', error: errorMessage(error) });
    process.exitCode = 1;
    process.stdin.pause();
  }
});
