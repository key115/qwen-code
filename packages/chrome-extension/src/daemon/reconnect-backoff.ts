/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reconnect backoff for the daemon CDP client, persisted in
 * `chrome.storage.session` so it survives MV3 service-worker restarts.
 *
 * The in-memory ladder alone never engaged for long failures: Chrome kills an
 * idle worker after ~30s, taking the pending timer and the delay state with
 * it, and the next keepalive alarm started a fresh worker that retried
 * immediately. Against a daemon that rejects the upgrade (e.g. origin not
 * allowlisted) that loop logged thousands of lines a day (#13966). The
 * persisted `nextRetryAt` is shared by the live timer path, the keepalive
 * alarm, and a cold `start()`, with a worker-local fallback when session
 * storage cannot retain it.
 */

// 【補足】このファイルの役割: デーモンへの CDP トンネル（WebSocket）再接続の待ち時間を
// 指数バックオフ（exponential backoff）で管理し、その状態を `chrome.storage.session` に保存する。
// （ヘッダー英語説明の訳）デーモン CDP クライアント用の再接続バックオフ。MV3（Manifest V3）の
// サービスワーカーが再起動しても状態が残るよう `chrome.storage.session` に永続化する。
// メモリ上の段階（ladder）だけでは長時間の障害時に一度も効かなかった: Chrome はアイドル状態の
// ワーカーを約 30 秒で終了させ、保留中のタイマーと待ち時間の状態も一緒に失われる。次のキープアライブ
// アラームで新しいワーカーが起動すると即座に再試行してしまう。アップグレード（WebSocket 化）を拒否する
// デーモン（例: origin が許可リストにない）相手には、このループが 1 日に数千行のログを出していた（#13966）。
// 永続化した `nextRetryAt` は、生きているタイマー経路・キープアライブアラーム・コールドスタート時の
// `start()` の 3 者で共有される。session storage に保持できない場合はワーカーローカルの値にフォールバックする。
// 主な呼び出し元: packages/chrome-extension/src/background/service-worker.ts の
// scheduleReconnect()（recordFailure）、start() とアラームリスナー（isBackingOff）。

// 【補足】次の行は ESLint 向けの宣言で、ブラウザ／拡張機能環境のグローバル変数を未定義エラーにしないためのもの（global 宣言 = 「これらは既に存在する変数」）。
/* global chrome, console */

// 【補足】chrome.storage.session に保存するキー名。値は ReconnectState。
const STORAGE_KEY = 'qwen.cdpReconnect';

/** Backoff bounds (ms). （バックオフの下限と上限、ミリ秒） */
export const RECONNECT_MIN_MS = 1_000;
// 5 minutes. The old 30s cap predates persisted state; with a worker restart
// per retry it was the floor of the rejection spam, not the ceiling.
// 日本語
// 5 分。以前の 30 秒上限は状態を永続化する前の名残で、再試行ごとにワーカーが再起動する状況では
// 上限どころか、拒否されるたびに出るログスパムの「最低ライン」になっていた。
export const RECONNECT_MAX_MS = 300_000;

// 【補足】永続化される再接続状態。baseUrl を含めることで、接続先設定が変わったら段階をリセットできる。
export interface ReconnectState {
  /** Consecutive reconnect attempts in the current unstable episode. （現在の不安定期間中に連続して行った再接続試行の回数） */
  failures: number;
  /** Epoch ms before which no new attempt should be made. （この時刻（エポックミリ秒）より前には新たな試行をしない） */
  nextRetryAt: number;
  /** The daemon base URL these failures belong to. （これらの失敗がどのデーモンのベース URL に対するものか） */
  baseUrl: string;
}

// Preserve the current worker's ladder when the base is unknown or a session
// write fails. A later successful write replaces this fallback.
// 日本語
// ベース URL が不明なとき、または session への書き込みが失敗したときに、現在のワーカー内の
// 段階（ladder）を保持しておく。後で書き込みが成功すればこのフォールバックは置き換えられる。
// 【補足】モジュールスコープの変数なので、ワーカーが終了すると消える（volatile = 揮発性）。
let volatileState: ReconnectState | null = null;

// 【補足】chrome.storage.session が使えない環境（テストや古い Chrome）では undefined を返す。
// `typeof chrome.storage.session` は「その値の型」を取り出す TypeScript の型クエリ。
function storage(): typeof chrome.storage.session | undefined {
  return chrome?.storage?.session;
}

/** Delay for the retry after `failures` consecutive failed attempts. （`failures` 回連続で失敗した後の再試行までの待ち時間） */
// 【補足】例: failures=0→1 秒, 1→2 秒, 2→4 秒 … 8→256 秒, 9 以上→300 秒（上限）で頭打ち。
export function computeBackoffMs(failures: number): number {
  const exp = Math.min(failures, 20); // keep 2**n sane; the cap binds far earlier （2**n が極端に大きくならないようにする。実際には上限の方がずっと早く効く）
  return Math.min(RECONNECT_MIN_MS * 2 ** exp, RECONNECT_MAX_MS);
}

/**
 * Read the persisted backoff for `baseUrl`. Returns null when there is no
 * state, the state belongs to a different daemon config (config changes reset
 * the ladder), or the stored shape is unrecognizable.
 *
 * 日本語
 * `baseUrl` に対する永続化済みのバックオフ状態を読む。状態がない場合、別のデーモン設定の状態である
 * 場合（設定変更で段階はリセットされる）、保存形式が認識できない場合は null を返す。
 *
 * 【補足】判定の手順:
 *   1. メモリ上の volatileState が同じ baseUrl で、かつ古すぎない（nextRetryAt から上限時間以内）なら候補にする。
 *   2. session storage が無い／baseUrl が空ならメモリ候補を返す。
 *   3. 保存値が不正・別 URL・古すぎる場合もメモリ候補を返す。
 *   4. 両方あれば nextRetryAt がより未来の方（＝より慎重な方）を採用する。
 *   5. 読み込み例外時もメモリ候補を返す（バックオフ判定で例外を外に出さない）。
 */
export async function readReconnectState(
  baseUrl: string,
): Promise<ReconnectState | null> {
  const memory =
    volatileState?.baseUrl === baseUrl &&
    Date.now() - volatileState.nextRetryAt <= RECONNECT_MAX_MS
      ? volatileState
      : null;
  const store = storage();
  if (!store || !baseUrl) return memory;
  try {
    const raw = await store.get(STORAGE_KEY);
    const state = raw?.[STORAGE_KEY] as Partial<ReconnectState> | undefined;
    if (
      !state ||
      typeof state.failures !== 'number' ||
      typeof state.nextRetryAt !== 'number' ||
      state.baseUrl !== baseUrl ||
      Date.now() - state.nextRetryAt > RECONNECT_MAX_MS
    ) {
      return memory;
    }
    // A rejected write can leave session storage older than this worker.
    // 書き込みが拒否された場合、session storage の内容がこのワーカーの状態より古いことがある。
    return memory && memory.nextRetryAt > state.nextRetryAt
      ? memory
      : (state as ReconnectState);
  } catch (error) {
    console.warn('[reconnect-backoff] read failed:', error);
    return memory;
  }
}

/**
 * Record one more failed attempt for `baseUrl` and return the delay before
 * the next attempt may run.
 *
 * 日本語
 * `baseUrl` に対して失敗を 1 回追加記録し、次の試行を実行してよいまでの待ち時間を返す。
 *
 * 【補足】`options.reset` が true のとき（service-worker.ts の scheduleReconnect() で、接続が
 * 安定期間 CONNECTION_STABLE_MS 以上続いた後に切れた場合）は過去の段階を捨てて 1 回目から数え直す。
 * `satisfies ReconnectState` は「型に合っているか検査するが、変数の推論型は変えない」TypeScript 4.9+ の構文。
 * 保存成功後に volatileState を null に戻すが、その間に別の recordFailure が volatileState を
 * 上書きしていたら（`volatileState === state` が偽）消さない、という並行実行への配慮がある。
 */
export async function recordFailure(
  baseUrl: string,
  options: { reset?: boolean } = {},
): Promise<number> {
  const prev = options.reset ? null : await readReconnectState(baseUrl);
  const failures = (prev?.failures ?? 0) + 1;
  const delay = computeBackoffMs(failures - 1);
  const state = {
    failures,
    nextRetryAt: Date.now() + delay,
    baseUrl,
  } satisfies ReconnectState;
  volatileState = state;
  const store = storage();
  // An unknown base has a worker-local ladder only; never evict the real
  // daemon's persisted state with an empty key.
  // 日本語
  // ベース URL が不明な場合はワーカーローカルの段階だけを使う。空のキーで本物のデーモンの
  // 永続化済み状態を追い出してはならない。
  if (baseUrl && store) {
    try {
      await store.set({ [STORAGE_KEY]: state });
      if (volatileState === state) volatileState = null;
    } catch (error) {
      console.warn('[reconnect-backoff] persist failed:', error);
    }
  }
  return delay;
}

/** True when no new attempt should be made yet for `baseUrl`. （`baseUrl` に対してまだ新たな試行をすべきでないとき true） */
export async function isBackingOff(baseUrl: string): Promise<boolean> {
  const state = await readReconnectState(baseUrl);
  return state !== null && Date.now() < state.nextRetryAt;
}
