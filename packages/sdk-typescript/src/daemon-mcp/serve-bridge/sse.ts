/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Persistent SSE connection lifecycle management.
 */
/**
 * 日本語
 * 常時接続 SSE（Server-Sent Events）のライフサイクル管理。
 *
 * 【補足】このファイルの役割: serve-bridge はセッションごとに daemon の SSE（/session/:id/events 相当）を
 * 1 本購読し続け、エージェントの応答テキスト（agent_message_chunk）を「現在のプロンプト収集器」
 * （PromptCollector）に溜める。tools/agent.ts の prompt ツールは、プロンプト送信前に収集器を
 * セットし、完了（_meta 付きの最終チャンク）を待ってテキストを返す。
 * 主な呼び出し元: tools/session.ts（session_create / session_close 等で start/stopEventStream）、
 * createServeBridgeMcpServer.ts（startSessionCleanup と終了時の stopEventStream）。
 */

import type {
  BridgeState,
  PromptCollector,
  SessionEventStream,
} from './types.js';

/**
 * Create a new PromptCollector that resolves when called.
 * 日本語: 呼び出されると解決（resolve）する新しい PromptCollector を作る。
 */
export function createPromptCollector(): PromptCollector {
  // 【補足】Promise のコンストラクタ内で渡される解決関数 r を外に取り出す定番パターン
  // （"deferred" パターン）。`let resolve!:` の `!` は「代入前に使わない」とコンパイラに約束する
  // 明確な代入アサーション（definite assignment assertion）。Promise の executor は同期実行されるので安全。
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const collector: PromptCollector = {
    texts: [],
    resolve,
    promise,
    resolved: false,
  };
  // Wrap resolve to guard against double-resolution
  // 二重解決（double-resolution）を防ぐため resolve を包む
  // 【補足】Promise 自体は 2 回目の resolve を無視するが、resolved フラグを立てることで
  // 「すでに完了したか」を他の処理（agent.ts 等）が判定できるようにしている。
  const originalResolve = resolve;
  collector.resolve = () => {
    if (!collector.resolved) {
      collector.resolved = true;
      originalResolve();
    }
  };
  return collector;
}

/**
 * Start a persistent SSE subscription for a session.
 * Collects agent_message_chunk events into the active PromptCollector.
 *
 * 日本語
 * セッションの常時 SSE 購読を開始する。
 * agent_message_chunk イベントを現在の PromptCollector に集める。
 *
 * 【補足】処理の流れ:
 * 1. 同じセッションの生きたストリームがあれば何もしない（重複防止）。死んだものは捨てて作り直す。
 * 2. AbortController と SessionEventStream を作り、state.eventStreams に登録する。
 * 3. 非同期の即時実行関数で SSE を読み続ける（呼び出し元は完了を待たない）。
 * 4. agent_message_chunk ならテキストを収集し、最終チャンク（_meta 付き）で収集器を解決する。
 * 5. error/fail を含むイベント名なら収集器を中断扱いで解決する。
 * 6. 終了時（正常・異常・中断どれでも）収集器を解決し、自分のエントリを state から外す。
 */
export function startEventStream(state: BridgeState, sessionId: string): void {
  // Don't create duplicate streams; allow re-creation if the old stream is dead
  // 重複したストリームは作らない。ただし古いストリームが死んでいれば作り直しを許可する
  if (state.eventStreams.has(sessionId)) {
    // 【補足】末尾の `!` は非 null アサーション（non-null assertion）。直前の has() で存在を確認済みのため。
    const existing = state.eventStreams.get(sessionId)!;
    if (!existing.abortCtrl.signal.aborted) return;
    // Stale entry from a dead stream — clean up and re-create
    // 死んだストリームの古いエントリ — 片付けてから作り直す
    state.eventStreams.delete(sessionId);
  }

  const abortCtrl = new AbortController();
  const stream: SessionEventStream = {
    sessionId,
    abortCtrl,
    activeCollector: null,
    lastActivityMs: Date.now(),
  };
  state.eventStreams.set(sessionId, stream);

  // Start consuming SSE in the background (fire-and-forget)
  // バックグラウンドで SSE の読み込みを開始する（投げっぱなし: fire-and-forget）
  // 【補足】`(async () => { ... })()` は async の即時実行関数。await しないので startEventStream は
  // すぐ戻る。例外は内部の try/catch で処理するので、未処理の Promise 拒否にはならない。
  // `for await` は非同期イテレーター（AsyncIterable）を 1 件ずつ待ちながら回す構文。
  (async () => {
    try {
      for await (const event of state.client.subscribeEvents(sessionId, {
        signal: abortCtrl.signal,
      })) {
        // 【補足】イベントは ACP の session/update 通知形式: data.update.sessionUpdate が種別。
        // 型が保証されないので unknown 相当として扱い、1 段ずつ存在を確認して読み進める。
        const data = event.data as Record<string, unknown> | undefined;
        if (!data) continue;
        const update = data['update'] as Record<string, unknown> | undefined;
        if (!update) continue;
        if (update['sessionUpdate'] === 'agent_message_chunk') {
          const content = update['content'] as
            | Record<string, unknown>
            | undefined;
          if (!content) continue;
          stream.lastActivityMs = Date.now();
          const collector = stream.activeCollector;
          if (collector) {
            const meta = update['_meta'];
            // Discrete notices and automatic background output carry `_meta`
            // like a final chunk but do not belong to this prompt collector.
            // 日本語: 個別通知（discrete notice）や自動のバックグラウンド出力も最終チャンクと同様に `_meta` を
            // 持つが、このプロンプトの収集器には属さないので無視する。
            if (
              typeof meta === 'object' &&
              meta !== null &&
              ((meta as Record<string, unknown>)['qwenDiscreteMessage'] ===
                true ||
                (meta as Record<string, unknown>)['backgroundTurn'] !==
                  undefined)
            ) {
              continue;
            }
            const text = content['text'];
            if (typeof text === 'string' && text) {
              collector.texts.push(text);
            }
            const lifecycle =
              typeof meta === 'object' &&
              meta !== null &&
              (Object.hasOwn(meta, 'executionLifecycle') ||
                Object.hasOwn(meta, 'hookLifecycle'));
            // Lifecycle frames do not mark the turn's final chunk.
            // ライフサイクル用フレーム（実行／フックのライフサイクル通知）はターンの最終チャンクを意味しない。
            // 【補足】それ以外で `_meta` を持つチャンクが「このターンの最後」の合図。ここで解決すると
            // agent.ts の prompt ツールの待機が終わり、溜めたテキストが返される。
            if ('_meta' in update && !lifecycle) {
              collector.resolve();
            }
          }
        } else if (
          typeof update['sessionUpdate'] === 'string' &&
          // Best-effort error detection: daemon does not yet define a formal
          // error event enum, so we match common patterns. This may produce
          // false positives (e.g. "default_fallback") or miss events like
          // "quota_exceeded". Update once daemon publishes an error event spec.
          // 日本語: エラー検出はベストエフォート。daemon はまだ正式なエラーイベントの列挙値を定義して
          // いないため、よくあるパターンで照合する。誤検出（例: "default_fallback"）や取りこぼし
          // （例: "quota_exceeded"）がありうる。daemon がエラーイベント仕様を公開したら更新すること。
          /error|fail/i.test(update['sessionUpdate'] as string)
        ) {
          process.stderr.write(
            `[serve-bridge] daemon error event for ${sessionId}: ${JSON.stringify(update)}\n`,
          );
          // Resolve collector so prompt returns immediately with partial text
          // 収集器を解決し、prompt が途中までのテキストですぐ返るようにする
          if (stream.activeCollector) {
            stream.activeCollector.interrupted = true;
            stream.activeCollector.resolve();
          }
        }
      }
    } catch (err) {
      // Log unexpected SSE disconnections (skip AbortError from intentional close)
      // 想定外の SSE 切断をログに出す（意図的な close による AbortError は除く）
      if (!(err instanceof Error && err.name === 'AbortError')) {
        const detail = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[serve-bridge] SSE stream ended unexpectedly for session ${sessionId}: ${detail}\n`,
        );
      }
    } finally {
      // Resolve any pending collector so prompt doesn't hang on disconnect
      // 切断時に prompt が待ち続けないよう、保留中の収集器を解決する
      if (stream.activeCollector) {
        stream.activeCollector.interrupted = true;
        stream.activeCollector.resolve();
      }
      // Only delete if this is still our stream (not replaced by startEventStream)
      // まだ自分のストリームである場合だけ削除する（startEventStream で置き換えられていない場合）
      if (state.eventStreams.get(sessionId) === stream) {
        state.eventStreams.delete(sessionId);
        // Clear defaultSessionId so callers get a clear error
        // 呼び出し側が分かりやすいエラーを受け取れるよう defaultSessionId をクリアする
        // 【補足】これにより helpers.ts の resolveSessionId() が「No session active」エラーを返すようになる。
        if (state.defaultSessionId === sessionId) {
          state.defaultSessionId = undefined;
        }
      }
    }
  })();
}

/**
 * Stop the persistent SSE subscription for a session.
 * 日本語: セッションの常時 SSE 購読を停止する。
 * 【補足】abort() で fetch を中断すると startEventStream 内の for await が AbortError で抜ける。
 */
export function stopEventStream(state: BridgeState, sessionId: string): void {
  const stream = state.eventStreams.get(sessionId);
  if (stream) {
    stream.abortCtrl.abort();
    // Resolve any pending collector so prompt doesn't hang
    // prompt が待ち続けないよう、保留中の収集器を解決する
    if (stream.activeCollector) {
      stream.activeCollector.interrupted = true;
      stream.activeCollector.resolve();
    }
    state.eventStreams.delete(sessionId);
  }
}

/** Default session idle TTL: 30 minutes. （セッションのアイドル TTL 既定値: 30 分） */
const SESSION_TTL_MS = 30 * 60 * 1000;
/** Cleanup interval: every 5 minutes. （掃除の間隔: 5 分ごと） */
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Start a periodic cleanup timer that removes idle SSE streams.
 * Returns a cleanup function to stop the timer (call on server shutdown).
 *
 * 日本語
 * アイドル状態の SSE ストリームを取り除く定期掃除タイマーを開始する。
 * タイマーを止める関数を返す（サーバー終了時に呼ぶこと）。
 */
export function startSessionCleanup(state: BridgeState): () => void {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [sessionId, stream] of state.eventStreams) {
      if (now - stream.lastActivityMs > SESSION_TTL_MS) {
        process.stderr.write(
          `[serve-bridge] Cleaning up idle session SSE: ${sessionId}\n`,
        );
        stopEventStream(state, sessionId);
        if (state.defaultSessionId === sessionId) {
          state.defaultSessionId = undefined;
        }
      }
    }
  }, CLEANUP_INTERVAL_MS);
  // Don't keep the process alive just for cleanup
  // 掃除のためだけにプロセスを生かし続けない
  // 【補足】unref() したタイマーは Node.js のイベントループを保持しない。これが無いと、
  // 他にやることが無くなってもこのタイマーのせいでプロセスが終了しなくなる。
  timer.unref();
  return () => clearInterval(timer);
}
