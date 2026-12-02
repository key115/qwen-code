/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: inMemoryChannel.ts の createInMemoryChannel()（子プロセスを使わずに
// ACP のクライアント側とエージェント側をメモリ上で直結する NDJSON チャネル）を検証するテスト。
// このチャネルは internal/testUtils.ts のテスト用フィクスチャや packages/cli/src/serve の
// paired-engine 系テストの土台になるため、ここで「双方向に届く」「順序が保たれる」「自分の送信が
// 自分に返ってこない」「abort() で保留中の読み取りが必ず終わる」を保証しておく。
// 【補足】ストリームは Web Streams API（ReadableStream/WritableStream）。getReader()/getWriter() で
// 排他ロックを取り、使い終わったら releaseLock() で解放する（Java の InputStream とは違い、
// ロックを持ったままだと他から読めない）。
import { describe, it, expect } from 'vitest';
import type { AnyMessage } from '@agentclientprotocol/sdk';
// Import via the barrel rather than the source file so the public API
// surface (serve/index.ts) is exercised by CI — a typo or missing
// re-export would otherwise go undetected.
//
// 日本語
// ソースファイルではなくバレル（barrel: まとめて再エクスポートする index ファイル）経由で import し、
// 公開 API の窓口（serve/index.ts）が CI で実際に使われるようにする — そうしないと、綴り間違いや
// 再エクスポート漏れに気付けない。
// 【注意: 実装との差異】実際の import 先は packages/acp-bridge/src/index.ts（`export * from
// './inMemoryChannel.js'`）であり、serve/index.ts ではない。serve/index.ts は
// packages/cli/src/serve/index.ts にあり、'@qwen-code/acp-bridge/inMemoryChannel' から再エクスポート
// している。【推測】コードが cli パッケージから acp-bridge パッケージへ移された際の記述の名残。
import { createInMemoryChannel } from './index.js';

/**
 * Push one JSON-RPC notification onto a `Stream.writable`. The SDK's
 * `ndJsonStream` encodes the message + appends `\n` so the matching
 * decoder on the other side can frame it.
 *
 * 日本語
 * JSON-RPC 通知を 1 件 `Stream.writable` に書き込む。SDK の `ndJsonStream` がメッセージを
 * エンコードして `\n` を付け足すので、反対側の対応するデコーダーが 1 件ずつに区切れる。
 */
async function send(
  writable: WritableStream<AnyMessage>,
  msg: AnyMessage,
): Promise<void> {
  const writer = writable.getWriter();
  try {
    await writer.write(msg);
  } finally {
    writer.releaseLock();
  }
}

/** Read the next single message off a `Stream.readable`. （`Stream.readable` から次の 1 件を読む。ストリームが閉じていたら例外） */
async function recvOne(
  readable: ReadableStream<AnyMessage>,
): Promise<AnyMessage> {
  const reader = readable.getReader();
  try {
    const { value, done } = await reader.read();
    if (done || !value) {
      throw new Error('stream closed before a frame arrived');
    }
    return value;
  } finally {
    reader.releaseLock();
  }
}

describe('createInMemoryChannel', () => {
  // 【補足】クライアント側で書いた 1 件がエージェント側でそのまま（toEqual）読めることを確認する。
  it('round-trips a frame from client to agent', async () => {
    const { clientStream, agentStream } = createInMemoryChannel();
    const sent: AnyMessage = {
      jsonrpc: '2.0',
      method: 'ping',
      params: { n: 1 },
    };
    await send(clientStream.writable, sent);
    const received = await recvOne(agentStream.readable);
    expect(received).toEqual(sent);
  });

  // 【補足】逆方向（エージェント → クライアント）も同様に届くことを確認する。
  it('round-trips a frame from agent to client', async () => {
    const { clientStream, agentStream } = createInMemoryChannel();
    const sent: AnyMessage = {
      jsonrpc: '2.0',
      method: 'pong',
      params: { reply: true },
    };
    await send(agentStream.writable, sent);
    const received = await recvOne(clientStream.readable);
    expect(received).toEqual(sent);
  });

  // 【補足】同じ方向に 3 件続けて書いたとき、受信側で 1, 2, 3 の順に読めること（FIFO）を確認する。
  it('preserves order across multiple frames in one direction', async () => {
    const { clientStream, agentStream } = createInMemoryChannel();
    const writer = clientStream.writable.getWriter();
    for (let i = 1; i <= 3; i++) {
      await writer.write({
        jsonrpc: '2.0',
        method: 'tick',
        params: { i },
      });
    }
    writer.releaseLock();

    const reader = agentStream.readable.getReader();
    const out: AnyMessage[] = [];
    for (let i = 0; i < 3; i++) {
      const { value, done } = await reader.read();
      if (done || !value) throw new Error('unexpected close');
      out.push(value);
    }
    reader.releaseLock();

    expect(out.map((m) => (m as { params: { i: number } }).params.i)).toEqual([
      1, 2, 3,
    ]);
  });

  it('isolates client→agent direction (client write does not echo to client.readable)', async () => {
    // Sanity check that the channel is truly paired. A buggy
    // implementation that aliased `ab` to both ends would still pass
    // the round-trip tests above for one frame but echo the writer's
    // own messages back on its own readable.
    //
    // 日本語
    // チャネルが本当に「対」になっているかの健全性チェック。`ab` を両端に使い回すような
    // バグのある実装でも、上の 1 件の往復テストは通ってしまうが、書き手自身のメッセージを
    // 自分の readable にエコーしてしまう。
    const { clientStream, agentStream } = createInMemoryChannel();
    await send(clientStream.writable, {
      jsonrpc: '2.0',
      method: 'client-only',
    });

    const onAgent = await recvOne(agentStream.readable);
    expect((onAgent as { method: string }).method).toBe('client-only');

    // Client's own readable must NOT see it. Race a fresh read against
    // a short timeout — if the channel is correctly paired the read
    // never resolves on its own.
    //
    // The read promise stays pending while the timeout wins; releasing
    // the reader's lock in `finally` then causes that pending read to
    // reject per Web Streams spec. Attach a rejection handler so the
    // post-`releaseLock` rejection doesn't surface as an unhandled
    // rejection / flaky test signal — the rejection itself isn't a
    // failure here, it's just the cleanup path settling.
    //
    // 日本語
    // クライアント自身の readable には届いてはならない。新しい read を短いタイムアウトと競争
    // （Promise.race）させる — チャネルが正しく対になっていれば、read は自力では決して解決しない。
    //
    // タイムアウトが勝っても read の Promise は保留のまま残る。`finally` でリーダーのロックを
    // 解放すると、Web Streams の仕様によりその保留中の read は reject される。reject ハンドラーを
    // 付けておき、`releaseLock` 後の reject が「未処理の reject（unhandled rejection）」や不安定な
    // テストの兆候として表に出ないようにする — この reject 自体は失敗ではなく、後始末が確定した
    // だけである。
    const reader = clientStream.readable.getReader();
    try {
      const winner = await Promise.race([
        reader.read().then(
          () => 'leaked' as const,
          () => null,
        ),
        new Promise<'isolated'>((res) => setTimeout(() => res('isolated'), 50)),
      ]);
      expect(winner).toBe('isolated');
    } finally {
      reader.releaseLock();
    }
  });

  it('isolates agent→client direction (agent write does not echo to agent.readable)', async () => {
    // Symmetric counterpart of the previous test — closes the obvious
    // "wired one direction correctly but not the other" failure mode.
    // Same `releaseLock`-causes-pending-read-to-reject handling as the
    // previous test; see comment there.
    //
    // 日本語
    // 前のテストと対称な版 — 「一方向は正しく配線したが、もう一方は間違えた」という典型的な
    // 失敗パターンを塞ぐ。`releaseLock` で保留中の read が reject される点の扱いも前のテストと
    // 同じ（前のテストのコメントを参照）。
    const { clientStream, agentStream } = createInMemoryChannel();
    await send(agentStream.writable, {
      jsonrpc: '2.0',
      method: 'agent-only',
    });

    const onClient = await recvOne(clientStream.readable);
    expect((onClient as { method: string }).method).toBe('agent-only');

    const reader = agentStream.readable.getReader();
    try {
      const winner = await Promise.race([
        reader.read().then(
          () => 'leaked' as const,
          () => null,
        ),
        new Promise<'isolated'>((res) => setTimeout(() => res('isolated'), 50)),
      ]);
      expect(winner).toBe('isolated');
    } finally {
      reader.releaseLock();
    }
  });

  it('abort() settles pending readers on both sides (teardown invariant)', async () => {
    // Key teardown invariant: after abort(), pending read() calls do
    // NOT hang. The exact settlement (resolve-with-{done:true} vs
    // reject) depends on the SDK's ndJsonStream wrapper translation —
    // see the helper's JSDoc. What matters is that consumers can
    // GC-reclaim and shut down without leaking.
    //
    // 日本語
    // 後始末（teardown）の重要な不変条件: abort() の後、保留中の read() はハングしない。
    // 具体的な確定のされ方（{done:true} で resolve か reject か）は SDK の ndJsonStream ラッパーの
    // 変換次第 — ヘルパーの JSDoc を参照。大事なのは、利用者が GC で回収でき、リークせずに
    // 終了できること。
    const { clientStream, agentStream, abort } = createInMemoryChannel();
    const clientReader = clientStream.readable.getReader();
    const agentReader = agentStream.readable.getReader();

    // Race each read against a 100ms timeout; if abort works, both
    // settle near-instantly. If abort doesn't propagate, the timeout
    // wins and the test fails with `'hung'`.
    //
    // 日本語
    // 各 read を 100ms のタイムアウトと競争させる。abort が効けば両方ともほぼ即座に確定する。
    // abort が伝播しなければタイムアウトが勝ち、テストは `'hung'` で失敗する。
    // 【補足】wrap は resolve でも reject でも 'settled' にする（どちらでも「ハングしていない」ので可）。
    const wrap = <T>(p: Promise<T>) =>
      Promise.race<'settled' | 'hung'>([
        p.then(
          () => 'settled' as const,
          () => 'settled' as const,
        ),
        new Promise<'hung'>((res) => setTimeout(() => res('hung'), 100)),
      ]);

    const clientReadP = wrap(clientReader.read());
    const agentReadP = wrap(agentReader.read());

    abort(new Error('shutdown'));

    expect(await clientReadP).toBe('settled');
    expect(await agentReadP).toBe('settled');

    clientReader.releaseLock();
    agentReader.releaseLock();
  });

  // 【補足】abort() を 2 回呼んでも例外にならない（冪等）ことを確認する。シャットダウン経路が
  // 複数あっても安全に呼べるようにするため。
  it('abort() is idempotent (calling twice is safe)', () => {
    const { abort } = createInMemoryChannel();
    expect(() => {
      abort('first');
      abort('second');
    }).not.toThrow();
  });

  // 【補足】reason を渡さない abort() でも保留中の read が確定することを確認する。
  it('abort() with no reason still tears down', async () => {
    const { agentStream, abort } = createInMemoryChannel();
    const reader = agentStream.readable.getReader();
    const readP = reader.read().then(
      () => 'settled' as const,
      () => 'settled' as const,
    );
    abort();
    expect(
      await Promise.race([
        readP,
        new Promise<'hung'>((res) => setTimeout(() => res('hung'), 100)),
      ]),
    ).toBe('settled');
    reader.releaseLock();
  });
});
