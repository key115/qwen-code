/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UiWorkerRequest, UiWorkerResponse } from './runtime-contract.js';

// 【補足】このファイルの役割: worker.ts（生成 JavaScript を QuickJS で動かす Web Worker のエントリポイント）の
// 単体テスト。Worker のプロトコル（init を 1 回 → event を繰り返す、失敗したら error 応答を返して自分を閉じる）と、
// 応答の execution（initialized / handled / unhandled）が正しく付くかを検証する。
// 本物の Worker スレッドは起動せず、グローバルの self を偽物に差し替えて worker.ts を import し、
// そこに登録された self.onmessage を直接呼び出す方式で動かす。
// 相手側（メインスレッド）の実装は controller.ts の ViewController。

// 【補足】ブラウザ向けの QuickJS WASM パッケージを、Node.js（vitest）で動く同等パッケージに差し替えるモック。
// vi.mock() はファイル先頭に巻き上げ（hoist）られ、worker.ts が import する前に適用される。
vi.mock(
  '@jitl/quickjs-singlefile-browser-release-sync',
  () => import('@jitl/quickjs-singlefile-mjs-release-sync'),
);

// 【補足】Worker のグローバルスコープ（self）の偽物。worker.ts が設定する onmessage を受け取る枠と、
// 応答送信 postMessage・終了 close をスパイ（vi.fn）で用意し、呼ばれ方をテストで確認できるようにする。
function createWorkerScope() {
  return {
    onmessage: undefined as
      | ((event: MessageEvent<UiWorkerRequest>) => Promise<void>)
      | undefined,
    postMessage: vi.fn<(response: UiWorkerResponse) => void>(),
    close: vi.fn<() => void>(),
  };
}

let worker: ReturnType<typeof createWorkerScope>;

// 【補足】worker.ts はモジュールレベルの変数（started / stopped / runtime）で状態を持つため、
// テストごとに vi.resetModules() でモジュールキャッシュを捨て、新しい self を差し込んでから import し直す。
// こうしないと前のテストで停止した Worker の状態が次のテストに漏れる。
beforeEach(async () => {
  vi.resetModules();
  worker = createWorkerScope();
  vi.stubGlobal('self', worker);
  await import('./worker.js');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// 【補足】メインスレッドからの postMessage を模して、onmessage に MessageEvent を渡す。
// onmessage は async 関数なので await で処理完了（応答送信まで）を待てる。
async function send(request: UiWorkerRequest) {
  await worker.onmessage!(new MessageEvent('message', { data: request }));
}

describe('Generated UI worker execution outcomes', () => {
  // 【補足】正常系の 3 種類の execution を確認する:
  //   1. init（seq 1）→ 初期化時の ui.text() がパッチとして返り execution: 'initialized'
  //   2. 登録済みの click ハンドラーに一致する event（seq 2）→ パッチなしでも 'handled'
  //   3. ハンドラー未登録の input イベント（seq 3）→ 'unhandled'
  // controller.ts は handled/unhandled で「適用済みスナップショットを更新するか」を決めるので、区別が重要。
  // 最後に 2 回目の init（seq 4）を送り、「初期化は 1 回だけ」の違反でエラー → Worker が close することも確認する。
  it('reports initialization, an empty handled round and an unmatched event', async () => {
    await send({
      type: 'init',
      sequence: 1,
      javascript: `ui.text('out', 'initial');
        ui.on('run', 'click', () => {});`,
      inputs: {},
      state: null,
    });
    await send({
      type: 'event',
      sequence: 2,
      event: { id: 'run', type: 'click', value: '', checked: false },
      inputs: {},
    });
    await send({
      type: 'event',
      sequence: 3,
      event: { id: 'run', type: 'input', value: '', checked: false },
      inputs: {},
    });

    expect(worker.postMessage.mock.calls.map(([response]) => response)).toEqual(
      [
        {
          sequence: 1,
          patches: [{ kind: 'text', id: 'out', value: 'initial' }],
          execution: 'initialized',
        },
        { sequence: 2, patches: [], execution: 'handled' },
        { sequence: 3, patches: [], execution: 'unhandled' },
      ],
    );
    expect(worker.close).not.toHaveBeenCalled();

    await send({
      type: 'init',
      sequence: 4,
      javascript: '',
      inputs: {},
      state: null,
    });
    expect(worker.close).toHaveBeenCalledOnce();
  });

  // 【補足】init 中・event 中のどちらで生成コードが例外を投げても、
  //   - 最後の応答が { sequence, error } であること（行・列付きのエラーメッセージ）
  //   - Worker が 1 回だけ close されること
  //   - その後に要求を送っても何も応答しない（停止状態が終端である）こと
  // を検証する。it.each は同じテスト本体を引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  it.each(['init', 'event'] as const)(
    'keeps the error response terminal when %s execution fails',
    async (failure) => {
      await send({
        type: 'init',
        sequence: 1,
        javascript:
          failure === 'init'
            ? `throw new Error('failure');`
            : `ui.on('run', 'click', () => { throw new Error('failure'); });`,
        inputs: {},
        state: null,
      });
      const request: UiWorkerRequest = {
        type: 'event',
        sequence: 2,
        event: { id: 'run', type: 'click', value: '', checked: false },
        inputs: {},
      };
      if (failure === 'event') await send(request);

      // 【補足】column 16 / 46 は生成コード内の throw 位置。エラー文に位置が入ることで、
      // ユーザーがモデルに修正を依頼するときの手掛かりになる。
      const calls = worker.postMessage.mock.calls.length;
      expect(worker.postMessage).toHaveBeenLastCalledWith({
        sequence: failure === 'init' ? 1 : 2,
        error:
          failure === 'init'
            ? 'Script error: failure (line 1, column 16).'
            : 'Script error: failure (line 1, column 46).',
      });
      expect(worker.close).toHaveBeenCalledOnce();
      await send(request);
      expect(worker.postMessage).toHaveBeenCalledTimes(calls);
    },
  );
});
