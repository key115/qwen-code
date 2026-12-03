/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ws-stream.ts の WsStream（ACP の WebSocket 下り送信ストリーム）の単体テスト。
// WsStream は acp-http/index.ts の WS 'upgrade' 処理で作られ、connection-registry.ts の接続に
// 登録されて JSON-RPC メッセージをクライアントへ送る。ここでは本物のソケットを使わず、
// EventEmitter ベースのモックで次を検証する:
//   1. send()/sendSerialized() の JSON 化・直列化と、結果（delivered/closed/outcome_unknown/failed）
//   2. close() の冪等性・close コード・onClose コールバック
//   3. 15 秒周期の ping/pong 死活監視（vi.useFakeTimers() で時間を進めて検証）
//   4. 送信失敗・ソケットエラー時に stderr まで壊れていても確実に閉じること
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { WsStream } from './ws-stream.js';

// Minimal WebSocket mock that implements the surface WsStream uses.
// 日本語
// WsStream が使う範囲（send/ping/close と 'close'/'error'/'pong' イベント）だけを実装した最小の WebSocket モック。
// 【補足】ws ライブラリの WebSocket は EventEmitter を継承しているので、emit('close') 等で
// 実ソケットのイベント発生を再現できる。send は即座にコールバックを呼ぶ＝「常に送信成功」の挙動。
class MockWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1; // OPEN （接続が開いている状態）
  sent: string[] = [];
  pinged = 0;
  closed = false;
  closeCode?: number;

  send(data: string, cb?: (err?: Error) => void) {
    this.sent.push(data);
    cb?.();
  }

  ping() {
    this.pinged++;
  }

  close(code?: number) {
    this.closed = true;
    this.closeCode = code;
  }
}

// 【補足】send のコールバックを即座に呼ばず保持しておくモック。テスト側が callback を任意の
// タイミングで呼べるので、「送信が受理されたが完了通知が来る前に close された」等の競合状態を再現できる。
// ws.send は (data, cb) と (data, options, cb) の 2 形式で呼ばれるため、最後の引数をコールバックとして扱う。
class ControlledWebSocket extends MockWebSocket {
  callback?: (err?: Error) => void;

  override send(data: string, ...args: unknown[]) {
    this.sent.push(data);
    const callback = args.at(-1);
    this.callback =
      typeof callback === 'function'
        ? (callback as (err?: Error) => void)
        : undefined;
  }
}

// 【補足】各テストで新しいモックを用意し、ハートビート（setInterval）を制御するため偽タイマーに切り替える。
describe('WsStream', () => {
  let ws: MockWebSocket;

  beforeEach(() => {
    ws = new MockWebSocket();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】基本動作: オブジェクトを JSON.stringify してそのまま ws.send に渡すこと。
  // `ws as never` はモックを WebSocket 型として渡すための型キャスト（テスト用の型エラー回避）。
  it('send() serializes message as JSON and delivers via ws.send', async () => {
    const stream = new WsStream(ws as never);
    await stream.send({ hello: 'world' });
    expect(ws.sent).toEqual(['{"hello":"world"}']);
    stream.close();
  });

  it('send() ignores the bus event id — no SSE `id:` framing on the WS wire', async () => {
    // WsStream.send accepts `id` only for TransportStream parity; WebSocket is
    // stateful and has no Last-Event-ID replay. The wire payload must be the
    // bare JSON message — if a refactor ever let the id leak into the frame it
    // would corrupt the WS protocol with SSE-specific framing.
    //
    // 日本語
    // WsStream.send が `id` を受け取るのは TransportStream（SSE と共通のインターフェース）と
    // 引数を揃えるためだけ。WebSocket はステートフルで Last-Event-ID によるリプレイが無い。
    // 送信内容は素の JSON メッセージでなければならない。もしリファクタで id がフレームに漏れると、
    // WS プロトコルに SSE 固有の書式（`id: 42` 行）が混ざって壊れてしまう。
    const stream = new WsStream(ws as never);
    await stream.send({ data: 1 }, 42);
    expect(ws.sent).toEqual(['{"data":1}']);
    expect(ws.sent[0]).not.toContain('id:');
    expect(ws.sent[0]).not.toContain('42');
    stream.close();
  });

  // 【補足】await せずに 2 件送っても、writeChain による直列化で送信順が保たれることを確認する。
  it('send() serializes writes sequentially (no interleaving)', async () => {
    const stream = new WsStream(ws as never);
    const p1 = stream.send({ seq: 1 });
    const p2 = stream.send({ seq: 2 });
    await Promise.all([p1, p2]);
    expect(ws.sent).toEqual(['{"seq":1}', '{"seq":2}']);
    stream.close();
  });

  // 【補足】close 後の send が永遠に pending にならず resolve すること（呼び出し側の await がハングしない）。
  it('send() resolves even after close (no hang)', async () => {
    const stream = new WsStream(ws as never);
    stream.close();
    // Should not hang or throw （ハングも例外も起きないこと）
    await stream.send({ after: 'close' });
    // Message not delivered (closed) （クローズ済みなのでメッセージは送られない）
    expect(ws.sent).toEqual([]);
  });

  // 【補足】sendSerialized は結果を DeliveryResult で返す。close 済みなら確実に未送信なので 'closed'。
  it('reports queued sends as closed when the stream is already closed', async () => {
    const stream = new WsStream(ws as never);
    stream.close();

    await expect(
      stream.sendSerialized(Buffer.from('{"ok":true}')),
    ).resolves.toBe('closed');
    expect(ws.sent).toEqual([]);
  });

  // 【補足】送信が ws.send に受理されたが完了コールバックが来る前に close() された場合、相手に届いたか
  // 分からないので 'outcome_unknown' になること。その後に遅れてコールバックが来ても状態は閉じたまま。
  // vi.waitFor で ws.send が呼ばれる（callback が設定される）まで待ってから close している。
  it('close() marks an active accepted send outcome unknown', async () => {
    const controlled = new ControlledWebSocket();
    const stream = new WsStream(controlled as never);
    const delivery = stream.sendSerialized(Buffer.from('{"ok":true}'));
    await vi.waitFor(() => expect(controlled.callback).toBeDefined());

    stream.close();
    await expect(delivery).resolves.toBe('outcome_unknown');

    controlled.callback?.();
    expect(stream.isClosed).toBe(true);
  });

  // 【補足】送信コールバックがエラー付きで呼ばれた（相手が切断した）場合も 'outcome_unknown' として閉じること。
  // その後に 'close' イベントが来ても二重処理で壊れないことも確認する。
  it('marks an accepted send outcome unknown when peer loss wins the callback race', async () => {
    const controlled = new ControlledWebSocket();
    const stream = new WsStream(controlled as never);
    const delivery = stream.sendSerialized(Buffer.from('{"ok":true}'));
    await vi.waitFor(() => expect(controlled.callback).toBeDefined());

    controlled.callback?.(new Error('socket closed'));
    await expect(delivery).resolves.toBe('outcome_unknown');
    expect(stream.isClosed).toBe(true);

    controlled.readyState = 3;
    controlled.emit('close');
    expect(stream.isClosed).toBe(true);
  });

  // 【補足】readyState=3（CLOSED）のソケットには ws.send を呼ばず、確実に未送信の 'closed' を返すこと。
  it('does not submit a queued send after the socket stops being open', async () => {
    const controlled = new ControlledWebSocket();
    controlled.readyState = 3;
    const stream = new WsStream(controlled as never);

    await expect(
      stream.sendSerialized(Buffer.from('{"ok":true}')),
    ).resolves.toBe('closed');
    expect(controlled.sent).toEqual([]);
    stream.close();
  });

  it('isClosed starts false, becomes true after close()', () => {
    const stream = new WsStream(ws as never);
    expect(stream.isClosed).toBe(false);
    stream.close();
    expect(stream.isClosed).toBe(true);
  });

  // 【補足】close() を何度呼んでも onClose は 1 回だけ、close コードは既定の 1000（正常終了）。
  it('close() is idempotent', () => {
    const onClose = vi.fn();
    const stream = new WsStream(ws as never, onClose);
    stream.close();
    stream.close();
    stream.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(ws.closeCode).toBe(1000);
  });

  // 【補足】リソース上限などで切断する場合、呼び出し側指定の close コード（1013 = Try Again Later）が使われること。
  it('uses the supplied resource-fatal close code', () => {
    const stream = new WsStream(ws as never);
    stream.close({ code: 1013, reason: 'Resource limit' });
    expect(ws.closeCode).toBe(1013);
  });

  it('close() calls onClose callback', () => {
    const onClose = vi.fn();
    const stream = new WsStream(ws as never, onClose);
    stream.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】既に閉じているソケットに close フレームを送ろうとしないこと（例外回避）。
  it('close() does not call ws.close if not OPEN', () => {
    ws.readyState = 3; // CLOSED （接続が閉じた状態）
    const stream = new WsStream(ws as never);
    stream.close();
    expect(ws.closed).toBe(false);
  });

  // 【補足】相手側からの切断（ws の 'close' イベント）でもストリームが閉じ、onClose で上位の後始末が走ること。
  it('ws "close" event triggers stream close', () => {
    const onClose = vi.fn();
    void new WsStream(ws as never, onClose);
    ws.emit('close');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】ソケットエラーでも同様にストリームを閉じること（エラー後の送信を防ぐ）。
  it('ws "error" event triggers stream close', () => {
    const onClose = vi.fn();
    void new WsStream(ws as never, onClose);
    ws.emit('error', new Error('test error'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】15 秒ごとに ping を送り、onHeartbeat（index.ts では接続のアイドル TTL 延長）を呼ぶこと。
  it('heartbeat sends ping every 15s and calls onHeartbeat', () => {
    const onHeartbeat = vi.fn();
    const _stream = new WsStream(ws as never, undefined, onHeartbeat);
    expect(ws.pinged).toBe(0);
    vi.advanceTimersByTime(15_000);
    expect(ws.pinged).toBe(1);
    expect(onHeartbeat).toHaveBeenCalledTimes(1);
    // pong 受信を模擬して、次の周期も生存扱いにする
    // Simulate pong to keep alive for next tick
    ws.emit('pong');
    vi.advanceTimersByTime(15_000);
    expect(ws.pinged).toBe(2);
    _stream.close();
  });

  // 【補足】close 後はハートビートのタイマーが止まり ping を送らないこと（タイマーのリーク防止）。
  it('heartbeat stops after close', () => {
    const stream = new WsStream(ws as never);
    stream.close();
    vi.advanceTimersByTime(30_000);
    expect(ws.pinged).toBe(0);
  });

  // 【補足】死活監視: ping を送った後、次の周期までに pong が来なければ相手が応答不能とみなして閉じる。
  it('dead connection detected via ping/pong (no pong → close)', () => {
    const onClose = vi.fn();
    void new WsStream(ws as never, onClose);

    // First tick: ping sent, alive flag set to false
    // 1 回目の周期: ping を送り、生存フラグ（alive）を false にする
    vi.advanceTimersByTime(15_000);
    expect(ws.pinged).toBe(1);

    // No pong received → second tick closes
    // pong を受け取っていない → 2 回目の周期で close される
    vi.advanceTimersByTime(15_000);
    expect(onClose).toHaveBeenCalled();
  });

  it('pong keeps connection alive', () => {
    const onClose = vi.fn();
    const _stream = new WsStream(ws as never, onClose);

    vi.advanceTimersByTime(15_000);
    expect(ws.pinged).toBe(1);

    // Simulate pong
    // pong 受信を模擬
    ws.emit('pong');

    vi.advanceTimersByTime(15_000);
    // Should NOT close — pong was received
    // close されないこと — pong を受け取っているため
    expect(onClose).not.toHaveBeenCalled();
    expect(ws.pinged).toBe(2);

    _stream.close();
  });

  // 【補足】送信コールバックがエラーを返したらストリームを閉じること（壊れたソケットへ送り続けない）。
  it('send() failure closes stream', async () => {
    const onClose = vi.fn();
    ws.send = (_data: string, cb?: (err?: Error) => void) => {
      cb?.(new Error('write failed'));
    };
    const stream = new WsStream(ws as never, onClose);
    await stream.send({ fail: true });
    expect(onClose).toHaveBeenCalled();
    expect(stream.isClosed).toBe(true);
  });

  // 【補足】ws.send が同期例外を投げた場合は 'failed' を返して閉じる。ログ出力先の stderr も
  // EPIPE で書けない状況（親プロセスが消えた等）を spyOn で再現し、ログ失敗に巻き込まれずに
  // 確実に閉じること、閉じた後の送信は 'closed' になることを確認する。
  it('closes after a synchronous send failure when stderr is unavailable', async () => {
    const onClose = vi.fn();
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => {
        throw new Error('write EPIPE');
      });
    ws.send = () => {
      throw new Error('socket send failed');
    };
    const stream = new WsStream(ws as never, onClose);

    try {
      await expect(
        stream.sendSerialized(Buffer.from('{"fail":true}')),
      ).resolves.toBe('failed');
      expect(stream.isClosed).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
      await expect(
        stream.sendSerialized(Buffer.from('{"after":"failure"}')),
      ).resolves.toBe('closed');
    } finally {
      stderrWrite.mockRestore();
    }
  });

  // 【補足】ソケットエラー時のログ出力で stderr が例外を投げても、イベントハンドラから例外が漏れず
  // （プロセスをクラッシュさせず）ストリームが閉じること。
  it('closes after a socket error when stderr is unavailable', () => {
    const onClose = vi.fn();
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => {
        throw new Error('write EPIPE');
      });
    const stream = new WsStream(ws as never, onClose);

    try {
      expect(() => ws.emit('error', new Error('socket failed'))).not.toThrow();
      expect(stream.isClosed).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      stderrWrite.mockRestore();
    }
  });
});
