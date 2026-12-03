/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキスト圧縮（/compress コマンドによる会話履歴の要約・縮小）
// が完了したことをトランスクリプト（会話ブロック列）から検出し、入力欄に表示している
// コンテキスト使用量カウンター（トークン数）を daemon から読み直して整合させるフック。
// - 呼び出し元: client/App.tsx
// - 関連: client/hooks/useContextUsageControls.ts（ボタン経由の圧縮を担当）、
//   client/daemon/session/actions.ts の getContextUsage()（syncCounters オプションの実装）、
//   client/utils/contextCompression の parseContextCompressionMeta()
import { useEffect, useRef } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { parseContextCompressionMeta } from '../utils/contextCompression';

/**
 * Refreshes the composer's context counters after a compression the client did
 * not initiate.
 *
 * `useContextUsageControls` reconciles the counters for its own button, but the
 * command can just as well be typed into the composer, and the daemon emits no
 * usage frame for a compression — so the transcript outcome is the only signal
 * both entry points share.
 *
 * A read is only ever issued on a live session: `syncCounters` refuses the
 * write while the session is catching up (`session/actions.ts`) and never
 * retries, so one issued during the replay would be discarded. The first live
 * render therefore reconciles an attach the replay's own counters misdescribe
 * — they are the last usage-bearing frame in the replay, and a compression
 * emits none — and after that a compression arriving live reconciles the same
 * way.
 *
 * A panel-initiated compression therefore reads usage twice — once for its own
 * controls, once here. That repetition is the price of not coupling the two
 * paths, and the extra read is silent and idempotent.
 *
 * 日本語
 * クライアント自身が開始したのではない圧縮の後に、入力欄のコンテキストカウンターを更新する。
 *
 * `useContextUsageControls` は自分のボタン用にカウンターを整合させるが、圧縮コマンドは
 * 入力欄に直接タイプされることもあり、しかも daemon は圧縮に対して使用量フレームを
 * 送らない。そのため、両方の入口が共有できる唯一の合図はトランスクリプト上の結果である。
 *
 * 読み込みは必ずライブ（live）なセッションでのみ発行する。`syncCounters` は
 * セッションが追いつき中（catching up）の間は書き込みを拒否し（`session/actions.ts`）、
 * 再試行もしないため、リプレイ中に発行した読み込みは捨てられてしまう。
 * したがって最初のライブ描画で、リプレイ自身のカウンターが誤って表している接続（attach）を
 * 整合させる — そのカウンターはリプレイ中の最後の使用量付きフレームから来ており、
 * 圧縮はそれを送らないからだ。それ以降は、ライブで到着した圧縮も同じ方法で整合させる。
 *
 * よってパネルから開始した圧縮では使用量を 2 回読むことになる（自身のコントロール用に 1 回、
 * ここで 1 回）。この重複は 2 つの経路を結合させないための代償であり、追加の読み込みは
 * 通知を出さず（silent）冪等（idempotent）である。
 */
export function useContextCompressionReconcile({
  blocks,
  sessionId,
  live,
  currentModel,
  contextWindow,
  getContextUsage,
}: {
  blocks: readonly DaemonTranscriptBlock[];
  sessionId: string | undefined;
  /** False while the transcript is replaying, or the session is not connected. （トランスクリプトのリプレイ中、またはセッション未接続の間は false） */
  live: boolean;
  /** Model the counters are measured against; undefined until it resolves. （カウンターの計測基準となるモデル。確定するまでは undefined） */
  currentModel: string | undefined;
  contextWindow: number | undefined;
  getContextUsage: DaemonSessionActions['getContextUsage'];
}): void {
  // The check below is keyed on everything `syncCounters` insists on holding
  // still: it refuses the write when the connection moved while the read was in
  // flight (`session/actions.ts`) and never retries. An attach resolves its
  // model and context window after it is already live, so a compression read
  // that raced that resolution is read again here rather than spent on one that
  // could not land.
  //
  // 日本語
  // 下のチェックは、`syncCounters` が「変わらずにいること」を要求する値すべてをキーにしている。
  // syncCounters は、読み込み中に接続が別のものへ移った場合は書き込みを拒否し
  // （`session/actions.ts`）、再試行しない。接続（attach）はライブになった後で
  // モデルとコンテキストウィンドウを確定させるので、その確定と競合した圧縮後の読み込みは、
  // 反映され得ない読み込みで終わらせず、ここで改めて読み直す。
  // 【補足】キー例: "sess-123|qwen3-coder|131072"。いずれかが変われば状態をリセットする。
  const key = `${sessionId ?? ''}|${currentModel ?? ''}|${contextWindow ?? ''}`;
  const state = useRef<{
    key?: string;
    /** True once the attach-time check has run for this key. （このキーで接続時チェックを実行済みなら true） */
    settled?: boolean;
    /** Newest compression accounted for, so it is not read for twice. （処理済みの最新圧縮ブロック ID。同じ圧縮で二度読まないため） */
    reconciled?: string;
  }>({});
  // 【補足】effect の流れ:
  // 1) キーが変わったか非ライブなら状態を初期化し、非ライブならここで終了
  // 2) 最初のライブ実行（settled 前）: 最新の圧縮を「処理済み」として記録し、
  //    リプレイ由来のカウンターが圧縮前の値のままなら 1 回だけ読み直す
  // 3) 以降: 新しい圧縮ブロックが現れたときだけ読み直す
  // reconcile() は結果を待たない（void）。失敗は catch で握りつぶす（通知不要な補正読み込みのため）。
  // state は useRef なので、更新しても再描画は起きない。
  useEffect(() => {
    const reconcile = () =>
      void getContextUsage({
        detail: true,
        silent: true,
        syncCounters: true,
      }).catch(() => undefined);
    if (state.current.key !== key || !live) {
      state.current = { key };
    }
    const current = state.current;
    if (!live) return;
    const newest = findNewestCompression(blocks);
    if (!current.settled) {
      current.settled = true;
      current.reconciled = newest?.id;
      if (newest && seededCountersPredateCompression(blocks, newest.index)) {
        reconcile();
      }
      return;
    }
    if (newest?.id === current.reconciled) return;
    current.reconciled = newest?.id;
    if (!newest) return;
    reconcile();
  }, [blocks, key, live, getContextUsage]);
}

// 【補足】ブロック列を末尾から走査し、contextCompression メタの phase が 'done'
// （圧縮完了）になっている最新の assistant ブロックの ID と位置を返す。
function findNewestCompression(
  blocks: readonly DaemonTranscriptBlock[],
): { id: string; index: number } | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block?.kind !== 'assistant') continue;
    const meta = parseContextCompressionMeta(
      block.meta?.['contextCompression'],
    );
    if (meta?.phase === 'done') return { id: block.id, index };
  }
  return undefined;
}

/**
 * Whether the counters a session seeded from its replay still describe the
 * context a compression replaced. They come from the last usage-bearing frame
 * in the replay (`getReplayTokenUsage`), which a compression never emits — so
 * only a usage-bearing block *after* the compression's can have caught the seed
 * up. Usage folded onto the compression's own block does not: it arrives on the
 * round that ran before the command did, so it still describes the pre-outcome
 * context. That scan skips sub-agent usage, and so does this one.
 *
 * 日本語
 * セッションがリプレイから初期化したカウンターが、圧縮によって置き換えられた
 * （圧縮前の）コンテキストをまだ表しているかどうか。カウンターはリプレイ中の最後の
 * 使用量付きフレーム（`getReplayTokenUsage`）から来るが、圧縮はそれを送らない。
 * したがって圧縮ブロックより「後」にある使用量付きブロックだけが、初期値を最新化できる。
 * 圧縮ブロック自身に畳み込まれた使用量は該当しない: それはコマンド実行前のラウンドで
 * 届いたものなので、結果が出る前のコンテキストを表しているからだ。
 * そちらの走査はサブエージェントの使用量を除外しており、こちらも同様に除外する。
 * 【補足】parentToolCallId があるブロックはサブエージェント由来なので対象外。
 */
function seededCountersPredateCompression(
  blocks: readonly DaemonTranscriptBlock[],
  compressionIndex: number,
): boolean {
  for (let index = compressionIndex + 1; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (
      block?.kind === 'assistant' &&
      block.usage !== undefined &&
      block.parentToolCallId === undefined
    ) {
      return false;
    }
  }
  return true;
}
