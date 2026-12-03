/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { ConnectionRegistry } from './connection-registry.js';
import { AcpPreAttachBudget } from './pre-attach-budget.js';
import type { DeliveryResult, TransportStream } from './transport-stream.js';
import { WsStream } from './ws-stream.js';

// 【補足】このファイルの役割: connection-registry.ts（ACP-over-HTTP/WS の「論理接続」AcpConnection と、
// 接続にぶら下がるセッション単位のストリーム SessionBinding を管理する ConnectionRegistry）の単体テスト。
// 実際のネットワークは使わず、TransportStream インターフェースを実装した偽ストリームで送信内容とタイミングを制御する。
// 主な検証テーマ:
// 1. 状態スナップショット（診断用の集計、接続 id の秘匿）
// 2. ストリーム接続前に送られたフレームのバッファリングと、接続時の送出（bus id = イベント番号の保持）
// 3. 再接続（resume: Last-Event-ID 付き）時に、リングバッファ（ring）からの再送と id なし応答の順序を保つ遅延（deferral）
// 4. バッファ上限（フレーム数・バイト数・接続前予算 AcpPreAttachBudget）超過時のセッション/接続の退役（retire）
// 5. 送信結果が不明（outcome_unknown）なフレームを置き換えストリームへ引き継ぐ処理、再接続猶予（grace）タイマー
// 用語: SSE = Server-Sent Events（HTTP で一方向にイベントを流す仕組み）、bus id = イベントバス上の連番。
// 「id なしフレーム」は JSON-RPC の応答（session/prompt の結果など）で、リングバッファには入らない。

// 【補足】送信を即座に完了させる最も単純な偽ストリーム。送ったメッセージと id を sent に記録する。
// close() 後の sendSerialized は 'closed' を返す。
class FakeStream implements TransportStream {
  isClosed = false;
  /** Records every send so tests can assert the bus `id` is threaded. （bus の `id` が引き継がれているかテストで確認できるよう、すべての送信を記録する） */
  readonly sent: Array<{ message: unknown; id?: number }> = [];

  constructor(readonly kind: 'sse' | 'ws') {}

  async send(message: unknown, id?: number): Promise<void> {
    this.sent.push({ message, id });
  }

  async sendSerialized(payload: Buffer, id?: number): Promise<DeliveryResult> {
    this.sent.push({ message: JSON.parse(payload.toString('utf8')), id });
    return this.isClosed ? 'closed' : 'delivered';
  }

  close(): void {
    this.isClosed = true;
  }
}

// 【補足】sendSerialized の完了をテスト側から complete(result) で任意に決められる偽ストリーム（送信中の状態を作るため）。
class ControlledStream implements TransportStream {
  isClosed = false;
  private settle: ((result: DeliveryResult) => void) | undefined;

  constructor(readonly kind: 'sse' | 'ws' = 'sse') {}

  async send(): Promise<void> {}

  sendSerialized(): Promise<DeliveryResult> {
    return new Promise((resolve) => {
      this.settle = resolve;
    });
  }

  complete(result: DeliveryResult): void {
    this.settle?.(result);
  }

  close(): void {
    this.isClosed = true;
  }
}

// 【補足】送信内容は記録するが、完了は completeAll(result) を呼ぶまで保留する偽ストリーム。
// 「送ったが届いたか分からない（outcome_unknown）」状態で次のストリームに付け替える状況の再現に使う。
class PendingSessionStream implements TransportStream {
  isClosed = false;
  readonly sent: Array<{ message: unknown; id?: number }> = [];
  private readonly settles: Array<(result: DeliveryResult) => void> = [];

  readonly kind = 'sse' as const;

  async send(): Promise<void> {}

  sendSerialized(payload: Buffer, id?: number): Promise<DeliveryResult> {
    this.sent.push({ message: JSON.parse(payload.toString('utf8')), id });
    return new Promise((resolve) => this.settles.push(resolve));
  }

  completeAll(result: DeliveryResult): void {
    for (const settle of this.settles.splice(0)) settle(result);
  }

  close(): void {
    this.isClosed = true;
  }
}

// 【補足】`ws` ライブラリの WebSocket を模した偽物。send() の最後の引数（送信完了コールバック）を保存し、
// テストから callback を呼ぶまで送信完了を保留できる。WsStream を実ソケットなしで試すために使う。
class PendingWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  callback: ((err?: Error) => void) | undefined;

  send(_data: unknown, ...args: unknown[]): void {
    const callback = args.at(-1);
    this.callback =
      typeof callback === 'function'
        ? (callback as (err?: Error) => void)
        : undefined;
  }

  ping(): void {}

  close(): void {
    this.readyState = 3;
  }
}

// 【補足】この describe 名は getSnapshot だが、実際にはスナップショット以外のバッファリング・再送・上限の検証も多数含む。
describe('ConnectionRegistry.getSnapshot', () => {
  // 【補足】スナップショットが接続数・上限・ストリーム数・保留中のクライアント要求数を正しく数え、
  // 接続 id は先頭 8 文字だけを出して完全な id を含めないこと（接続 id は認証に使われるため漏らさない）。
  // ConnectionRegistry の第 3 引数 2 は同時接続数の上限。
  it('counts SSE streams and redacts full connection ids', () => {
    const registry = new ConnectionRegistry(undefined, undefined, 2);
    try {
      const conn = registry.create(true);
      expect(conn).toBeDefined();
      if (!conn) return;

      conn.attachConnStream(new FakeStream('sse'));
      conn.ownSession('sess-1');
      conn.attachSessionStream(
        'sess-1',
        new FakeStream('sse'),
        new AbortController(),
      );
      conn.pending.set('request-1', {
        sessionId: 'sess-1',
        bridgeRequestId: 'permission-1',
        kind: 'permission',
      });

      const snapshot = registry.getSnapshot();

      expect(snapshot).toMatchObject({
        connectionCount: 1,
        connectionCap: 2,
        connectionStreams: 1,
        sessionStreams: 1,
        sseStreams: 2,
        wsStreams: 0,
        pendingClientRequests: 1,
      });
      expect(snapshot.connections[0]).toMatchObject({
        connectionIdPrefix: conn.connectionId.slice(0, 8),
        fromLoopback: true,
        ownedSessionCount: 1,
        sessionBindingCount: 1,
        pendingClientRequests: 1,
      });
      expect(snapshot.connections[0]?.connectionIdPrefix).toHaveLength(8);
      expect(JSON.stringify(snapshot)).not.toContain(conn.connectionId);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】WebSocket は 1 本のストリームを接続全体と複数セッションで共有する。その場合ストリーム数は 1 と数え、
  // セッションの結び付き（binding）は 2 と数えること。
  it('counts a shared WebSocket stream once while tracking session bindings', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(false);
      expect(conn).toBeDefined();
      if (!conn) return;

      const stream = new FakeStream('ws');
      conn.attachConnStream(stream);
      conn.ownSession('sess-1');
      conn.attachSessionStream('sess-1', stream, new AbortController());
      conn.ownSession('sess-2');
      conn.attachSessionStream('sess-2', stream, new AbortController());

      const snapshot = registry.getSnapshot();

      expect(snapshot.connectionStreams).toBe(1);
      expect(snapshot.sessionStreams).toBe(2);
      expect(snapshot.wsStreams).toBe(1);
      expect(snapshot.sseStreams).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】再開でない（Last-Event-ID なし）通常の接続では、ストリーム接続前にバッファされた全フレームを
  // それぞれの bus id を保ったまま送出すること。
  it('non-resume attach flushes all pre-attach buffered frames WITH their bus id', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1'); // binding exists, no stream yet （結び付きはあるが、まだストリームは無い）
      // Buffered before any stream attaches (id-bearing + an id-less frame).
      // どのストリームも接続される前にバッファされる（id 付きと id なしのフレーム）。
      conn.sendSession('sess-1', { a: 1 }, 5);
      conn.sendSession('sess-1', { b: 2 }); // response frame, no bus id （応答フレーム。bus id なし）
      conn.sendSession('sess-1', { c: 3 }, 8);

      const stream = new FakeStream('sse');
      const binding = conn.attachSessionStream(
        'sess-1',
        stream,
        new AbortController(),
      );

      // Non-resume attach (no Last-Event-ID): flush EVERYTHING, each frame
      // keeping its id across the buffer → stream handoff (a regression to
      // `send(frame)` would drop the cursor for early §1.8 frames).
      // 再開でない接続（Last-Event-ID なし）: すべてを送出し、バッファ → ストリームの受け渡しで各フレームの id を保つ
      // （`send(frame)` に退行すると、初期の §1.8 フレームの再開位置カーソルが失われる）。
      expect(stream.sent).toEqual([
        { message: { a: 1 }, id: 5 },
        { message: { b: 2 }, id: undefined },
        { message: { c: 3 }, id: 8 },
      ]);
      // The binding no longer carries a `lastFlushedEventId` — the resume cursor
      // is the client's Last-Event-ID verbatim (see the resume test below).
      // 結び付きはもう `lastFlushedEventId` を持たない。再開カーソルはクライアントの Last-Event-ID そのもの（下の再開テスト参照）。
      expect(
        (binding as unknown as { lastFlushedEventId?: number })
          .lastFlushedEventId,
      ).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続単位の SSE ストリームだけがあり、セッション用ストリームがまだ無い間は、セッション宛てフレームを
  // 接続ストリームに流さずバッファに保持し、接続前予算（budget）を消費すること。セッションストリームが接続されたら
  // 送出され、予算が返却される（usedFrames が 0 に戻る）。
  it('keeps session frames buffered when only the connection SSE stream is live', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const connectionStream = new FakeStream('sse');
      conn.attachConnStream(connectionStream);
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      const eventDelivery = conn.sendSession('sess-1', { event: true }, 7);
      const replyDelivery = conn.sendSessionReply('sess-1', { reply: true });

      expect(connectionStream.sent).toEqual([]);
      expect(registry.getSnapshot()).toMatchObject({
        bufferedSessionFrames: 2,
        preAttachOwnedFrames: 2,
      });
      expect(budget.snapshot().usedFrames).toBe(2);

      const sessionStream = new FakeStream('sse');
      conn.attachSessionStream('sess-1', sessionStream, new AbortController());

      await expect(eventDelivery).resolves.toBe('delivered');
      await expect(replyDelivery).resolves.toBe('delivered');
      expect(sessionStream.sent).toEqual([
        { message: { event: true }, id: 7 },
        { message: { reply: true }, id: undefined },
      ]);
      expect(budget.snapshot().usedFrames).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】送信結果が確定しない（outcome_unknown）まま次のストリーム B、さらに C に付け替えられた場合、
  // 未確定の応答を新しいストリームへ引き継ぎ、確定するまで予算の借用（lease）を解放しないこと。
  // 最終的に C で delivered になって初めて予算が 0 に戻る。
  it('hands pending gap replies to a replacement session stream without releasing their leases', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      const first = conn.sendSessionReply('sess-1', { reply: 1 });
      const second = conn.sendSessionReply('sess-1', { reply: 2 });
      const streamA = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamA, new AbortController());
      expect(streamA.sent).toEqual([
        { message: { reply: 1 }, id: undefined },
        { message: { reply: 2 }, id: undefined },
      ]);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 2,
        pendingDeliveryFrames: 2,
      });

      const streamB = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamB, new AbortController());
      streamA.completeAll('outcome_unknown');
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 2,
        pendingDeliveryFrames: 2,
      });

      const streamC = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamC, new AbortController());
      streamB.completeAll('outcome_unknown');
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 2,
        pendingDeliveryFrames: 2,
      });
      streamC.completeAll('delivered');

      await expect(first).resolves.toBe('delivered');
      await expect(second).resolves.toBe('delivered');
      expect(streamC.sent).toEqual([
        { message: { reply: 1 }, id: undefined },
        { message: { reply: 2 }, id: undefined },
      ]);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 0,
        usedBytes: 0,
        pendingDeliveryFrames: 0,
      });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】ストリーム接続後に送った（live な）応答でも、結果が未確定のまま付け替えられたら新ストリームで送り直すこと。
  it('hands a pending live reply to a replacement session stream', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const streamA = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamA, new AbortController());

      const delivery = conn.sendSessionReply('sess-1', { reply: 'live' });
      expect(streamA.sent).toEqual([
        { message: { reply: 'live' }, id: undefined },
      ]);

      const streamB = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamB, new AbortController());
      streamA.completeAll('outcome_unknown');
      streamB.completeAll('delivered');

      await expect(delivery).resolves.toBe('delivered');
      expect(streamB.sent).toEqual([
        { message: { reply: 'live' }, id: undefined },
      ]);
      expect(registry.getSnapshot()).toMatchObject({
        preAttachOwnedFrames: 0,
        preAttachOwnedBytes: 0,
      });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】未確定の応答がある状態で先に切断（detach）され、その後に再開（Last-Event-ID=5）で新ストリームが来た場合、
  // 応答はバッファへ戻され、再送が bus id 7 を過ぎるまで（releaseDeferredSessionReplies）送出を遅らせること。
  it('buffers a pending live reply when disconnect precedes the replacement stream', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const streamA = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamA, new AbortController());

      const delivery = conn.sendSessionReply('sess-1', { reply: 'live' }, 7);
      streamA.close();
      streamA.completeAll('outcome_unknown');
      conn.detachSessionStream('sess-1', streamA, 10_000);
      await Promise.resolve();
      expect(registry.getSnapshot()).toMatchObject({
        bufferedSessionFrames: 1,
        pendingDeliveryFrames: 1,
        preAttachOwnedFrames: 1,
        preAttachOwnedBytes: Buffer.byteLength('{"reply":"live"}'),
      });
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 1,
        pendingDeliveryFrames: 1,
      });

      const streamB = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamB, new AbortController(), 5);
      expect(streamB.sent).toEqual([]);
      conn.releaseDeferredSessionReplies('sess-1', 7);
      streamB.completeAll('delivered');

      await expect(delivery).resolves.toBe('delivered');
      expect(streamB.sent).toEqual([
        { message: { reply: 'live' }, id: undefined },
      ]);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 0,
        usedBytes: 0,
        pendingDeliveryFrames: 0,
      });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】引き継いだ応答も、置き換えストリームのリング再送が終わる（endReplayDeferral）まで遅延させ、
  // 再送されるイベントより先に応答が届かないようにすること。
  it('defers handed-off gap replies behind a replacement stream replay', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      const delivery = conn.sendSessionReply('sess-1', { reply: true });
      const streamA = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamA, new AbortController());

      const streamB = new PendingSessionStream();
      conn.attachSessionStream('sess-1', streamB, new AbortController(), 5);
      streamA.completeAll('outcome_unknown');
      expect(streamB.sent).toEqual([]);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 1,
        pendingDeliveryFrames: 1,
      });

      conn.endReplayDeferral('sess-1', 5);
      streamB.completeAll('delivered');
      await expect(delivery).resolves.toBe('delivered');
      expect(streamB.sent).toEqual([
        { message: { reply: true }, id: undefined },
      ]);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 0,
        usedBytes: 0,
        pendingDeliveryFrames: 0,
      });
    } finally {
      registry.dispose();
    }
  });

  it('on resume, skips id-bearing buffered frames (ring owns them) AND defers id-less replies until flushBufferedSessionFrames (post-replay order)', () => {
    // Two regressions in one path:
    //  (1) silent-frame-loss: a frame sent to the dead socket (id below the
    //      buffer's ids, above the client cursor) must come back via ring
    //      replay — so the buffer must NOT flush bus events on resume.
    //  (2) out-of-order completion: an id-less `session/prompt` result buffered
    //      during the gap must NOT be flushed at attach (it would arrive BEFORE
    //      the ring replays the content chunks that preceded it). It's deferred
    //      and released by the pump after `replay_complete`.
    //
    // 日本語
    // 1 つの経路にある 2 つの退行（regression）を検証する:
    //  (1) フレームの無言の消失: 死んだソケットに送られたフレーム（id がバッファ内の id より小さく、クライアントの
    //      カーソルより大きい）はリング再送で戻ってこなければならない。だから再開時にバッファから bus イベントを送出してはならない。
    //  (2) 完了の順序逆転: 切断の隙間にバッファされた id なしの `session/prompt` 結果を接続時に送出してはならない
    //      （それより前の内容チャンクをリングが再送するより先に届いてしまう）。結果は遅延され、
    //      `replay_complete` の後にイベント送出ループ（pump）が解放する。
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');
      // Gap buffer holds two bus events (ids 6, 7) and one id-less reply.
      // 隙間のバッファには bus イベント 2 つ（id 6, 7）と id なしの応答 1 つがある。
      conn.sendSession('sess-1', { a: 1 }, 6);
      conn.sendSession('sess-1', { reply: true }); // JSON-RPC reply, no bus id （JSON-RPC の応答。bus id なし）
      conn.sendSession('sess-1', { c: 3 }, 7);

      const stream = new FakeStream('sse');
      // Client resumes from id 3 (it never saw frame 4, lost in-flight).
      // クライアントは id 3 から再開する（送信途中で失われたフレーム 4 は見ていない）。
      conn.attachSessionStream('sess-1', stream, new AbortController(), 3);

      // At attach: NOTHING is sent. Bus events (6,7) belong to the ring replay;
      // the id-less reply is deferred so it can't jump ahead of replayed content.
      // 接続時: 何も送られない。bus イベント（6,7）はリング再送の担当で、id なしの応答は再送内容を追い越さないよう遅延される。
      expect(stream.sent).toEqual([]);

      // The pump calls this once the replay boundary passes → the deferred
      // reply is released, after the (replayed) content chunks.
      // 再送の境界を過ぎたら pump がこれを呼ぶ → 遅延していた応答が、（再送された）内容チャンクの後に解放される。
      conn.flushBufferedSessionFrames('sess-1');
      expect(stream.sent).toEqual([
        { message: { reply: true }, id: undefined },
      ]);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】送出時点でストリームが既に閉じていたら、フレームを捨てずバッファに残し、次の接続で届けること。
  it('flushBufferedSessionFrames leaves frames buffered when the stream is already closed (no drop onto a dead socket)', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');
      conn.sendSession('sess-1', { reply: true }); // id-less reply （id なしの応答）

      const s1 = new FakeStream('sse');
      // Resume attach defers the id-less reply into the buffer (s1 stays empty).
      // 再開での接続は id なしの応答をバッファに遅延させる（s1 は空のまま）。
      conn.attachSessionStream('sess-1', s1, new AbortController(), 3);
      expect(s1.sent).toEqual([]);

      // Socket dies before the pump reaches the replay boundary.
      // pump が再送の境界に達する前にソケットが死ぬ。
      s1.close();
      conn.flushBufferedSessionFrames('sess-1');
      expect(s1.sent).toEqual([]); // nothing dropped onto the dead stream （死んだストリームには何も送らない）

      // The reply is still buffered: a fresh reconnect (non-resume) delivers it.
      // 応答はまだバッファにある: 新しい再接続（再開でない）がそれを届ける。
      conn.detachSessionStream('sess-1', s1, 10_000);
      const s2 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s2, new AbortController());
      expect(s2.sent).toEqual([{ message: { reply: true }, id: undefined }]);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続前バッファがセッションのフレーム上限（256）を超えたら、古いフレームを黙って捨てるのではなく、
  // そのセッションだけを退役（結び付きを削除）させ、送信結果を 'failed' にすること。接続自体は生かす。
  // 黙って捨てるとクライアントが欠落に気付けないため、明示的に失敗させる設計。
  it('retires the exact session instead of silently evicting a pre-attach frame', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      for (let i = 0; i < 256; i++) {
        void conn.sendSession('sess-1', { chunk: i }, i);
      }
      await expect(
        conn.sendSession('sess-1', { chunk: 256 }, 256),
      ).resolves.toBe('failed');
      expect(conn.sessions.has('sess-1')).toBe(false);
      expect(conn.destroyed).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】セッション退役時に呼ぶ切り離しコールバック（onDetach）が例外を投げても、その例外を封じ込め、
  // セッションの削除は完了し、接続はレジストリに残ること。
  it('contains a throwing detach callback during session resource failure', async () => {
    const onDetach = vi.fn(() => {
      throw new Error('detach failed');
    });
    const registry = new ConnectionRegistry(undefined, onDetach);
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');
      for (let i = 0; i < 256; i++) {
        void conn.sendSession('sess-1', { chunk: i }, i);
      }

      await expect(
        conn.sendSession('sess-1', { chunk: 256 }, 256),
      ).resolves.toBe('failed');
      expect(onDetach).toHaveBeenCalledOnce();
      expect(conn.sessions.has('sess-1')).toBe(false);
      expect(registry.get(conn.connectionId)).toBe(conn);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続単位（sendConn）のバッファが上限に達した場合は、接続全体を退役させ、レジストリから外すこと。
  it('retires the connection when its connection-scoped stream reaches the hard frame cap', async () => {
    const registry = new ConnectionRegistry(undefined, undefined, 2);
    try {
      const conn = registry.create(true);
      if (!conn) return;
      for (let i = 0; i < 256; i++) void conn.sendConn({ reply: i });
      await expect(conn.sendConn({ reply: 256 })).resolves.toBe('failed');
      expect(registry.get(conn.connectionId)).toBeUndefined();
      expect(conn.destroyed).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続が溢れで退役したら、送信待ちだった全フレームの受領コールバックに discarded（破棄）を通知し、
  // delivered は 1 回も呼ばないこと（呼び出し側が「届いた」と誤解しないため）。
  it('discards every provisional receipt when overflow retires a connection', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const delivered = vi.fn();
      const discarded = vi.fn();
      for (let i = 0; i < 256; i++) {
        void conn.sendConn({ reply: i }, { delivered, discarded });
      }
      await expect(
        conn.sendConn({ reply: 256 }, { delivered, discarded }),
      ).resolves.toBe('failed');
      expect(delivered).not.toHaveBeenCalled();
      expect(discarded).toHaveBeenCalledTimes(257);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】フレーム数だけでなく、接続前に保持するシリアライズ済みペイロードのバイト数にも上限（ここでは 1024）があり、
  // 超えたら接続を退役させること（巨大なメッセージによるメモリ消費を防ぐ）。
  it('bounds retained serialized payload bytes before stream attachment', async () => {
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      undefined,
      1024,
      1024,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      await expect(conn.sendConn({ value: 'x'.repeat(2048) })).resolves.toBe(
        'failed',
      );
      expect(conn.destroyed).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続全体のフレーム上限（第 6 引数 = 2）は、複数セッションのバッファの合計に対して適用されること。
  // セッションごとには余裕があっても、合計が上限を超えたら接続ごと退役する。
  it('enforces the connection frame cap across distinct session streams', async () => {
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      undefined,
      2,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      for (const sessionId of ['sess-1', 'sess-2', 'sess-3']) {
        conn.ownSession(sessionId);
        conn.getOrCreateSession(sessionId);
      }
      void conn.sendSession('sess-1', { first: true });
      void conn.sendSession('sess-2', { second: true });

      await expect(
        conn.sendSession('sess-3', { overflow: true }),
      ).resolves.toBe('failed');
      expect(registry.get(conn.connectionId)).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】バイト上限の境界値テスト。ちょうど上限のバイト数は受け入れ、さらに 1 フレーム（'x'）追加すると失敗すること。
  it('accepts the exact byte limit and rejects the next byte', async () => {
    const exactFrame = { value: 'exact' };
    const exactBytes = Buffer.byteLength(JSON.stringify(exactFrame));
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      undefined,
      1024,
      exactBytes,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      void conn.sendConn(exactFrame);
      expect(registry.getSnapshot().preAttachOwnedBytes).toBe(exactBytes);
      await expect(conn.sendConn('x')).resolves.toBe('failed');
      expect(conn.destroyed).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】バッファ時点でフレームを JSON にシリアライズして保持するので、その後に元オブジェクトを書き換えても
  // 送出される内容は変わらないこと（参照を持ち続けると、後の変更が混入してしまう）。
  it('freezes a buffered frame at serialization time', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const frame = { value: 'before' };
      void conn.sendConn(frame);
      frame.value = 'after';
      const stream = new FakeStream('sse');
      conn.attachConnStream(stream);
      expect(stream.sent).toEqual([
        { message: { value: 'before' }, id: undefined },
      ]);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】自己参照を持つオブジェクトは JSON.stringify できない。独立したセッションストリームでのシリアライズ失敗は
  // そのセッションだけを退役させ、接続は残すこと（被害範囲を最小にする）。
  it('limits a live session serialization failure to its independent stream', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.attachSessionStream(
        'sess-1',
        new FakeStream('sse'),
        new AbortController(),
      );
      const frame: { self?: unknown } = {};
      frame.self = frame;
      await expect(conn.sendSession('sess-1', frame)).resolves.toBe('failed');
      expect(conn.sessions.has('sess-1')).toBe(false);
      expect(registry.get(conn.connectionId)).toBe(conn);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】BigInt（JSON 化で例外）や undefined（JSON 化結果が文字列にならない）のようなシリアライズ不能なフレームでは、
  // バッファの所有者であるそのセッションだけを退役させること。
  it.each([
    ['BigInt', { value: 1n }],
    ['undefined', undefined],
  ])(
    'retires the exact buffered owner for an unserializable %s frame',
    async (_, frame) => {
      const registry = new ConnectionRegistry();
      try {
        const conn = registry.create(true);
        if (!conn) return;
        conn.ownSession('sess-1');
        conn.getOrCreateSession('sess-1');

        await expect(conn.sendSession('sess-1', frame)).resolves.toBe('failed');
        expect(conn.sessions.has('sess-1')).toBe(false);
        expect(registry.get(conn.connectionId)).toBe(conn);
      } finally {
        registry.dispose();
      }
    },
  );

  // 【補足】AcpPreAttachBudget はデーモン全体で 1 つの予算で、複数ワークスペースのレジストリで共有されること。
  // 予算を超えた側（secondary）の接続だけが退役し、他方（primary）は影響を受けない。dispose で予算が返却される。
  it('shares the daemon budget across workspace registries', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 2, maxBytes: 1024 });
    const primary = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    const secondary = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const primaryConn = primary.create(true);
      const secondaryConn = secondary.create(true);
      if (!primaryConn || !secondaryConn) return;
      void primaryConn.sendConn({ source: 'primary' });
      void secondaryConn.sendConn({ source: 'secondary' });
      expect(budget.snapshot().usedFrames).toBe(2);

      await expect(
        secondaryConn.sendConn({ source: 'overflow' }),
      ).resolves.toBe('failed');
      expect(secondary.get(secondaryConn.connectionId)).toBeUndefined();
      expect(primary.get(primaryConn.connectionId)).toBe(primaryConn);
      expect(budget.snapshot().usedFrames).toBe(1);

      primary.dispose();
      expect(budget.snapshot().usedFrames).toBe(0);
    } finally {
      primary.dispose();
      secondary.dispose();
    }
  });

  // 【補足】フレーム数だけでなくバイト数の予算もレジストリ間で共有されること。
  it('shares the daemon byte budget across workspace registries', async () => {
    const frame = { value: 'payload' };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    const budget = new AcpPreAttachBudget({ maxFrames: 10, maxBytes: bytes });
    const primary = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    const secondary = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const primaryConn = primary.create(true);
      const secondaryConn = secondary.create(true);
      if (!primaryConn || !secondaryConn) return;
      void primaryConn.sendConn(frame);

      await expect(secondaryConn.sendConn(frame)).resolves.toBe('failed');
      expect(secondary.get(secondaryConn.connectionId)).toBeUndefined();
      expect(primary.get(primaryConn.connectionId)).toBe(primaryConn);
      expect(budget.snapshot().usedBytes).toBe(bytes);
    } finally {
      primary.dispose();
      secondary.dispose();
    }
  });

  // 【補足】送信中（結果未確定）のフレームがある接続を削除しても、送信が実際に決着するまで予算の借用（lease）を保持すること。
  // 早く返すと、実際にはまだメモリを使っているのに予算上は空いているように見えてしまう。
  it('keeps a lease until an in-flight delivery settles after teardown', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const delivery = conn.sendConn({ buffered: true });
      const stream = new ControlledStream();
      conn.attachConnStream(stream);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 1,
        pendingDeliveryFrames: 1,
      });

      registry.delete(conn.connectionId);
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 1,
        pendingDeliveryFrames: 1,
      });

      stream.complete('closed');
      await expect(delivery).resolves.toBe('closed');
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 0,
        usedBytes: 0,
        pendingDeliveryFrames: 0,
      });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続単位のストリームが送信完了前に閉じた場合、応答をバッファへ戻し（再キュー）、次のストリームで送り直すこと。
  // その間は delivered / discarded のどちらの通知もしない（まだ結果が決まっていないため）。
  it('requeues a connection reply when its live stream closes before delivery', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const first = new ControlledStream();
      conn.attachConnStream(first);
      const delivered = vi.fn();
      const discarded = vi.fn();
      const frame = { id: 42, result: { ok: true } };
      const delivery = conn.sendConn(frame, { delivered, discarded });

      first.close();
      first.complete('closed');
      await vi.waitFor(() =>
        expect(registry.getSnapshot().bufferedConnectionFrames).toBe(1),
      );
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 1,
        usedBytes: Buffer.byteLength(JSON.stringify(frame)),
      });
      expect(delivered).not.toHaveBeenCalled();
      expect(discarded).not.toHaveBeenCalled();

      const replacement = new FakeStream('sse');
      conn.attachConnStream(replacement);
      await expect(delivery).resolves.toBe('delivered');
      expect(replacement.sent).toEqual([
        { message: { id: 42, result: { ok: true } }, id: undefined },
      ]);
      expect(delivered).toHaveBeenCalledOnce();
      expect(discarded).not.toHaveBeenCalled();
      expect(budget.snapshot()).toMatchObject({
        usedFrames: 0,
        usedBytes: 0,
        pendingDeliveryFrames: 0,
      });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】セッションを閉じて同じ id で作り直した後に、古いストリームの送信が決着した場合、
  // 決着は元の（古い）結び付きの所有フレーム数に反映され、新しい結び付きの数には影響しないこと。
  it('settles a pending delivery against its original session binding', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const original = conn.getOrCreateSession('sess-1');
      const originalDelivery = conn.sendSession('sess-1', { original: true });
      const stream = new ControlledStream();
      conn.attachSessionStream('sess-1', stream, new AbortController());

      conn.closeSessionStream('sess-1');
      conn.ownSession('sess-1');
      const replacement = conn.getOrCreateSession('sess-1');
      const replacementDelivery = conn.sendSession('sess-1', {
        replacement: true,
      });
      expect(original.ownedFrames).toBe(1);
      expect(replacement.ownedFrames).toBe(1);

      stream.complete('closed');
      await expect(originalDelivery).resolves.toBe('closed');
      expect(original.ownedFrames).toBe(0);
      expect(replacement.ownedFrames).toBe(1);
      expect(budget.snapshot().usedFrames).toBe(1);

      conn.closeSessionStream('sess-1');
      await expect(replacementDelivery).resolves.toBe('closed');
      expect(budget.snapshot().usedFrames).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】セッション所有権の「識別子（identity）」の検証群。非同期処理の途中でセッションが閉じられた後に、
  // 古い処理が所有権を確定（commit）してしまう競合を防ぐ仕組み。
  // ここでは、セッションを閉じた時点で所有権に墓標（tombstone）が付き、閉じる前に取得した識別子では確定できないこと。
  it('tombstones session ownership before teardown callbacks can re-enter', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');
      const identity = conn.captureSessionOwnershipIdentity('sess-1');

      conn.closeSessionStream('sess-1');

      expect(conn.canCommitSessionOwnership('sess-1', identity)).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】同じセッションについて 2 つの識別子を取得し、1 つ目で確定 → セッションを閉じた後、
  // 遅れてきた 2 つ目（deferred）は確定できないこと。すべて解放した後に取得し直した識別子は世代（generation）0 から使える。
  it('rejects a deferred ownership grant after the same session was closed', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const first = conn.captureSessionOwnershipIdentity('sess-1');
      const deferred = conn.captureSessionOwnershipIdentity('sess-1');

      expect(conn.canCommitSessionOwnership('sess-1', first)).toBe(true);
      conn.getOrCreateSession('sess-1');
      conn.ownSession('sess-1');
      conn.releaseSessionOwnershipIdentity('sess-1', first);
      conn.closeSessionStream('sess-1');

      expect(conn.canCommitSessionOwnership('sess-1', deferred)).toBe(false);
      conn.releaseSessionOwnershipIdentity('sess-1', deferred);

      const replacement = conn.captureSessionOwnershipIdentity('sess-1');
      expect(conn.canCommitSessionOwnership('sess-1', replacement)).toBe(true);
      expect(replacement.generation).toBe(0);
      conn.releaseSessionOwnershipIdentity('sess-1', replacement);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】session/close の処理中（closingSessions に含まれる）は、所有権の確定を拒否すること。
  it('rejects an ownership commit while session/close is in flight', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const identity = conn.captureSessionOwnershipIdentity('sess-1');
      conn.closingSessions.add('sess-1');

      expect(conn.canCommitSessionOwnership('sess-1', identity)).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】WebSocket は接続とセッションで 1 本のストリームを共有するため、セッション側のバッファ溢れでも
  // （セッション用ストリームがまだ遅延接続されていない段階なら）接続全体を退役させること。
  it('treats session overflow as connection-fatal on a shared WebSocket before lazy attachment', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');
      for (let i = 0; i < 256; i++) {
        void conn.sendSession('sess-1', { chunk: i }, i);
      }
      conn.attachConnStream(new ControlledStream('ws'));

      await expect(
        conn.sendSession('sess-1', { chunk: 256 }, 256),
      ).resolves.toBe('failed');
      expect(registry.get(conn.connectionId)).toBeUndefined();
      expect(conn.destroyed).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続は WebSocket でも、セッションが独立した SSE ストリームで接続されているなら、
  // そのセッションの失敗はセッションだけを退役させ、WebSocket 接続は閉じないこと。
  it('limits an independently attached SSE session without closing its WebSocket connection', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.attachConnStream(new FakeStream('ws'));
      conn.ownSession('sess-1');
      const sessionStream = new FakeStream('sse');
      conn.attachSessionStream('sess-1', sessionStream, new AbortController());
      const frame: { self?: unknown } = {};
      frame.self = frame;

      await expect(conn.sendSession('sess-1', frame)).resolves.toBe('failed');
      expect(conn.sessions.has('sess-1')).toBe(false);
      expect(registry.get(conn.connectionId)).toBe(conn);
      expect(conn.destroyed).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】SSE セッションストリームが切り離された（再接続猶予中の）状態でも同様に、セッションだけを退役させること。
  it('limits a detached SSE session without closing its WebSocket connection', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const connectionStream = new FakeStream('ws');
      conn.attachConnStream(connectionStream);
      conn.ownSession('sess-1');
      const sessionStream = new FakeStream('sse');
      conn.attachSessionStream('sess-1', sessionStream, new AbortController());
      conn.detachSessionStream('sess-1', sessionStream, 10_000);
      const frame: { self?: unknown } = {};
      frame.self = frame;

      await expect(conn.sendSession('sess-1', frame)).resolves.toBe('failed');
      expect(conn.sessions.has('sess-1')).toBe(false);
      expect(registry.get(conn.connectionId)).toBe(conn);
      expect(connectionStream.isClosed).toBe(false);
      expect(conn.destroyed).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】ここから「暫定受領（provisional receipt）」の検証。sendConn の第 2 引数に delivered / discarded /
  // outcomeUnknown のコールバックを渡すと、フレームの最終的な運命が 1 回だけ通知される。
  // 呼び出し側はこれで「クライアントに届いたか」に応じて後処理（例: セッション作成の確定/取り消し）を行う。
  // このテスト: 送信完了より先に接続が削除されたら discarded を通知し、後から送信が成功しても delivered は呼ばないこと。
  it('discards a live provisional receipt when teardown beats delivery', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const stream = new ControlledStream();
      conn.attachConnStream(stream);
      const delivered = vi.fn();
      const discarded = vi.fn();
      const send = conn.sendConn(
        { sessionId: 'provisional' },
        { delivered, discarded },
      );

      registry.delete(conn.connectionId);
      await vi.waitFor(() => expect(discarded).toHaveBeenCalledOnce());
      expect(delivered).not.toHaveBeenCalled();

      stream.complete('delivered');
      await expect(send).resolves.toBe('delivered');
      expect(discarded).toHaveBeenCalledOnce();
      expect(delivered).not.toHaveBeenCalled();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】送信結果が不明（outcome_unknown）で outcomeUnknown コールバックが無い場合は、届いた可能性があるので
  // delivered 扱いで確定すること（届いているのに取り消すより安全側と判断）。
  it('commits a provisional receipt when local delivery is ambiguous', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const stream = new ControlledStream();
      conn.attachConnStream(stream);
      const delivered = vi.fn();
      const discarded = vi.fn();
      const send = conn.sendConn(
        { sessionId: 'provisional' },
        { delivered, discarded },
      );

      stream.complete('outcome_unknown');
      await expect(send).resolves.toBe('outcome_unknown');
      expect(delivered).toHaveBeenCalledOnce();
      expect(discarded).not.toHaveBeenCalled();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続削除後でも送信中のフレームは結果を待ち、結果が不明なら outcomeUnknown だけを通知すること
  // （削除時に一律 discarded にしてしまわない）。
  it('lets an ambiguous delivery settle before destroy discards receipts', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const stream = new ControlledStream();
      conn.attachConnStream(stream);
      const delivered = vi.fn();
      const discarded = vi.fn();
      const outcomeUnknown = vi.fn();
      const send = conn.sendConn(
        { sessionId: 'provisional' },
        { delivered, discarded, outcomeUnknown },
      );

      registry.delete(conn.connectionId);
      stream.complete('outcome_unknown');
      await expect(send).resolves.toBe('outcome_unknown');
      expect(outcomeUnknown).toHaveBeenCalledOnce();
      expect(delivered).not.toHaveBeenCalled();
      expect(discarded).not.toHaveBeenCalled();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】本物の WsStream と偽 WebSocket を使う。送信完了コールバックが来る前に接続が削除された場合、
  // 結果は outcome_unknown となり outcomeUnknown を 1 回だけ通知し、遅れて届いたコールバックで二重通知しないこと。
  // `socket as never` は偽物を WebSocket 型として渡すための強制キャスト。
  it('preserves an active WebSocket receipt when close makes delivery ambiguous', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const socket = new PendingWebSocket();
      conn.attachConnStream(new WsStream(socket as never));
      const delivered = vi.fn();
      const discarded = vi.fn();
      const outcomeUnknown = vi.fn();
      const send = conn.sendConn(
        { sessionId: 'provisional' },
        { delivered, discarded, outcomeUnknown },
      );
      await vi.waitFor(() => expect(socket.callback).toBeDefined());

      registry.delete(conn.connectionId);

      await expect(send).resolves.toBe('outcome_unknown');
      expect(outcomeUnknown).toHaveBeenCalledOnce();
      expect(delivered).not.toHaveBeenCalled();
      expect(discarded).not.toHaveBeenCalled();
      socket.callback?.();
      expect(outcomeUnknown).toHaveBeenCalledOnce();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】相手の切断がまず送信コールバックのエラーとして届き、その後 close イベントが来る順序でも、
  // 結果は outcome_unknown として扱い（エラー＝未着とは断定できない）、接続はレジストリから外れること。
  it('preserves an active WebSocket receipt when peer loss reaches the send callback first', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const socket = new PendingWebSocket();
      conn.attachConnStream(
        new WsStream(socket as never, () => registry.delete(conn.connectionId)),
      );
      const delivered = vi.fn();
      const discarded = vi.fn();
      const outcomeUnknown = vi.fn();
      const send = conn.sendConn(
        { sessionId: 'provisional' },
        { delivered, discarded, outcomeUnknown },
      );
      await vi.waitFor(() => expect(socket.callback).toBeDefined());

      socket.callback?.(new Error('socket closed'));
      socket.readyState = 3;
      socket.emit('close');

      await expect(send).resolves.toBe('outcome_unknown');
      expect(outcomeUnknown).toHaveBeenCalledOnce();
      expect(delivered).not.toHaveBeenCalled();
      expect(discarded).not.toHaveBeenCalled();
      expect(registry.get(conn.connectionId)).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続単位の応答フレームがシリアライズ不能（BigInt / 自己参照）でも、失敗はその 1 フレームに留め、
  // 接続・所有セッション・各セッションの中断シグナルには影響しないこと。
  // 'live' はストリーム接続済み、'buffered' はストリーム未接続（バッファ行き）の場合。
  // 2 つ目のケースは即時実行関数 `(() => {...})()` で自己参照オブジェクトをその場で作っている。
  it.each([
    ['live', { value: 1n }],
    [
      'buffered',
      (() => {
        const frame: { self?: unknown } = {};
        frame.self = frame;
        return frame;
      })(),
    ],
  ])(
    'contains a %s connection response serialization failure to one frame',
    async (mode, frame) => {
      const registry = new ConnectionRegistry();
      try {
        const conn = registry.create(true);
        if (!conn) return;
        for (const sessionId of ['sess-1', 'sess-2']) {
          conn.ownSession(sessionId);
          conn.getOrCreateSession(sessionId);
        }
        if (mode === 'live') conn.attachConnStream(new FakeStream('sse'));

        await expect(conn.sendConn(frame)).resolves.toBe('failed');
        expect(registry.get(conn.connectionId)).toBe(conn);
        expect(conn.destroyed).toBe(false);
        expect(conn.ownedSessions).toEqual(new Set(['sess-1', 'sess-2']));
        expect(conn.sessions.get('sess-1')?.abort.signal.aborted).toBe(false);
        expect(conn.sessions.get('sess-2')?.abort.signal.aborted).toBe(false);
      } finally {
        registry.dispose();
      }
    },
  );

  // 【補足】delivered コールバックが例外を投げても送信結果は 'delivered' で決着し、予算も返却されること。
  it('settles delivery when a delivered receipt callback throws', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 1, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const delivery = conn.sendConn(
        { reply: true },
        {
          delivered: () => {
            throw new Error('delivered callback failed');
          },
          discarded: vi.fn(),
        },
      );

      conn.attachConnStream(new FakeStream('sse'));

      await expect(delivery).resolves.toBe('delivered');
      expect(budget.snapshot().usedFrames).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】discarded コールバックが例外を投げても接続削除は例外を外に出さず完了し、送信結果は 'closed' になること。
  it('continues teardown when a discarded receipt callback throws', async () => {
    const registry = new ConnectionRegistry();
    const conn = registry.create(true);
    if (!conn) return;
    const delivery = conn.sendConn(
      { reply: true },
      {
        delivered: vi.fn(),
        discarded: () => {
          throw new Error('discarded callback failed');
        },
      },
    );

    expect(() => registry.delete(conn.connectionId)).not.toThrow();
    await expect(delivery).resolves.toBe('closed');
    registry.dispose();
  });

  // 【補足】再入（re-entry）対策の検証。JSON.stringify は toJSON() やプロパティの getter を呼ぶので、
  // シリアライズ中に任意のコードが走り、接続の削除やストリーム付け替えが起こり得る。
  // ここでは toJSON() の中で接続を削除し、シリアライズ後に接続の同一性を再確認して 'closed' にすること、予算を残さないことを確認する。
  it('revalidates connection identity after serialization re-entry', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const frame = {
        toJSON: () => {
          registry.delete(conn.connectionId);
          return { stale: true };
        },
      };
      await expect(conn.sendConn(frame)).resolves.toBe('closed');
      expect(budget.snapshot()).toMatchObject({ usedFrames: 0, usedBytes: 0 });
      expect(registry.get(conn.connectionId)).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】toJSON ではなく getter（Object.defineProperty で定義）の中で接続を削除する版。同様に 'closed' になること。
  it('revalidates connection identity after getter re-entry', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const frame = Object.defineProperty({}, 'value', {
        enumerable: true,
        get: () => {
          registry.delete(conn.connectionId);
          return 'stale';
        },
      });

      await expect(conn.sendConn(frame)).resolves.toBe('closed');
      expect(budget.snapshot()).toMatchObject({ usedFrames: 0, usedBytes: 0 });
      expect(registry.get(conn.connectionId)).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】シリアライズ中に新しいストリームが接続された場合、古い前提で作ったフレームを新ストリームに送らないこと。
  it('rejects a buffered frame when serialization re-entry replaces its stream', async () => {
    const budget = new AcpPreAttachBudget({ maxFrames: 4, maxBytes: 1024 });
    const registry = new ConnectionRegistry(
      undefined,
      undefined,
      2,
      30 * 60_000,
      budget,
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const replacement = new FakeStream('sse');
      const frame = Object.defineProperty({}, 'value', {
        enumerable: true,
        get: () => {
          conn.attachConnStream(replacement);
          return 'stale';
        },
      });

      await expect(conn.sendConn(frame)).resolves.toBe('closed');
      expect(replacement.sent).toEqual([]);
      expect(budget.snapshot()).toMatchObject({ usedFrames: 0, usedBytes: 0 });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】シリアライズ中にストリームが付け替えられた後、そのシリアライズが例外を投げても、
  // 古いフレームの失敗で新しいストリーム（と接続）を壊さないこと。
  it('does not fail a replacement stream when stale serialization re-entry throws', async () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      const replacement = new FakeStream('sse');
      const frame = {
        toJSON: () => {
          conn.attachConnStream(replacement);
          throw new Error('stale serialization failed');
        },
      };

      await expect(conn.sendConn(frame)).resolves.toBe('closed');
      expect(conn.destroyed).toBe(false);
      expect(conn.connStream).toBe(replacement);
    } finally {
      registry.dispose();
    }
  });

  it('detachSessionStream is a no-op for a stale stream after reclaim (identity guard)', () => {
    // The CONTRACT at the attach site marks this guard load-bearing: once a
    // reclaim installs s2, the OLD stream s1 closing must NOT tear down or
    // re-arm grace on the fresh binding — that would be frame loss
    // indistinguishable from a network drop.
    // attach 側の CONTRACT コメントは、このガードが不可欠だと明記している: 再取得（reclaim）で s2 が設置された後に、
    // 古いストリーム s1 が閉じても、新しい結び付きを壊したり猶予タイマーを再設定したりしてはならない。
    // そうなるとネットワーク切断と区別できないフレーム消失が起きる。
    // 【補足】vi.useFakeTimers() で setTimeout などを偽の時計に置き換え、advanceTimersByTime で時間を進めて検証する。
    vi.useFakeTimers();
    const detached: string[] = [];
    const registry = new ConnectionRegistry(undefined, (sid) =>
      detached.push(sid),
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController());
      conn.detachSessionStream('sess-1', s1, 10_000); // grace armed for s1 （s1 の猶予タイマーが設定される）
      const s2 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s2, new AbortController()); // reclaim （再取得する）
      const graceAfterReclaim = conn.sessions.get('sess-1')?.graceTimer;
      expect(graceAfterReclaim).toBeUndefined(); // reclaim cleared the timer （再取得でタイマーが解除された）

      // The stale s1 close arrives late — must be a pure no-op.
      // 古い s1 の close が遅れて届く。完全に何もしないことが求められる。
      conn.detachSessionStream('sess-1', s1, 10_000);
      expect(conn.sessions.get('sess-1')?.stream).toBe(s2); // s2 still bound （s2 がまだ結び付いている）
      expect(conn.sessions.get('sess-1')?.graceTimer).toBeUndefined(); // no re-arm （タイマーの再設定なし）
      expect(conn.ownsSession('sess-1')).toBe(true);

      // And no teardown fires from the stale close.
      // そして古い close による後片付けも発火しない。
      vi.advanceTimersByTime(20_000);
      expect(detached).not.toContain('sess-1');
      expect(conn.sessions.get('sess-1')?.stream).toBe(s2);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】ストリーム切断（detach）後も猶予時間（grace window, ここでは 10 秒）の間はセッションの所有権と実行中の
  // プロンプトを維持し（再接続に備える）、猶予が切れたら所有権を外し、プロンプトを中断し、onDetach を呼ぶこと。
  it('detachSessionStream keeps ownership/prompt across the grace window, then tears down on expiry', () => {
    vi.useFakeTimers();
    const detached: string[] = [];
    const registry = new ConnectionRegistry(undefined, (sid) =>
      detached.push(sid),
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const stream = new FakeStream('sse');
      const binding = conn.attachSessionStream(
        'sess-1',
        stream,
        new AbortController(),
      );
      const promptAbort = new AbortController();
      binding.promptAbort = promptAbort;

      // Transport-level close → detach with grace (NOT teardown).
      // トランスポート層の close → 猶予付きの切り離し（後片付けではない）。
      conn.detachSessionStream('sess-1', stream, 10_000);
      expect(conn.ownsSession('sess-1')).toBe(true);
      expect(conn.sessions.has('sess-1')).toBe(true);
      expect(promptAbort.signal.aborted).toBe(false); // prompt survives （プロンプトは生き残る）
      expect(binding.stream).toBeUndefined(); // frames buffer until reconnect （再接続までフレームはバッファされる）

      // No reconnect within the window → full teardown.
      // 猶予内に再接続が無い → 完全な後片付け。
      vi.advanceTimersByTime(10_000);
      expect(conn.ownsSession('sess-1')).toBe(false);
      expect(conn.sessions.has('sess-1')).toBe(false);
      expect(promptAbort.signal.aborted).toBe(true);
      expect(detached).toContain('sess-1');
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】リモート（非ループバック）接続で preserveRunningPromptsOnDisconnect が有効な場合、切断猶予を過ぎても
  // 実行中のプロンプトを中断せず保持すること（長時間のバックグラウンド処理を切断で失わないため）。
  // その際、ワークフロー承認（他クライアントの投票待ち）は一時停止（suspend）し、プロンプトが終わった
  // （promptSettled）時点で所有権を外し、保留要求を消し、承認を再開（resume）して onDetach を呼ぶ。
  // 3 ケース: 保留中の投票なし / 他者が発起した投票を見ているだけ / 自分が発起した投票。
  it.each([
    'no pending vote',
    'an observed workflow vote',
    'its own workflow vote',
  ] as const)(
    'keeps a remote prompt beyond disconnect grace with %s',
    (pending) => {
      vi.useFakeTimers();
      const detached = vi.fn();
      const registry = new ConnectionRegistry(undefined, detached);
      try {
        const conn = registry.create(false)!;
        conn.preserveRunningPromptsOnDisconnect = true;
        conn.ownSession('remote-session');
        const stream = new FakeStream('sse');
        const binding = conn.attachSessionStream(
          'remote-session',
          stream,
          new AbortController(),
        );
        const running = new AbortController();
        binding.promptAbort = running;
        const resume = vi.fn();
        const suspend = vi.fn(() => resume);
        binding.suspendWorkflowApprovals = suspend;
        if (pending !== 'no pending vote') {
          binding.clientId = 'observer';
          conn.pending.set('workflow-vote', {
            sessionId: 'remote-session',
            bridgeRequestId: 'workflow-vote',
            kind: 'permission',
            backgroundWorkflowApproval: {
              originatorClientId:
                pending === 'its own workflow vote' ? 'observer' : 'originator',
            },
          });
        }
        conn.detachSessionStream('remote-session', stream, 10_000);
        expect(suspend).not.toHaveBeenCalled();
        vi.advanceTimersByTime(31 * 60_000);
        expect(running.signal.aborted).toBe(false);
        expect(registry.get(conn.connectionId)).toBe(conn);
        expect(conn.ownsSession('remote-session')).toBe(true);
        expect(detached).not.toHaveBeenCalled();
        expect(suspend).toHaveBeenCalledTimes(1);
        expect(resume).not.toHaveBeenCalled();
        binding.promptAbort = undefined;
        conn.promptSettled('remote-session');
        expect(conn.ownsSession('remote-session')).toBe(false);
        expect(conn.pending.size).toBe(0);
        expect(resume).toHaveBeenCalledTimes(1);
        expect(detached).toHaveBeenCalled();
      } finally {
        registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】保持されていたプロンプトのセッションにクライアントが再接続したら、一時停止していたワークフロー承認を再開し、
  // プロンプトは中断されないこと。
  it('restores remote workflow approvals when a preserved prompt reconnects', () => {
    vi.useFakeTimers();
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(false)!;
      conn.preserveRunningPromptsOnDisconnect = true;
      conn.ownSession('remote-session');
      const stream = new FakeStream('sse');
      const binding = conn.attachSessionStream(
        'remote-session',
        stream,
        new AbortController(),
      );
      binding.promptAbort = new AbortController();
      const resume = vi.fn();
      binding.suspendWorkflowApprovals = vi.fn(() => resume);

      conn.detachSessionStream('remote-session', stream, 10_000);
      vi.advanceTimersByTime(10_000);
      conn.attachSessionStream(
        'remote-session',
        new FakeStream('sse'),
        new AbortController(),
      );
      expect(resume).toHaveBeenCalledTimes(1);
      expect(binding.promptAbort.signal.aborted).toBe(false);
      expect(binding.resumeWorkflowApprovals).toBeUndefined();
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】ツール実行の許可待ち（permission）で止まっているプロンプトは、保持設定があっても猶予切れで後片付けすること。
  // 許可を答える入口（接続）が無くなった以上、永遠に進まないため。保留中の許可要求は放棄コールバック（第 1 引数）に渡される。
  it('tears down a permission-blocked prompt at grace expiry instead of preserving it', () => {
    vi.useFakeTimers();
    const abandoned: string[] = [];
    const detached = vi.fn();
    const registry = new ConnectionRegistry((req) => {
      abandoned.push(req.bridgeRequestId);
      return true;
    }, detached);
    try {
      const conn = registry.create(false)!;
      conn.preserveRunningPromptsOnDisconnect = true;
      conn.ownSession('remote-session');
      const stream = new FakeStream('sse');
      const binding = conn.attachSessionStream(
        'remote-session',
        stream,
        new AbortController(),
      );
      const running = new AbortController();
      binding.promptAbort = running;
      // A permission vote registered while the stream was live: once the
      // entrance is revoked it can never arrive, so the prompt must not be
      // preserved across the disconnect.
      // ストリームが生きている間に登録された許可の投票: 入口が取り消されたらその回答は二度と届かないので、
      // このプロンプトを切断後も保持してはならない。
      conn.pending.set('bridge-req-1', {
        sessionId: 'remote-session',
        bridgeRequestId: 'bridge-req-1',
        kind: 'permission',
      });
      conn.detachSessionStream('remote-session', stream, 10_000);
      vi.advanceTimersByTime(10_000);
      expect(abandoned).toEqual(['bridge-req-1']);
      expect(conn.ownsSession('remote-session')).toBe(false);
      expect(running.signal.aborted).toBe(true);
      expect(detached).toHaveBeenCalled();
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】猶予時間内に再接続すれば、予定されていた後片付けタイマーが解除され、所有権もプロンプトも維持されること。
  it('attachSessionStream within the grace window reclaims (cancels the pending teardown)', () => {
    vi.useFakeTimers();
    const detached: string[] = [];
    const registry = new ConnectionRegistry(undefined, (sid) =>
      detached.push(sid),
    );
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      const binding = conn.attachSessionStream(
        'sess-1',
        s1,
        new AbortController(),
      );
      const promptAbort = new AbortController();
      binding.promptAbort = promptAbort;

      conn.detachSessionStream('sess-1', s1, 10_000);
      // Reconnect within grace.
      // 猶予内に再接続する。
      const s2 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s2, new AbortController());

      // Past the original grace — teardown must NOT fire (timer cleared).
      // 元の猶予時間を過ぎても後片付けは発火しない（タイマーは解除済み）。
      vi.advanceTimersByTime(20_000);
      expect(conn.ownsSession('sess-1')).toBe(true);
      expect(promptAbort.signal.aborted).toBe(false);
      expect(detached).not.toContain('sess-1');
      expect(conn.sessions.get('sess-1')?.stream).toBe(s2);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it('buffers events produced during the detach gap and flushes them exactly once on reattach', () => {
    // End-to-end of the PR's core value prop at the registry layer: detach →
    // produce gap events (no stream attached → buffered) → reattach → the gap
    // events flush exactly once, in order. (A resuming reattach instead leaves
    // id-bearing frames to the ring replay — covered by the resume test above.)
    // レジストリ層での、この PR の中核的な価値の端から端までの確認: 切り離し → 隙間でイベント発生
    // （ストリームが無いのでバッファされる）→ 再接続 → 隙間のイベントがちょうど 1 回、順番どおりに送出される。
    // （再開としての再接続では、id 付きフレームはリング再送に任せる。それは上の再開テストで扱っている。）
    vi.useFakeTimers();
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController());

      // Transport-level close → detach with grace; stream is gone, ownership
      // and the binding survive so subsequent frames buffer.
      // トランスポート層の close → 猶予付きの切り離し。ストリームは無くなるが、所有権と結び付きは残るので以降のフレームはバッファされる。
      conn.detachSessionStream('sess-1', s1, 10_000);
      expect(conn.sessions.get('sess-1')?.stream).toBeUndefined();

      // Gap events arrive while detached — they must buffer, not drop.
      // 切り離し中に隙間のイベントが届く。捨てずにバッファしなければならない。
      conn.sendSession('sess-1', { chunk: 'a' }, 10);
      conn.sendSession('sess-1', { chunk: 'b' }, 11);
      expect(s1.sent).toEqual([]); // old stream is gone — nothing leaks to it （古いストリームはもう無い。そこへは何も漏れない）

      // Non-resume reattach (no Last-Event-ID) → flush the whole gap buffer once.
      // 再開でない再接続（Last-Event-ID なし）→ 隙間のバッファ全体を 1 回だけ送出する。
      const s2 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s2, new AbortController());
      expect(s2.sent).toEqual([
        { message: { chunk: 'a' }, id: 10 },
        { message: { chunk: 'b' }, id: 11 },
      ]);

      // The buffer is drained — a second reattach delivers nothing again.
      // バッファは空になっている。2 回目の再接続では何も再送されない。
      const s3 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s3, new AbortController());
      expect(s3.sent).toEqual([]);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it('defers an out-of-band reply that finishes DURING the replay window until replay_complete (sendSessionReply + replayPending)', () => {
    // wenshao MsOpj: the gap-buffer deferral alone isn't enough — a prompt that
    // finishes AFTER the resumptive attach but BEFORE replay drains would, via
    // the plain live-send path, overtake replay frames not yet sent. The
    // `replayPending` flag keeps `sendSessionReply` deferring through that
    // window too.
    // wenshao MsOpj（レビュー指摘の識別子）: 隙間バッファでの遅延だけでは足りない。再開としての接続の後、
    // 再送が終わる前に完了したプロンプトは、通常の即時送信経路を通るとまだ送られていない再送フレームを追い越してしまう。
    // `replayPending` フラグにより、その期間も `sendSessionReply` は遅延を続ける。
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      // Resumptive attach (cursor present) → replayPending armed.
      // 再開としての接続（カーソルあり）→ replayPending が立つ。
      const s = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s, new AbortController(), 5);

      // A prompt finishes mid-replay → out-of-band reply. Must NOT be sent yet.
      // 再送の途中でプロンプトが終わる → 帯域外の応答。まだ送ってはならない。
      conn.sendSessionReply('sess-1', { promptResult: true });
      expect(s.sent).toEqual([]);

      // The pump replays content (bus events) live, in order.
      // pump が内容（bus イベント）を順番どおりにそのまま再送する。
      conn.sendSession('sess-1', { chunk: 'a' }, 6);
      conn.sendSession('sess-1', { chunk: 'b' }, 7);
      expect(s.sent).toEqual([
        { message: { chunk: 'a' }, id: 6 },
        { message: { chunk: 'b' }, id: 7 },
      ]);

      // replay_complete → flush deferred reply AFTER the replayed content, and
      // clear replayPending.
      // replay_complete → 遅延していた応答を再送内容の後に送出し、replayPending を下ろす。
      conn.flushBufferedSessionFrames('sess-1');
      expect(s.sent).toEqual([
        { message: { chunk: 'a' }, id: 6 },
        { message: { chunk: 'b' }, id: 7 },
        { message: { promptResult: true }, id: undefined },
      ]);

      // Past the boundary, a later reply is delivered live (no longer deferred).
      // 境界を過ぎた後の応答は即時に送られる（もう遅延されない）。
      conn.sendSessionReply('sess-1', { later: true });
      expect(s.sent.at(-1)).toEqual({
        message: { later: true },
        id: undefined,
      });
    } finally {
      registry.dispose();
    }
  });

  it('hasRecoverableSession() is true while a session grace timer is armed, so the connection reaper treats it as active', () => {
    // wenshao MsOpl: a detached-but-recoverable session (graceTimer armed,
    // stream undefined) must count as connection activity, else the conn reaper
    // can delete the whole connection mid SESSION_GRACE_MS and 404 the resume.
    // wenshao MsOpl: 切り離されたが回復可能なセッション（graceTimer が設定され、stream が undefined）は
    // 接続の活動として数えなければならない。さもないと接続の掃除役（reaper）が SESSION_GRACE_MS の途中で
    // 接続全体を削除し、再開要求が 404 になってしまう。
    vi.useFakeTimers();
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController());
      expect(conn.hasLiveSessionStream()).toBe(true);
      expect(conn.hasRecoverableSession()).toBe(false);

      // Transport close → detach with grace: no live stream, but recoverable.
      // トランスポートの close → 猶予付きの切り離し: 生きたストリームは無いが回復可能。
      conn.detachSessionStream('sess-1', s1, 10_000);
      expect(conn.hasLiveSessionStream()).toBe(false);
      expect(conn.hasRecoverableSession()).toBe(true);

      // Reclaim within grace → no longer in a grace window.
      // 猶予内に再取得 → もう猶予期間中ではない。
      const s2 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s2, new AbortController());
      expect(conn.hasRecoverableSession()).toBe(false);
      expect(conn.hasLiveSessionStream()).toBe(true);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】再開が途中で中断された後に、カーソルなしの新規再接続が来たら replayPending を下ろすこと。
  // 下ろさないと、来るはずのない再送境界を待って応答が永遠に送られなくなる。
  it('clears replayPending on a fresh re-attach after an aborted resume (MsyIq/MylZ4) — a later reply is delivered live, not stranded behind a replay boundary that never arrives', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      // Resumptive attach arms replayPending.
      // 再開としての接続で replayPending が立つ。
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController(), 5);
      expect(conn.sessions.get('sess-1')?.replayPending).toBe(true);

      // The resume is aborted before replay_complete (the normal reclaim path
      // skips the flush, so no boundary clears the flag). A FRESH reconnect with
      // no cursor must reset it from the current attach mode.
      // replay_complete の前に再開が中断される（通常の再取得経路は送出を省くので、フラグを下ろす境界が来ない）。
      // カーソルなしの新規再接続は、今回の接続モードに基づいてフラグをリセットしなければならない。
      const s2 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s2, new AbortController());
      expect(conn.sessions.get('sess-1')?.replayPending).toBe(false);

      // A later prompt result reaches the wire immediately — not buffered behind
      // a replay boundary this live-only subscription will never emit.
      // 後のプロンプト結果は即座に送信される。ライブのみの購読では決して来ない再送境界の後ろにバッファされたりしない。
      conn.sendSessionReply('sess-1', { promptResult: true });
      expect(s2.sent).toEqual([
        { message: { promptResult: true }, id: undefined },
      ]);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】再開で遅延が有効になったときだけ、診断用の痕跡（breadcrumb）を stderr に 1 行出し、新規接続では何も出さないこと。
  // process.stderr.write を spyOn + mockImplementation で横取りし、出力内容を検査する。
  it('logs a stderr breadcrumb when a resume arms replay deferral, and stays silent on a fresh connect', () => {
    const registry = new ConnectionRegistry();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      // Fresh connect (no cursor): nothing to defer → no breadcrumb.
      // 新規接続（カーソルなし）: 遅延するものが無い → 痕跡は出さない。
      conn.attachSessionStream(
        'sess-1',
        new FakeStream('sse'),
        new AbortController(),
      );
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('replay deferral armed'),
        ),
      ).toBe(false);

      // Resumptive attach (cursor present): arming the deferral logs once with
      // the session id and the cursor it resumed from.
      // 再開としての接続（カーソルあり）: 遅延を有効にすると、セッション id と再開元カーソルを含めて 1 回ログに出す。
      conn.attachSessionStream(
        'sess-1',
        new FakeStream('sse'),
        new AbortController(),
        5,
      );
      const armed = stderr.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('replay deferral armed'));
      expect(armed).toHaveLength(1);
      expect(armed[0]).toContain('from id 5');
    } finally {
      stderr.mockRestore();
      registry.dispose();
    }
  });

  // 【補足】応答には「アンカー（anchor）」= 応答が生成された時点のイベントバスの先頭 id が付く。
  // 遅延された応答は、pump がアンカーの id までのイベントを実際に送り終えるまで（releaseDeferredSessionReplies）保持されること。
  // replay_complete の時点では、アンカーが再送範囲を超えている応答はまだ出さない（後続のライブイベントより先に出てしまうため）。
  it('holds a deferred reply until the pump delivers through its anchor (MsyIt) — a result produced during a slow replay lands after live tail content, not at replay_complete', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      // Resume from cursor 5 while the turn is STILL running: its tail content
      // (ids 8,9) will arrive as LIVE events AFTER replay_complete.
      // ターンがまだ実行中のままカーソル 5 から再開する: 末尾の内容（id 8,9）は replay_complete の後にライブイベントとして届く。
      const s = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s, new AbortController(), 5);

      // Replay redelivers the in-ring content (ids 6,7); the pump releases any
      // replies it has caught up to after each frame.
      // 再送はリング内の内容（id 6,7）を届け直す。pump は各フレームの後、追いついた分の応答を解放する。
      conn.sendSession('sess-1', { chunk: 6 }, 6);
      conn.releaseDeferredSessionReplies('sess-1', 6);
      conn.sendSession('sess-1', { chunk: 7 }, 7);
      conn.releaseDeferredSessionReplies('sess-1', 7);

      // The prompt finishes mid-replay, anchored to the bus head (9) — two tail
      // events (8,9) are still to come.
      // 再送の途中でプロンプトが終わり、bus の先頭（9）にアンカーされる。末尾のイベント 2 つ（8,9）はまだ来ていない。
      conn.sendSessionReply('sess-1', { promptResult: true }, 9);
      expect(s.sent).toEqual([
        { message: { chunk: 6 }, id: 6 },
        { message: { chunk: 7 }, id: 7 },
      ]);

      // replay_complete releases only replies anchored within the replayed range
      // (≤ 7). The reply (anchor 9) must STAY deferred — flushing it here is
      // exactly the MsyIt reordering bug.
      // replay_complete が解放するのは、再送範囲内（≤ 7）にアンカーされた応答だけ。この応答（アンカー 9）は遅延したままで
      // なければならない。ここで送出してしまうのが、まさに MsyIt の順序逆転バグである。
      conn.endReplayDeferral('sess-1', 7);
      expect(conn.sessions.get('sess-1')?.replayPending).toBe(false);
      const hasReply = () =>
        s.sent.some(
          (f) => (f.message as { promptResult?: boolean }).promptResult,
        );
      expect(hasReply()).toBe(false);

      // Live tail flows; the reply waits until id 9 is actually delivered.
      // ライブの末尾が流れる。応答は id 9 が実際に届けられるまで待つ。
      conn.sendSession('sess-1', { chunk: 8 }, 8);
      conn.releaseDeferredSessionReplies('sess-1', 8);
      expect(hasReply()).toBe(false);

      conn.sendSession('sess-1', { chunk: 9 }, 9);
      conn.releaseDeferredSessionReplies('sess-1', 9);
      expect(s.sent).toEqual([
        { message: { chunk: 6 }, id: 6 },
        { message: { chunk: 7 }, id: 7 },
        { message: { chunk: 8 }, id: 8 },
        { message: { chunk: 9 }, id: 9 },
        { message: { promptResult: true }, id: undefined },
      ]);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】再送完了後でも、先に遅延された応答（アンカー 9）が待っている間は、後の応答（アンカー 10）も先に出さないこと。
  // 応答同士の順序も保つ（ウォーターマーク = 送信済みの最大 id で解放を制御する）。
  it('does not let a later reply overtake an earlier watermark-gated reply after replay completes', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      const stream = new FakeStream('sse');
      conn.attachSessionStream('sess-1', stream, new AbortController(), 5);

      void conn.sendSessionReply('sess-1', { first: true }, 9);
      conn.endReplayDeferral('sess-1', 7);
      expect(stream.sent).toEqual([]);

      void conn.sendSessionReply('sess-1', { second: true }, 10);
      expect(stream.sent).toEqual([]);

      conn.releaseDeferredSessionReplies('sess-1', 9);
      expect(stream.sent).toEqual([
        { message: { first: true }, id: undefined },
      ]);

      conn.releaseDeferredSessionReplies('sess-1', 10);
      expect(stream.sent).toEqual([
        { message: { first: true }, id: undefined },
        { message: { second: true }, id: undefined },
      ]);
    } finally {
      registry.dispose();
    }
  });

  it('releases ALL deferred replies at replay_complete when the replay evicted frames (state_resync_required) — no cascading freeze on an unreachable anchor', () => {
    // doudouOUC's cascading-freeze: a reply anchored ABOVE the surviving range
    // (its anchor event was evicted from the ring on overflow) would otherwise
    // wait for an id the pump never delivers — and because `sendSessionReply`
    // gates inline delivery on an EMPTY buffer, every later reply piles up
    // behind it forever. When the replay carried a `state_resync_required`, the
    // ordering guarantee is void, so endReplayDeferral must release everything.
    // doudouOUC 指摘の連鎖的な固まり（cascading-freeze）: 残っている範囲より上にアンカーされた応答（アンカーのイベントが
    // 溢れでリングから追い出された）は、pump が決して届けない id を待ち続けてしまう。しかも `sendSessionReply` は
    // バッファが空のときだけ即時送信するので、以降の応答がすべてその後ろに永遠に積み上がる。再送に
    // `state_resync_required`（状態の再同期が必要）が含まれていたなら順序保証はもう無効なので、endReplayDeferral はすべてを解放しなければならない。
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');

      const s = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s, new AbortController(), 5); // resume （再開する）

      // Two replies anchored at id 9 — but the ring evicted everything, so no
      // event with id ≥ 9 will ever be delivered.
      // id 9 にアンカーされた応答が 2 つ。だがリングはすべて追い出したので、id ≥ 9 のイベントは決して届かない。
      conn.sendSessionReply('sess-1', { promptResult: true }, 9);
      conn.sendSessionReply('sess-1', { second: true }, 9);
      expect(s.sent).toEqual([]); // both deferred （両方とも遅延）

      // replay_complete WITH eviction (lastReplayed 4 < anchor 9): release all.
      // 追い出しありの replay_complete（最後に再送した 4 < アンカー 9）: すべて解放する。
      conn.endReplayDeferral('sess-1', 4, true);
      expect(s.sent).toEqual([
        { message: { promptResult: true }, id: undefined },
        { message: { second: true }, id: undefined },
      ]);

      // Cascade broken: buffer empty + replayPending cleared → a later reply
      // reaches the wire immediately instead of stranding.
      // 連鎖が断たれた: バッファは空 + replayPending は下りた → 後の応答は取り残されず即座に送信される。
      conn.sendSessionReply('sess-1', { third: true });
      expect(s.sent).toContainEqual({
        message: { third: true },
        id: undefined,
      });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】アンカーの無い応答は、再送中はウォーターマークによる解放の対象にせず（分岐 A）、
  // 再送境界で replayPending が下りたら無条件に解放する（分岐 B）ことを確認する。
  it('holds an UNANCHORED deferred reply during replay (Branch A) and releases it once the boundary clears replayPending (Branch B) (M3w6e)', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      conn.getOrCreateSession('sess-1');
      const s = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s, new AbortController(), 5); // replayPending （replayPending が立つ）

      // An unanchored reply (anchorId undefined — the getSessionLastEventId
      // teardown-race fallback) buffered during replay.
      // 再送中にバッファされた、アンカーなしの応答（anchorId が undefined。後片付けとの競合時に
      // getSessionLastEventId が値を返せなかった場合のフォールバック）。
      conn.sendSessionReply('sess-1', { promptResult: true });

      // Branch A: replayPending true → a watermark release must NOT emit it
      // (releasing mid-replay would risk landing it ahead of replay content).
      // 分岐 A: replayPending が true → ウォーターマークによる解放ではこれを出してはならない
      // （再送の途中で解放すると、再送内容より先に届くおそれがある）。
      conn.releaseDeferredSessionReplies('sess-1', 99);
      expect(s.sent).toEqual([]);

      // Branch B: the boundary clears replayPending → the unanchored reply is
      // released unconditionally.
      // 分岐 B: 境界で replayPending が下りる → アンカーなしの応答は無条件に解放される。
      conn.endReplayDeferral('sess-1', 5);
      expect(s.sent).toEqual([
        { message: { promptResult: true }, id: undefined },
      ]);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】接続の猶予切れフラグ（connGraceExpired）は、再接続で猶予タイマーを解除するときにリセットされること。
  // 古い「期限切れ」の判定が次の猶予期間に持ち越されて、誤って接続が掃除されるのを防ぐ。
  it('clearGraceTimer resets connGraceExpired so a stale expiry verdict cannot carry into a new window (M3w6f)', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      // Simulate the conn grace timer having fired earlier.
      // 以前に接続の猶予タイマーが発火したことを模擬する。
      conn.connGraceExpired = true;
      // A reconnect (attachConnStream) cancels the pending reap via clearGraceTimer.
      // 再接続（attachConnStream）が clearGraceTimer 経由で予定されていた掃除を取り消す。
      conn.attachConnStream(new FakeStream('sse'));
      expect(conn.connGraceExpired).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】セッションの再取得猶予が切れたとき onSessionGraceExpired が 1 回呼ばれること。
  // これをきっかけに、遅延されていた接続の掃除が実行される（呼び出し側は index.ts の接続管理）。
  it('invokes onSessionGraceExpired when a session reclaim grace expires (drives the deferred connection reap, MsyIs)', () => {
    vi.useFakeTimers();
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController());

      const onExpired = vi.fn();
      conn.onSessionGraceExpired = onExpired;

      conn.detachSessionStream('sess-1', s1, 10_000);
      expect(onExpired).not.toHaveBeenCalled();

      vi.advanceTimersByTime(10_000);
      expect(onExpired).toHaveBeenCalledTimes(1);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】猶予切れの後片付けは setTimeout から直接呼ばれるので、そこで例外が漏れると捕まえる場所が無く、
  // Node.js プロセス（デーモン）ごと落ちてしまう。onDetach が例外を投げても飲み込むことを確認する。
  it('grace-expiry teardown swallows a throwing detach callback (MylZ8) — the setTimeout never crashes the process', () => {
    vi.useFakeTimers();
    const onDetach = vi.fn(() => {
      throw new Error('boom');
    });
    const registry = new ConnectionRegistry(undefined, onDetach);
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController());
      conn.detachSessionStream('sess-1', s1, 10_000);

      // Grace expiry → closeSessionStream → teardownBinding → onDetach throws.
      // The try/catch must contain it so the bare setTimeout can't take the
      // daemon down.
      // 猶予切れ → closeSessionStream → teardownBinding → onDetach が例外を投げる。
      // try/catch がそれを封じ込めないと、むき出しの setTimeout がデーモンを落としてしまう。
      expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
      expect(onDetach).toHaveBeenCalled();
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】onSessionGraceExpired コールバックが例外を投げても同様に飲み込み、後片付け自体は完了していること。
  it('grace-expiry swallows a throwing onSessionGraceExpired callback (M4i9z) — the setTimeout never crashes the process', () => {
    vi.useFakeTimers();
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(true);
      if (!conn) return;
      conn.ownSession('sess-1');
      const s1 = new FakeStream('sse');
      conn.attachSessionStream('sess-1', s1, new AbortController());
      const onExpired = vi.fn(() => {
        throw new Error('boom');
      });
      conn.onSessionGraceExpired = onExpired;
      conn.detachSessionStream('sess-1', s1, 10_000);

      // onSessionGraceExpired runs from the bare setTimeout; its own try/catch
      // must contain a throw so it can't take the daemon down.
      // onSessionGraceExpired はむき出しの setTimeout から実行されるので、専用の try/catch が例外を封じ込め、
      // デーモンを落とさないようにしなければならない。
      expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
      expect(onExpired).toHaveBeenCalledTimes(1);
      // Teardown still completed (the callback runs after it).
      // 後片付けはそれでも完了している（コールバックはその後に実行される）。
      expect(conn.sessions.has('sess-1')).toBe(false);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】接続が削除されたら、その接続の中断シグナル（abortSignal）が中断状態になること。
  // 接続に紐づく非同期処理（イベント購読など）はこのシグナルで一斉に止まる。
  it('aborts the connection signal when the connection is deleted', () => {
    const registry = new ConnectionRegistry();
    try {
      const conn = registry.create(false);
      expect(conn).toBeDefined();
      if (!conn) return;

      expect(conn.abortSignal.aborted).toBe(false);
      registry.delete(conn.connectionId);

      expect(conn.abortSignal.aborted).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】エージェント → クライアントの保留中リクエスト（ツール実行許可の問い合わせなど）を、
  // レジストリ全体から id で探せること。id は接続ごとに一意になる形式であることも固定する。
  it('finds pending permissions across connections', () => {
    const registry = new ConnectionRegistry();
    try {
      const connA = registry.create(false);
      const connB = registry.create(false);
      expect(connA).toBeDefined();
      expect(connB).toBeDefined();
      if (!connA || !connB) return;

      const idA = connA.nextId();
      const idB = connB.nextId();
      expect(idA).not.toBe(idB);
      // Pin the connection-qualified format `_qwen_perm_<connectionId>_<N>` —
      // it's the collision-prevention guarantee of this change, so a
      // regression to the old `_qwen_perm_<N>` format must fail here, not just
      // an "ids differ" check that the old format would also pass.
      // 接続 id で修飾した形式 `_qwen_perm_<connectionId>_<N>` を固定する。これがこの変更による衝突防止の保証なので、
      // 旧形式 `_qwen_perm_<N>` への退行はここで失敗しなければならない（旧形式でも通ってしまう「id が異なる」だけの確認では不十分）。
      expect(idA).toMatch(/^_qwen_perm_.+_1$/);
      expect(idA).toContain(connA.connectionId);
      expect(idB).toContain(connB.connectionId);

      connA.pending.set(idA, {
        sessionId: 'sess-1',
        bridgeRequestId: 'perm-1',
        kind: 'permission',
      });

      expect(registry.findPendingClientRequest(idA)?.conn).toBe(connA);
      expect(registry.findPendingPermission('perm-1', 'sess-1')?.id).toBe(idA);
      // The `sessionId === undefined` branch (relied on by dispatch's
      // `session/permission` handler when no sessionId is supplied) matches on
      // requestId alone, while a mismatched sessionId must not match.
      // `sessionId === undefined` の分岐（sessionId が渡されなかったときに dispatch の `session/permission` ハンドラが頼る）は
      // requestId だけで一致させる。一方、sessionId が食い違う場合は一致させてはならない。
      expect(registry.findPendingPermission('perm-1')?.id).toBe(idA);
      expect(
        registry.findPendingPermission('perm-1', 'wrong-session'),
      ).toBeUndefined();

      // findPendingPermission is a read-only locator; deletion is done by the
      // owning connection on its own map key (AcpDispatcher.dropOwnPendingPermission).
      // findPendingPermission は読み取り専用の検索役。削除は所有する接続が自分のマップのキーで行う
      // （AcpDispatcher.dropOwnPendingPermission）。
      connA.pending.delete(idA);
      expect(registry.findPendingClientRequest(idA)).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });
});
