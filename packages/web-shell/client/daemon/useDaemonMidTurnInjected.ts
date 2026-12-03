/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターン実行中（mid-turn）にユーザーが追加送信したメッセージが
// daemon 側でモデルへ注入されたことを示すバッチを、React コンポーネントから購読するフック。
// データ源は ./midTurnInjectedSidechannel.ts（DaemonSessionProvider.tsx が publish する蓄積型バッファ）。
// 主な利用元は hooks/useQueuedPrompts.ts で、キューに残した送信待ちプロンプトを
// 注入済みバッチと照合（reconcile）して消し込む。daemon/index.ts から公開されている。
import { useCallback, useSyncExternalStore } from 'react';
import type { DaemonMidTurnMessageInjectedData } from '@qwen-code/sdk/daemon';
import {
  consumeSidechannelMidTurnInjected,
  getSidechannelMidTurnInjected,
  subscribeSidechannelMidTurnInjected,
} from './midTurnInjectedSidechannel.js';

export interface UseDaemonMidTurnInjectedResult {
  /**
   * All injected mid-turn batches accumulated since the last `consume()`, in
   * arrival order. The array reference changes on every publish/consume, so a
   * consumer can run an effect keyed on it to reconcile every batch (not just
   * the newest) against its pending queue.
   *
   * 日本語
   * 直前の `consume()` 以降に蓄積された、注入済みのターン途中バッチすべて（到着順）。
   * 配列の参照は publish/consume のたびに変わるので、購読側はこれをキーにした effect を
   * 走らせて、最新だけでなくすべてのバッチを自分の保留キューと照合できる。
   */
  batches: readonly DaemonMidTurnMessageInjectedData[];
  /**
   * Drop exactly the batches passed in (by identity) — the consumer passes the
   * subset it actually reconciled (its active session's batches). Batches for
   * OTHER sessions, and frames that arrived after the snapshot, are not in that
   * subset and stay buffered for their own reconcile, so neither a session
   * switch nor a late frame can wipe an un-reconciled batch (= double delivery).
   *
   * 日本語
   * 渡されたバッチだけを（オブジェクトの同一性で）取り除く。購読側は実際に照合し終えた
   * 部分集合（アクティブなセッションのバッチ）を渡す。他セッションのバッチや、スナップショット
   * 取得後に届いたフレームはその部分集合に含まれないため、それぞれの照合まで保持される。
   * これにより、セッション切り替えや遅れて届いたフレームが未照合のバッチを消してしまう
   * （＝二重送信につながる）ことがない。
   */
  consume: (handled: readonly DaemonMidTurnMessageInjectedData[]) => void;
}

/**
 * Subscribe to injected mid-turn batches. Unlike a latest-wins signal, this
 * accumulates every batch so multi-batch turns (one frame per tool batch) are
 * all reconciled; the consumer calls `consume(handled)` with the batches it
 * processed.
 *
 * 日本語
 * 注入済みのターン途中バッチを購読する。最新値優先（latest-wins）のシグナルとは違い、
 * すべてのバッチを蓄積するので、複数バッチにまたがるターン（ツールバッチごとに 1 フレーム）も
 * 漏れなく照合できる。購読側は処理したバッチを `consume(handled)` に渡す。
 */
export function useDaemonMidTurnInjected(): UseDaemonMidTurnInjectedResult {
  // 【補足】useSyncExternalStore は React 外部のストア（ここではモジュールスコープのバッファ）を
  // 購読する標準フック。引数は (購読関数, クライアント用スナップショット取得, SSR 用スナップショット取得)。
  // スナップショットが参照的に変化したときだけ再レンダーされる。
  const batches = useSyncExternalStore(
    subscribeSidechannelMidTurnInjected,
    getSidechannelMidTurnInjected,
    getSidechannelMidTurnInjected,
  );
  // Stable identity (empty deps): `consume` removes exactly the batches it is
  // handed, so it needs no closure over the current snapshot.
  // 安定した参照（依存配列は空）。`consume` は渡されたバッチだけを正確に取り除くので、
  // 現在のスナップショットをクロージャで保持する必要がない。
  const consume = useCallback(
    (handled: readonly DaemonMidTurnMessageInjectedData[]) =>
      consumeSidechannelMidTurnInjected(handled),
    [],
  );
  return { batches, consume };
}
