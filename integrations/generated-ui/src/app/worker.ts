/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { UiRuntime } from './runtime.js';
import type { UiWorkerRequest, UiWorkerResponse } from './runtime-contract.js';

// 【補足】このファイルの役割: 生成 JavaScript を実行する専用 Web Worker のエントリポイント。
// Web Worker はブラウザの別スレッドで、DOM にもページの変数にも触れない。ここで QuickJS（WASM 製の JS エンジン）を
// 起動し、その中で生成 JS を動かすので、生成コードはブラウザの document や fetch に一切到達できない（二重の隔離）。
// ビルド時に scripts/build.mjs がこのファイルを gzip+Base64 化して App に埋め込み、main.ts の createWorker() が起動する。
// メインスレッド側の相手は controller.ts の ViewController（postMessage で UiWorkerRequest を送ってくる）。
// プロトコル:
//   1. 最初に 'init' を 1 回だけ受け、QuickJS を読み込んで UiRuntime.initialize() を実行し結果を返す
//   2. 以後 'event' ごとに UiRuntime.dispatch() を実行して結果を返す
//   3. どこかで例外が起きたら error 応答を返し、ランタイムを破棄して Worker 自身を終了する（以後の要求は無視）

// 【補足】Worker 内の状態。started = init 受付済み、stopped = 致命的エラーで停止済み、
// busy = 処理中（コントローラーは 1 件ずつしか送らない前提なので、重複要求は不正として扱う）。
let runtime: UiRuntime | undefined;
let started = false;
let stopped = false;
let busy = false;

self.onmessage = async (message: MessageEvent<UiWorkerRequest>) => {
  if (stopped) return;
  const request = message.data;
  // 【補足】sequence が安全な整数でなければ -1 にし、下で不正要求として扱う（エラー応答にも -1 が載る）。
  const sequence = Number.isSafeInteger(request?.sequence)
    ? request.sequence
    : -1;
  const respond = (response: UiWorkerResponse) => self.postMessage(response);
  try {
    if (busy || sequence < 0) throw new Error('Invalid UI runtime request.');
    busy = true;
    if (request.type === 'init' && !started) {
      started = true;
      // 【補足】WASM の読み込みは非同期。待っている間に停止された場合は何もせず抜ける。
      const module = await newQuickJSWASMModuleFromVariant(variant);
      if (stopped) return;
      runtime = new UiRuntime(module);
      respond({
        sequence,
        ...runtime.initialize(
          request.javascript,
          request.inputs,
          request.state,
        ),
        execution: 'initialized',
      });
    } else if (request.type === 'event' && runtime) {
      // 【補足】分割代入の残余（...result）で handled 以外（patches/state/effect）をまとめて取り出し、
      // handled は execution（'handled' / 'unhandled'）に変換して返す。
      const { handled, ...result } = runtime.dispatch(
        request.event,
        request.inputs,
      );
      respond({
        sequence,
        ...result,
        execution: handled ? 'handled' : 'unhandled',
      });
    } else {
      throw new Error('UI runtime requires one initialization.');
    }
  } catch (error) {
    // 【補足】どんな失敗も致命的扱い。ランタイムを破棄し、エラー文（最大 200 文字）を返してから Worker を閉じる。
    // dispose() 自体が失敗しても応答と close() は必ず行うよう、try/finally にしている。
    stopped = true;
    try {
      runtime?.dispose();
    } finally {
      respond({
        sequence,
        error:
          error instanceof Error
            ? error.message.slice(0, 200)
            : 'Generated JavaScript failed.',
      });
      self.close();
    }
  } finally {
    busy = false;
  }
};
