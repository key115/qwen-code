/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターン実行中にユーザーが追加送信したメッセージがモデルへ注入された
// ことを示す `mid_turn_message_injected` イベントを蓄積するサイドチャネル。
// daemon/session/DaemonSessionProvider.tsx が parse/publish し、daemon/useDaemonMidTurnInjected.ts が
// useSyncExternalStore で読み取って、キューに残っていたローカル行の解消やコールバックの確定を行う。
import { MID_TURN_MESSAGE_INJECTED_EVENT } from '@qwen-code/sdk/daemon';
import type { DaemonMidTurnMessageInjectedData } from '@qwen-code/sdk/daemon';

/**
 * Side channel for `mid_turn_message_injected` daemon events. Patterned on
 * {@link ./followupSidechannel.ts}, but ACCUMULATING rather than latest-wins:
 * the session event pump parses each raw frame and publishes here, appending to
 * a buffer that a consumer (`useDaemonMidTurnInjected`) drains via
 * `useSyncExternalStore` and then clears. Kept out of the transcript reducer
 * because it is a transient UX signal — the consumer settles stable-id
 * callbacks and removes matching legacy local rows rather than rendering
 * anything from it. (Followup can be latest-wins because only the newest
 * suggestion matters; mid-turn drains are cumulative.)
 *
 * 日本語
 * デーモンの `mid_turn_message_injected` イベント用サイドチャネル。{@link ./followupSidechannel.ts}
 * を手本にしているが、最新値優先（latest-wins）ではなく「蓄積型」である。セッションのイベント
 * ポンプが生フレームを 1 つずつ解析してここに publish し、バッファに追記する。購読側
 * （`useDaemonMidTurnInjected`）は `useSyncExternalStore` でそれを取り出してからクリアする。
 * これは一時的な UX シグナルなのでトランスクリプトの reducer からは切り離している。購読側は
 * これを使って何かを描画するのではなく、安定 ID のコールバックを確定させ、対応する旧来の
 * ローカル行を削除する。（フォローアップは最新の提案だけが重要なので latest-wins でよいが、
 * ターン途中の取り出し（drain）は累積的である。）
 */

const listeners = new Set<() => void>();
// Accumulating buffer — NOT latest-wins. A turn can drain in more than one
// tool batch, so the daemon publishes one frame per non-empty drain, and the
// event pump delivers buffered frames back-to-back with no await between them.
// Two frames can therefore land before the consumer's effect runs; a single-
// slot store would drop the first, leaving callbacks or legacy local rows
// unsettled. Every batch is retained until the consumer reconciles it and calls
// `clearSidechannelMidTurnInjected`. `EMPTY` is a shared frozen ref so the empty
// snapshot is reference-stable for `useSyncExternalStore`.
//
// 日本語
// 蓄積型バッファ — latest-wins ではない。1 ターンは複数のツールバッチにまたがって取り出される
// ことがあり、デーモンは空でない取り出しごとに 1 フレームを発行し、イベントポンプはバッファ済み
// フレームを間に await を挟まず連続して配信する。そのため購読側の effect が走る前に 2 フレームが
// 届くことがあり、1 スロットのストアでは最初のものを取りこぼして、コールバックや旧来のローカル行が
// 未確定のまま残ってしまう。各バッチは購読側が照合（reconcile）して
// `clearSidechannelMidTurnInjected` を呼ぶまで保持される。`EMPTY` は共有の凍結済み参照で、空の
// スナップショットが `useSyncExternalStore` に対して参照的に安定するようにしている。
const EMPTY: readonly DaemonMidTurnMessageInjectedData[] = Object.freeze([]);
// Safety cap so an orphaned buffer (consumer unmounted or session switched
// without ever consuming) can't grow without bound. Past the cap the OLDEST
// batch is evicted: under that much un-reconciled backlog the consumer is gone,
// so there is no mounted consumer left to settle.
//
// 日本語
// 安全上限。孤立したバッファ（購読側がアンマウントされた、または一度も消費されないまま
// セッションが切り替わった）が際限なく伸びないようにする。上限を超えたら最も古いバッチを捨てる。
// それほど未照合の滞留があるなら購読側はもう存在せず、確定させるべきマウント済みの購読側は残っていない。
const MAX_PENDING_BATCHES = 64;
let pending: readonly DaemonMidTurnMessageInjectedData[] = EMPTY;

export function getSidechannelMidTurnInjected(): readonly DaemonMidTurnMessageInjectedData[] {
  return pending;
}

export function subscribeSidechannelMidTurnInjected(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishSidechannelMidTurnInjected(
  data: DaemonMidTurnMessageInjectedData,
): void {
  // Append (new array ref so `useSyncExternalStore` re-fires). Copy the batch so
  // a later mutation of the source can't change what the consumer reconciles.
  //
  // 日本語
  // 追記する（`useSyncExternalStore` が再発火するよう新しい配列参照にする）。バッチはコピーし、
  // 元データが後で変更されても購読側が照合する内容が変わらないようにする。
  const appended = [
    ...pending,
    {
      sessionId: data.sessionId,
      messages: [...data.messages],
      ...(data.messageIds ? { messageIds: [...data.messageIds] } : {}),
      ...(data.originatorClientId
        ? { originatorClientId: data.originatorClientId }
        : {}),
    },
  ];
  if (appended.length > MAX_PENDING_BATCHES) {
    const dropped = appended.length - MAX_PENDING_BATCHES;
    // Eviction means an orphaned consumer (unmounted / never reconciled) — make
    // the silent drop visible, mirroring the server-side mid-turn observability.
    // 追い出しは購読側が孤立している（アンマウント済み / 未照合）ことを意味するので、サーバー側の
    // mid-turn の可観測性に合わせて、黙って捨てたことをログで見えるようにする。
    console.debug(
      `[mid-turn] sidechannel buffer over ${MAX_PENDING_BATCHES}; evicting ${dropped} oldest batch(es)`,
    );
    pending = appended.slice(dropped);
  } else {
    pending = appended;
  }
  notifyMidTurnInjectedListeners();
}

/**
 * Remove exactly the `handled` batches (by object identity) from the buffer.
 *
 * The consumer reconciles a SESSION-SCOPED subset of the buffer (the batches for
 * the active session) and passes that same subset here. Two classes of batch are
 * therefore deliberately NOT removed and survive for their own reconcile:
 *
 * - Batches for a DIFFERENT session — the buffer is a cross-session singleton, so
 *   on an in-place session switch a frame for the previous session can still be
 *   buffered. It was never reconciled against this session's queue, so wiping it
 *   would lose it on switch-back (resent next turn = double delivery).
 * - Batches that arrived AFTER the consumer's render snapshot (the render→effect
 *   window) — they aren't in `handled`, so a blanket clear would drop them
 *   unreconciled. Identity-removal leaves them for the next effect run.
 *
 * Clearing only what was reconciled is what makes the dedupe exactly-once across
 * both the multi-session and the late-frame races.
 *
 * 日本語
 * `handled` に含まれるバッチだけを（オブジェクトの同一性で）正確にバッファから取り除く。
 *
 * 購読側はバッファのうちセッション単位の部分集合（アクティブなセッションのバッチ）を照合し、
 * その同じ部分集合をここに渡す。そのため次の 2 種類のバッチは意図的に削除せず、それぞれの
 * 照合のために残す:
 *
 * - 別セッションのバッチ — バッファはセッションをまたぐシングルトンなので、その場での
 *   セッション切り替え時に前のセッションのフレームがまだバッファに残っていることがある。それは
 *   このセッションのキューとは照合されていないので、消すと元のセッションに戻ったときに失われる
 *   （次のターンで再送 = 二重配信）。
 * - 購読側のレンダー時スナップショットの後に届いたバッチ（render→effect の間）— `handled` に
 *   含まれないので、一括クリアすると未照合のまま捨ててしまう。同一性による削除ならそれらは
 *   次の effect 実行のために残る。
 *
 * 照合したものだけを消すことで、複数セッションと遅延フレームの両方の競合に対して、重複排除が
 * ちょうど 1 回（exactly-once）になる。
 */
export function consumeSidechannelMidTurnInjected(
  handled: readonly DaemonMidTurnMessageInjectedData[],
): void {
  if (handled.length === 0 || pending.length === 0) return;
  const handledSet = new Set(handled);
  const next = pending.filter((batch) => !handledSet.has(batch));
  if (next.length === pending.length) return; // nothing matched — no notify （一致なし — 通知しない）
  pending = next.length === 0 ? EMPTY : next;
  notifyMidTurnInjectedListeners();
}

/** Drop the entire buffer (e.g. test teardown). （バッファ全体を破棄する（例: テストの後始末）） */
export function clearSidechannelMidTurnInjected(): void {
  if (pending.length === 0) return;
  pending = EMPTY;
  notifyMidTurnInjectedListeners();
}

function notifyMidTurnInjectedListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Parse a raw daemon SSE frame into the injected-messages payload, or
 * `undefined` if the frame is not a well-formed `mid_turn_message_injected`
 * event. Empty text slots are preserved so `messages` and `messageIds`
 * remain index-aligned for image-only messages.
 *
 * 日本語
 * 生のデーモン SSE フレームを注入メッセージのペイロードに解析する。整形式の
 * `mid_turn_message_injected` イベントでなければ `undefined` を返す。空のテキストスロットは
 * 保持するので、画像のみのメッセージでも `messages` と `messageIds` のインデックスが揃ったままになる。
 */
export function parseSidechannelMidTurnInjected(
  event: unknown,
): DaemonMidTurnMessageInjectedData | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const record = event as Record<string, unknown>;
  if (record['type'] !== MID_TURN_MESSAGE_INJECTED_EVENT) return undefined;
  const data = record['data'];
  if (!data || typeof data !== 'object') return undefined;
  const dataRecord = data as Record<string, unknown>;
  const sessionId = dataRecord['sessionId'];
  const messages = dataRecord['messages'];
  if (typeof sessionId !== 'string' || !Array.isArray(messages)) {
    return undefined;
  }
  if (!messages.every((message) => typeof message === 'string')) {
    return undefined;
  }
  const stringMessages = messages as string[];
  // Mirror the SDK normalizer's `hasRenderableItemContent`: a frame survives
  // when any item carries an image block OR a non-empty text block. The
  // degraded-media drain publishes `messages: ['']` whose items hold only the
  // '[Attachment is no longer available]' text block — dropping it here
  // while the normalizer renders it leaves the queued row unsettled until the
  // turn-end idle reconcile. Evaluate over the RAW items array exactly like
  // the normalizer (no index-alignment precondition), so the two consumers
  // of the same frame can never disagree.
  //
  // 日本語
  // SDK の正規化処理の `hasRenderableItemContent` と同じ判定をする: いずれかの item が画像ブロック
  // または空でないテキストブロックを持てばフレームを残す。劣化メディアの取り出しは
  // `messages: ['']` を発行し、その items は '[Attachment is no longer available]' のテキスト
  // ブロックだけを持つ。正規化処理はそれを描画するのにここで捨てると、キュー行がターン終了時の
  // アイドル照合まで未確定のまま残る。正規化処理とまったく同じく生の items 配列で評価する
  // （インデックス整合の前提条件なし）ので、同じフレームの 2 つの購読側の判断が食い違うことはない。
  // 【補足】実装上は 'resource' 型ブロックも描画可能として扱っている。
  const items = dataRecord['items'];
  const hasRenderableContent =
    Array.isArray(items) &&
    items.some(
      (item) =>
        !!item &&
        typeof item === 'object' &&
        Array.isArray((item as Record<string, unknown>)['content']) &&
        ((item as Record<string, unknown>)['content'] as unknown[]).some(
          (block) =>
            !!block &&
            typeof block === 'object' &&
            ((block as Record<string, unknown>)['type'] === 'image' ||
              (block as Record<string, unknown>)['type'] === 'resource' ||
              ((block as Record<string, unknown>)['type'] === 'text' &&
                typeof (block as Record<string, unknown>)['text'] ===
                  'string' &&
                ((block as Record<string, unknown>)['text'] as string).length >
                  0)),
        ),
    );
  if (!stringMessages.some(Boolean) && !hasRenderableContent) return undefined;
  // 【補足】messageIds は messages と同じ長さで、すべて空でない文字列のときだけ採用する
  // （インデックスがずれた ID で誤った行を確定させないため）。
  const messageIds = dataRecord['messageIds'];
  const stringMessageIds =
    Array.isArray(messageIds) &&
    messageIds.length === messages.length &&
    messageIds.every(
      (messageId) => typeof messageId === 'string' && messageId.length > 0,
    )
      ? (messageIds as string[])
      : undefined;
  // Older daemons put `originatorClientId` on the SSE envelope. New clients
  // use it only in the capability fallback for those daemons.
  // 古いデーモンは `originatorClientId` を SSE エンベロープ側に載せる。新しいクライアントは
  // それらのデーモン向けの機能フォールバックでのみこれを使う。
  const originatorClientId = record['originatorClientId'];
  // `items` (hydrated inline base64 image content) is deliberately NOT
  // carried into the sidechannel: no consumer reads it (dedup settles by
  // `messageIds` and removes rows by `messages`), and multi-MB payloads
  // would otherwise ride parser → buffer → consume unread. The transcript
  // renders from the hydrated event stream directly.
  //
  // 日本語
  // `items`（インライン base64 画像を展開済みの内容）は意図的にサイドチャネルへ持ち込まない。
  // 読む購読側がいないうえ（重複排除は `messageIds` で確定し、行の削除は `messages` で行う）、
  // 持ち込むと数 MB のペイロードが parser → バッファ → consume と未読のまま流れてしまう。
  // トランスクリプトは展開済みのイベントストリームから直接描画する。
  return {
    sessionId,
    messages: stringMessages,
    ...(stringMessageIds ? { messageIds: stringMessageIds } : {}),
    ...(typeof originatorClientId === 'string' ? { originatorClientId } : {}),
  };
}
