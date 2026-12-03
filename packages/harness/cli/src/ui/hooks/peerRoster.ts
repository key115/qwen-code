/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Throttled peer listing for the `@` completion.
 *
 * Deliberately *not* shared with the submit path. A stale suggestion is one the
 * user can ignore; a stale submit-time resolution is a label the model is told
 * to send to, and resolving against a peer that exited seconds ago is how a
 * message gets addressed into a hole. So the completion caches and the
 * attachment generator enumerates fresh.
 *
 * See docs/designs/2026-08-17-at-mention-peer-sessions.md §6.5.
 */
// @ 補完用のピア一覧は更新頻度を制限する。
// 送信時の名前解決とは意図的に共有しない。
// 古い候補はユーザーが無視できるが、送信時に終了済みの相手へ解決すると、モデルが指定された宛先に送っても届かない。
// 補完はキャッシュを使い、添付情報の生成時には一覧を取り直す。
// docs/designs/2026-08-17-at-mention-peer-sessions.md の 6.5 節を参照。

// 【補足】このファイルの役割: 入力欄で `@` を打ったときに、同じマシン上で動いている他の Qwen Code
// セッション（ピア = peer）を候補として出すための「ピア一覧のキャッシュ」。
// - セッション間メッセージング（cross-session messaging）が有効な場合だけ動作する。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useAtCompletion.ts。補完の描画時に
//   refreshPeerRoster() を投げっぱなしで呼び、cachedPeerRoster() の値で即座に描画し、
//   subscribeToPeerRoster() で内容の変化を知ったら再描画する。
// - 状態はモジュールスコープの変数（Java の static フィールド相当）で持つので、プロセス内で 1 つだけ共有される。

import {
  addressLabel,
  isCrossSessionMessagingEnabled,
  listAllPeers,
  runLogger,
  type PeerEntry,
} from '@qwen-code/core';

/** Trailing window inside which repeated refreshes collapse into one listing. */
// 繰り返しの更新を一度の列挙にまとめる時間幅。
export const PEER_ROSTER_THROTTLE_MS = 5_000;

type Listener = () => void;

// 【補足】モジュール内の状態。roster: 最後に取得したピア一覧、lastLoadedAt: 最後に取得した時刻（ms、0 は未取得）、
// inFlight: 取得中の Promise（同時に複数回取得しないための重複排除に使う）、
// contentKey: 前回の一覧の内容を表すキー（keyOf() の結果）、listeners: 変化を通知する購読者の集合。
let roster: readonly PeerEntry[] = [];
let lastLoadedAt = 0;
let inFlight: Promise<void> | undefined;
let contentKey = '';
const listeners = new Set<Listener>();

/**
 * What counts as a changed roster.
 *
 * Identity and label only. `listAllPeers()` builds a fresh array of fresh
 * objects every call, so any `===` or shallow comparison reports a change every
 * time — and since the completion's own render is what starts a refresh, that
 * would be a dispatch loop damped only by the throttle.
 *
 * `status` and age are excluded on purpose: age is derived from `Date.now()` at
 * render, so including it would notify on every single refresh. The cost is
 * only that a peer going busy → idle does not *re-render* an already-open
 * completion list — the value itself is current, because the roster adopts the
 * fresh objects either way. Do not "fix" this by adding those fields.
 */
// 一覧の変更判定には識別情報とラベルだけを使う。
// listAllPeers() は毎回新しい配列とオブジェクトを作るため、参照や浅い比較では常に変更扱いになり、補完の描画が次の更新を始めて頻度制限付きのループになる。
// 経過時間は描画時の Date.now() から求めるため、status とともに判定から除く。
// 処理中から待機中へ変わるだけでは開いている一覧を再描画しないが、最新のオブジェクトは常に取り込むので値自体は更新される。
// この二項目を比較に加えない。
// 【補足】キーは「メッセージ用ソケットのパス + NUL 文字（\0）+ 表示ラベル」を 1 行とし、ソートして改行で連結したもの。
// ソートするので、列挙順が変わっただけでは「変更あり」と判定されない。
function keyOf(peers: readonly PeerEntry[]): string {
  return peers
    .map(
      (peer) =>
        `${peer.session.messagingSocketPath}\0${addressLabel(peers, peer)}`,
    )
    .sort()
    .join('\n');
}

/** The last loaded listing. Empty until the first refresh resolves. */
// 最後に取得した一覧。
// 最初の更新が完了するまでは空。
export function cachedPeerRoster(): readonly PeerEntry[] {
  return roster;
}

/**
 * Subscribes to roster *content* changes.
 *
 * Fires at most once per resolved refresh whose content differs from the
 * previous one — never once per {@link refreshPeerRoster} call, so a throttled
 * or deduplicated call notifies nobody.
 */
// 一覧の内容の変化を購読する。
// 更新が完了して前回と内容が違うときだけ最大一度通知し、refreshPeerRoster の呼び出しごとには通知しない。
// 頻度制限中や重複した呼び出しでは通知はない。
export function subscribeToPeerRoster(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Reloads the listing, at most once per throttle window.
 *
 * Fire-and-forget by design: the caller renders from {@link cachedPeerRoster}
 * immediately and hears about a change through the subscription, so a cold
 * roster never delays the rows already in hand. Never rejects — a failed
 * refresh leaves the previous listing in place rather than clearing rows.
 */
// 時間幅内で最大一度だけ一覧を再取得する。
// 呼び出し側は cachedPeerRoster の内容をすぐ描き、変更は購読で知るので、最初の取得を待つ間も手元の行を表示できる。
// 失敗で Promise を reject せず、行を消さずに以前の一覧を維持する。
export function refreshPeerRoster(): Promise<void> {
  // 【補足】早期リターンの条件: (1) 機能が無効、(2) すでに取得中ならその Promise を共有、
  // (3) 前回の取得から PEER_ROSTER_THROTTLE_MS（5 秒）以内なら何もしない。
  if (!isCrossSessionMessagingEnabled()) return Promise.resolve();
  if (inFlight) return inFlight;
  if (lastLoadedAt !== 0 && Date.now() - lastLoadedAt < PEER_ROSTER_THROTTLE_MS) {
    return Promise.resolve();
  }

  // 【補足】async の即時実行関数（IIFE）で Promise を作り、inFlight に保持する。
  // try/catch で例外を握りつぶすので、この Promise は reject されない。
  inFlight = (async () => {
    try {
      const peers = await listAllPeers();
      lastLoadedAt = Date.now();
      const key = keyOf(peers);

      // Always adopt the fresh objects, even when the key is unchanged. The key
      // deliberately ignores `status`, so returning before this assignment
      // would pin every row to the *first* enumeration's session record and a
      // peer going busy → idle would never update for as long as the process
      // ran. What the key gates is the notification, not the data.
      // キーが変わらないときにも最新のオブジェクトを取り込む。
      // キーには意図的に status を含めないので、代入前に戻ると各行が最初のセッション記録に固定され、処理中から待機中に変わってもプロセスが続く限り反映されない。
      // キーで制限するのは通知だけ。
      roster = peers;
      if (key === contentKey) return;
      contentKey = key;
      // 【補足】1 つのリスナーが例外を投げても他のリスナーへの通知が止まらないよう、個別に try/catch する。
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          runLogger.warn(
            `[peerRoster] listener threw: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch (error) {
      // Keep the previous listing: a failed enumeration is not evidence that
      // the peers are gone.
      // 列挙の失敗はピアが消えた証拠ではないので、以前の一覧を保持する。
      lastLoadedAt = Date.now();
      runLogger.debug(
        `[peerRoster] refresh failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      inFlight = undefined;
    }
  })();

  return inFlight;
}

/** Test seam: drops the cache, the throttle and every listener. */
// キャッシュ、頻度制限、全リスナーをリセットするテスト用の呼び出し口。
export function resetPeerRosterForTesting(): void {
  roster = [];
  lastLoadedAt = 0;
  inFlight = undefined;
  contentKey = '';
  listeners.clear();
}
