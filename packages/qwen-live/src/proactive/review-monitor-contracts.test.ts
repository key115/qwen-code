/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QWEN_REALTIME_LIMITS } from '../realtime/realtime-session.js';
import { PROACTIVE_MONITOR_SYSTEM_PROMPT } from './monitor-protocol.js';
import { DashScopeRealtimeMonitor } from './realtime-monitor.js';
// 【補足】このファイルの役割: PR #11369 レビューで指摘された realtime-monitor.ts（DashScopeRealtimeMonitor、
// 監視タスク 1 件ごとの Realtime WebSocket クライアント）の契約（contract）を再現テストで固定する。
// - R1-11: 接続の作り直し（recycle）中にエラーが来ても、監視が詰まらず回復すること
// - R1-26: 監視モデルの Func_call 出力を「無視」として扱い、ツール実行権限を与えず、内容も漏らさないこと
// - R1-27: 不正・非正規・大きすぎる JPEG を送信前に拒否すること
// 実ネットワークは使わず、偽の WebSocket（ReviewSocket）でサーバーからのメッセージを手動で流し込む。

// 【補足】WebSocket の偽物。送信された JSON を sent に記録し、on() で登録されたハンドラーへ
// message() で任意のサーバーイベントを配送できる。readyState 1 = OPEN、3 = CLOSED（ws ライブラリと同じ値）。
class ReviewSocket {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string | Uint8Array): void {
    this.sent.push(JSON.parse(String(data)) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = 3;
  }

  on(event: string, callback: (...args: unknown[]) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), callback]);
  }

  message(body: Record<string, unknown>): void {
    for (const callback of this.handlers.get('message') ?? []) {
      callback(JSON.stringify(body), false);
    }
  }
}

// 【補足】テスト中に作ったモニターを記録し、afterEach で必ず close（タイマー等の後始末）する。
const active: DashScopeRealtimeMonitor[] = [];

afterEach(() => {
  for (const monitor of active.splice(0)) monitor.close();
});

// 【補足】モニターを 1 つ起動して接続完了まで進めるヘルパー。sessionRecycleEvals は「何回評価したら接続を作り直すか」
// （既定 60、1 にすると毎回の評価後に作り直しが起きる）。createWebSocket を差し替え、作られたソケットを順に sockets へ溜める。
// start() は session.created → session.updated を受けて初めて解決する Promise なので、ready() を送ってから await する。
async function harness(sessionRecycleEvals = 60) {
  const sockets: ReviewSocket[] = [];
  const callbacks = {
    onReady: vi.fn(),
    onResult: vi.fn(),
    onLifecycleError: vi.fn(),
    onDebug: vi.fn(),
  };
  const monitor = new DashScopeRealtimeMonitor(
    {
      endpoint: 'https://review.example.test',
      apiKey: 'synthetic-test-key',
      model: 'qwen3.5-omni-plus-realtime',
      taskId: 'review-task',
      taskGeneration: 1,
      instruction: 'Report a visible change.',
      monitorMode: 'event',
      modalities: ['audio', 'vision'],
      contextWindowSec: { audio: 60, vision: 60 },
      sessionRecycleEvals,
    },
    callbacks,
    {
      createWebSocket: () => {
        const socket = new ReviewSocket();
        sockets.push(socket);
        return socket;
      },
    },
  );
  active.push(monitor);
  const pending = monitor.start();
  const socket = sockets[0]!;
  ready(socket);
  await pending;
  return { monitor, sockets, callbacks };
}

// 【補足】サーバーが接続を受け付け、セッション設定の反映まで完了した、という 2 つのイベントを送る。
function ready(socket: ReviewSocket): void {
  socket.message({ type: 'session.created' });
  socket.message({ type: 'session.updated' });
}

// 【補足】1 回の評価をサーバー側から完了させる一連のイベント:
// 音声バッファ確定 → 応答開始 → 応答テキスト確定（既定は 'wait' = 通知不要）→ 応答完了。
function complete(socket: ReviewSocket, id: string, text = 'wait'): void {
  socket.message({ type: 'input_audio_buffer.committed' });
  socket.message({ type: 'response.created', response: { id } });
  socket.message({ type: 'response.text.done', response_id: id, text });
  socket.message({ type: 'response.done', response: { id } });
}

// 【補足】setImmediate で 1 回分イベントループを回し、マイクロタスク（Promise の後続処理）を消化させる。
async function nextTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('PR #11369 monitor review reproduction', () => {
  // 【補足】R1-11（その 1）: 評価 1 回ごとに作り直す設定で、
  // 1. 1 回目の評価を完了 → 次の requestEvaluation() は false（作り直し開始、ソケット 2 を作る）。
  // 2. ソケット 2 が準備完了し、そのマイクロタスクも消化された「後」で server_error が届く。
  // 3. エラーはライフサイクルエラーとして 1 回だけ通知され、さらに新しいソケット 3 が作られる。
  // 4. ソケット 3 が準備完了すれば再び評価を受け付ける（true）。
  // 作り直し直後のエラーで監視が永久に止まらないことを確認する。
  it('R1-11: recovers when the recycled transport errors after its ready microtasks', async () => {
    const { monitor, sockets, callbacks } = await harness(1);
    expect(monitor.requestEvaluation()).toBe(true);
    complete(sockets[0]!, 'first');
    expect(monitor.requestEvaluation()).toBe(false);
    ready(sockets[1]!);
    await nextTurn();
    sockets[1]!.message({ type: 'error', error: { code: 'server_error' } });
    expect(callbacks.onLifecycleError).toHaveBeenCalledOnce();
    expect(monitor.requestEvaluation()).toBe(false);
    expect(sockets).toHaveLength(3);
    ready(sockets[2]!);
    await nextTurn();
    expect(monitor.requestEvaluation()).toBe(true);
  });

  // 【補足】R1-11（その 2）: 準備完了とエラーが同期的に（同じターン内で）連続して届く場合。
  // 回復中は何度 requestEvaluation() しても false（8 回とも拒否、多重の再接続も起きない）、
  // エラーを受けたソケット 2 は閉じられ（readyState=3）、ソケット 3 の準備完了後に再び受け付けること。
  // onResult が 1 回（最初の評価分）だけであることから、壊れた接続で評価結果を誤報告していないことも分かる。
  it('R1-11: recovers when ready and error arrive synchronously during recycling', async () => {
    const { monitor, sockets, callbacks } = await harness(1);
    expect(monitor.requestEvaluation()).toBe(true);
    complete(sockets[0]!, 'first');
    expect(monitor.requestEvaluation()).toBe(false);
    const second = sockets[1]!;
    ready(second);
    second.message({ type: 'error', error: { code: 'server_error' } });
    await nextTurn();
    const requests = Array.from({ length: 8 }, () =>
      monitor.requestEvaluation(),
    );
    expect(callbacks.onLifecycleError).toHaveBeenCalledOnce();
    expect(callbacks.onResult).toHaveBeenCalledOnce();
    expect(requests).toEqual(Array(8).fill(false));
    expect(second.readyState).toBe(3);
    expect(sockets).toHaveLength(3);
    ready(sockets[2]!);
    await nextTurn();
    expect(monitor.requestEvaluation()).toBe(true);
  });

  // 【補足】R1-26: 監視モデルのシステムプロンプトは元のプロトタイプから一字一句変えない（長さと SHA-256 ハッシュで固定）。
  // その上で、session.update では tools=[]・tool_choice='none' とし、監視モデルにツールを使わせない。
  // 監視モデルが 'Func_call:…' と出力しても、発火なし＋ignoredAction='function_call' として扱うだけで、
  // ツール名・意図・前置き文（'已记下' = 記録しました）はデバッグログにも送信データにも一切出さないこと（情報漏えい防止）。
  it('R1-26: preserves the prototype Func_call action without granting tool authority', async () => {
    const { monitor, sockets, callbacks } = await harness();
    const socket = sockets[0]!;
    expect(PROACTIVE_MONITOR_SYSTEM_PROMPT).toHaveLength(3496);
    expect(
      createHash('sha256')
        .update(PROACTIVE_MONITOR_SYSTEM_PROMPT)
        .digest('hex'),
    ).toBe('f54e454d494047f8b43651e58a9d36edb62267f5ba6f7bcfed7cc292c2f9e6f4');
    expect(
      socket.sent.find((entry) => entry['type'] === 'session.update'),
    ).toMatchObject({
      session: {
        tools: [],
        tool_choice: 'none',
        instructions: PROACTIVE_MONITOR_SYSTEM_PROMPT,
      },
    });
    const results: unknown[] = [];
    const debugResults: unknown[] = [];
    for (const [index, action] of [
      'wait',
      'Func_call:已记下\n{"name":"mind-map-generate_mindmap","intent":"private-intent-marker"}',
    ].entries()) {
      expect(monitor.requestEvaluation()).toBe(true);
      complete(socket, `action-${index}`, action);
      results.push(callbacks.onResult.mock.lastCall?.[0]);
      debugResults.push(
        callbacks.onDebug.mock.calls
          .filter(([event]) => event === 'proactive.monitor_result')
          .at(-1)?.[1],
      );
    }
    expect(results).toEqual([
      { triggered: false, summary: '', currentState: '' },
      {
        triggered: false,
        summary: '',
        currentState: '',
        ignoredAction: 'function_call',
      },
    ]);
    expect(debugResults).toEqual([
      {
        taskId: 'review-task',
        taskGeneration: 1,
        transportGeneration: 1,
        evaluation: 1,
        triggered: false,
      },
      {
        taskId: 'review-task',
        taskGeneration: 1,
        transportGeneration: 1,
        evaluation: 2,
        triggered: false,
        ignoredAction: 'function_call',
      },
    ]);
    expect(callbacks.onLifecycleError).not.toHaveBeenCalled();
    expect(JSON.stringify(callbacks.onDebug.mock.calls)).not.toContain(
      'mind-map-generate_mindmap',
    );
    for (const privateText of ['已记下', 'private-intent-marker']) {
      expect(JSON.stringify(callbacks.onDebug.mock.calls)).not.toContain(
        privateText,
      );
      expect(JSON.stringify(socket.sent)).not.toContain(privateText);
    }
  });

  // 【補足】R1-27: 画像入力の検証。次はすべて拒否され、ソケットに何も送られないこと:
  // 空文字 / JPEG でないデータ / 正しくない Base64 の末尾（'/9j/2R=='）/ 改行付きや '=' 不足の非正規 Base64 /
  // 終端マーカー（FF D9）のない JPEG / 上限サイズ（maxInputImageBytes）を超える JPEG。
  // 一方、最小の JPEG と、ちょうど上限サイズの JPEG は受け付ける（境界値テスト）。
  // 送信前に弾かないと、プロバイダー側エラーで接続が落ち、監視全体が止まってしまう。
  it('R1-27: rejects non-JPEG, noncanonical and oversized monitor image input', async () => {
    const { monitor, sockets } = await harness();
    const socket = sockets[0]!;
    // 【補足】上限ちょうどのバッファを作り、先頭に SOI（FF D8）、末尾に EOI（FF D9）マーカーを置いて「最大サイズの JPEG」にする。
    const maximum = Buffer.alloc(QWEN_REALTIME_LIMITS.maxInputImageBytes);
    maximum.set([0xff, 0xd8]);
    maximum.set([0xff, 0xd9], maximum.length - 2);
    const invalid = [
      '',
      Buffer.from('not a jpeg').toString('base64'),
      '/9j/2R==',
      '/9j/2Q==\n',
      '/9j/2Q=',
      Buffer.from([0xff, 0xd8, 0, 0]).toString('base64'),
      Buffer.concat([maximum, Buffer.from([0xff, 0xd9])]).toString('base64'),
    ];
    const countBefore = socket.sent.length;
    for (const image of invalid) expect(monitor.feedImage(image)).toBe(false);
    expect(socket.sent).toHaveLength(countBefore);
    expect(monitor.feedImage('/9j/2Q==')).toBe(true);
    expect(monitor.feedImage(maximum.toString('base64'))).toBe(true);
  });
});
