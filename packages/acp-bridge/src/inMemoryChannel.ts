/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 子プロセスを起動せずに ACP（Agent Client Protocol）の
// クライアント側とエージェント側をメモリ上で直結する「双方向パイプ」を作るユーティリティ。
// - 主な利用先: internal/testUtils.ts のテスト用フィクスチャ、bridge.test.ts、
//   packages/cli/src/serve/paired-engine-*.test.ts（cli/src/serve/index.ts から再エクスポート）。
// - 本番の通信経路は spawnChannel.ts が子プロセスの stdio から作る Stream を使う。
// 【補足】`type Stream` は型だけを import する書き方（verbatimModuleSyntax 下では、型のみの
// import は実行時に消える。Java の import と違い、値と型の import を区別する）。
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk';

/**
 * Create a paired in-memory NDJSON channel: two `Stream`s connected
 * back-to-back via two `TransformStream<Uint8Array, Uint8Array>` instances
 * (one per direction).
 * Whatever `clientStream.writable` writes appears on `agentStream.readable`,
 * and vice versa. Each side is a full ACP `Stream` (via SDK `ndJsonStream`)
 * so callers can hand them to `ClientSideConnection` / `AgentSideConnection`
 * exactly as they would a real stdio pair.
 *
 * Used today by Stage 1 tests (replaces 10 sites of inline boilerplate
 * in `httpAcpBridge.test.ts`). Will also be consumed by the Stage 1.5b
 * in-process bridge (issue #4156) when that lands, to wrap an in-process
 * `QwenAgent` without spawning a `qwen --acp` child.
 *
 * `abort(reason?)` is the universal teardown primitive. It calls
 * `WritableStream.abort()` on both underlying byte-level
 * `TransformStream`s, which immediately settles any pending `read()` /
 * `write()` operations on both sides so the channel can be reclaimed.
 * Use this to terminate the channel during shutdown / crash simulation
 * / daemon teardown.
 *
 * **Settlement shape**: at the inner byte-level layer the pending read
 * rejects with the supplied reason; at the outer SDK-wrapped `Stream`
 * layer (what callers actually see) the SDK's `ndJsonStream` translates
 * that error into a clean end-of-stream signal — `read()` resolves with
 * `{value: undefined, done: true}` rather than rejecting. The exact
 * shape depends on how deep the consumer is in the wrapper chain, but
 * the key invariant — **pending operations no longer hang** — holds
 * either way. Consumers wanting to distinguish "graceful close" from
 * "aborted" should track the call themselves.
 *
 * We expose `abort` rather than `close` because `close()` only reaches
 * the opposite `ReadableStream` after pending writes flush, and in
 * practice the SDK's `ndJsonStream` outer wrapper does not reliably
 * propagate close at all. `abort` is forceful and synchronous-by-spec,
 * so it is the safe primitive for lifecycle teardown across an
 * `ndJsonStream`-wrapped pair.
 *
 * Consumers that don't need teardown (most test sites, which let the
 * channel die with the test scope) can ignore `abort`. `abort` is a
 * platform-level primitive (not a test-fixture concern), so exposing
 * it does not pull fixture machinery into this production module.
 *
 * 日本語
 * メモリ上の NDJSON チャネルを 1 組作る。2 つの `TransformStream<Uint8Array, Uint8Array>`
 * （方向ごとに 1 つ）で、2 つの `Stream` を背中合わせに接続したもの。
 * `clientStream.writable` に書いたものは `agentStream.readable` に現れ、その逆も同様。
 * 両側とも（SDK の `ndJsonStream` による）完全な ACP `Stream` なので、呼び出し側は本物の
 * stdio ペアと同じように `ClientSideConnection` / `AgentSideConnection` に渡せる。
 *
 * 現在は Stage 1 のテストで使われている（`httpAcpBridge.test.ts` にあった 10 か所のインライン
 * の定型コードを置き換えた）。将来的には Stage 1.5b のプロセス内ブリッジ（issue #4156）が
 * 実装されたときにも、`qwen --acp` 子プロセスを起動せずにプロセス内の `QwenAgent` を包む
 * ために使われる予定。
 *
 * `abort(reason?)` は汎用の後始末（teardown）プリミティブ。下層のバイト単位の両
 * `TransformStream` に対して `WritableStream.abort()` を呼び、両側の保留中の `read()` /
 * `write()` を即座に確定（settle）させるので、チャネルを回収できる。シャットダウン、クラッシュの
 * 模擬、デーモンの後始末でチャネルを終了させるときに使う。
 *
 * **確定のされ方**: 内側のバイト単位の層では、保留中の read は渡された reason で reject される。
 * 外側の SDK でラップされた `Stream` の層（呼び出し側が実際に見る層）では、SDK の `ndJsonStream`
 * がそのエラーを正常なストリーム終端の合図に変換する — `read()` は reject せず
 * `{value: undefined, done: true}` で解決される。正確な形はラッパーチェーンのどの深さで消費して
 * いるかによるが、肝心の不変条件 — **保留中の操作がハングしなくなる** — はどちらでも成り立つ。
 * 「正常なクローズ」と「中断（abort）」を区別したい利用者は、自分で abort 呼び出しを記録すること。
 *
 * `close` ではなく `abort` を公開しているのは、`close()` は保留中の書き込みがフラッシュされて
 * からでないと反対側の `ReadableStream` に届かず、実際には SDK の `ndJsonStream` の外側ラッパーが
 * close を確実には伝播しないためである。`abort` は強制的で、仕様上同期的なので、
 * `ndJsonStream` でラップされたペアのライフサイクル後始末として安全なプリミティブである。
 *
 * 後始末が不要な利用者（チャネルをテストのスコープと一緒に破棄させる大半のテスト）は `abort` を
 * 無視してよい。`abort` はプラットフォーム水準のプリミティブ（テストフィクスチャの関心事ではない）
 * なので、これを公開しても本番モジュールにフィクスチャの仕組みを持ち込むことにはならない。
 */
export function createInMemoryChannel(): {
  clientStream: Stream;
  agentStream: Stream;
  abort(reason?: unknown): void;
} {
  // 【補足】ab = client → agent 方向、ba = agent → client 方向のバイトパイプ。
  // ndJsonStream(書き込み先, 読み込み元) で、各側は自分の送信を相手の受信に繋ぐ。
  const ab = new TransformStream<Uint8Array, Uint8Array>();
  const ba = new TransformStream<Uint8Array, Uint8Array>();
  const clientStream = ndJsonStream(ab.writable, ba.readable);
  const agentStream = ndJsonStream(ba.writable, ab.readable);
  return {
    clientStream,
    agentStream,
    abort(reason?: unknown) {
      // Fire-and-forget; both `abort()` calls return promises that we
      // intentionally do not await (callers want the synchronous
      // "tear it down now" semantic) and which may reject if the
      // stream is already in errored state — both are expected.
      //
      // 日本語
      // 投げっぱなし（fire-and-forget）。2 つの `abort()` 呼び出しはどちらも Promise を返すが、
      // 意図的に await しない（呼び出し側は「今すぐ破棄する」という同期的な意味を求めている）。
      // また、ストリームが既にエラー状態なら reject されうる — どちらも想定内なので
      // `.catch(() => {})` で握りつぶし、未処理の Promise reject（unhandled rejection）を防ぐ。
      ab.writable.abort(reason).catch(() => {});
      ba.writable.abort(reason).catch(() => {});
    },
  };
}
