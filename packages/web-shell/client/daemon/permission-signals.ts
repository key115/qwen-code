// 【補足】このファイルの役割: 保留中の権限リクエスト（ツール実行の承認待ち）集合の前後差分から、
// チャットコントローラー（chat-controller.ts）が必要とする「承認の有効性（currency）」と
// 「決定の確定（decision settlement）」のシグナルを導出する純粋関数を提供する。
// 呼び出し元は daemon/useDaemonChatController.ts。
import type { DaemonDecisionSettlement } from './chat-controller.js';

/**
 * The permission-derived signals the daemon controller needs but the provider
 * does not expose as explicit channels: approval currency and decision
 * settlement. Both are derived from the pending-permission set across renders.
 *
 * Currency: a request is live while its permission is pending. It is marked
 * not-live only when it leaves the pending set *without* this controller having
 * answered it — i.e. it was superseded. A request this controller answered stays
 * live so its decision can establish; the engine releases the identity itself on
 * establishment.
 *
 * Decision settlement: when a permission this controller answered leaves the
 * pending set, the daemon applied the answer, so an `applied: true` settlement is
 * emitted for that request. This is authoritative evidence (the block resolved),
 * not the transport's admission.
 *
 * 日本語
 * デーモンコントローラーが必要とするが、プロバイダーが明示的なチャネルとしては公開していない、
 * 権限由来のシグナル: 承認の有効性（currency）と決定の確定（decision settlement）。
 * どちらもレンダー間での保留中権限集合の変化から導出する。
 *
 * 有効性: リクエストはその権限が保留中である間は有効（live）。このコントローラーが回答しないまま
 * 保留集合から外れた場合、つまり別のものに置き換えられた（superseded）場合にのみ、無効
 * （not-live）とマークされる。このコントローラーが回答したリクエストは、決定が確立できるよう
 * 有効なまま残り、確立時にエンジン自身がその識別子を解放する。
 *
 * 決定の確定: このコントローラーが回答した権限が保留集合から外れたとき、デーモンは回答を適用
 * したので、そのリクエストについて `applied: true` の確定を発行する。これは権威ある証拠
 * （ブロックが解決された）であり、通信層が受理したというだけのことではない。
 *
 * 【補足】フィールド: currency は [requestId, live] のタプル列、decisions は確定した決定の列、
 * answered は次回呼び出しに引き継ぐ「回答済みだがまだ保留中」の requestId 集合。
 * `readonly [requestId: string, live: boolean]` は名前付き要素のタプル型（Java には無い構文）。
 */
export interface PermissionSignals {
  readonly currency: ReadonlyArray<readonly [requestId: string, live: boolean]>;
  readonly decisions: readonly DaemonDecisionSettlement[];
  readonly answered: ReadonlySet<string>;
}

// 【補足】prevPending（前回の保留集合）と nextPending（今回の保留集合）、answered（回答済み集合）を
// 受け取り、差分からシグナルを計算する。入力は変更せず、新しい answered 集合を返す（不変更新）。
export function derivePermissionSignals(
  prevPending: ReadonlySet<string>,
  nextPending: ReadonlySet<string>,
  answered: ReadonlySet<string>,
): PermissionSignals {
  const currency: Array<readonly [string, boolean]> = [];
  const decisions: DaemonDecisionSettlement[] = [];
  const nextAnswered = new Set(answered);

  // A newly pending request is live.
  // 新たに保留になったリクエストは有効（live）。
  for (const requestId of nextPending) {
    if (!prevPending.has(requestId)) {
      currency.push([requestId, true]);
    }
  }

  // A request that left the pending set was resolved. If this controller
  // answered it, the daemon applied the answer (decision settlement); the
  // request stays live so the decision can establish. Otherwise it was
  // superseded, so it is no longer live.
  //
  // 日本語
  // 保留集合から外れたリクエストは解決済み。このコントローラーが回答したものなら、デーモンが
  // 回答を適用した（決定の確定）。決定が確立できるようリクエストは有効なままにする。
  // そうでなければ置き換えられたので、もう有効ではない。
  for (const requestId of prevPending) {
    if (nextPending.has(requestId)) continue;
    if (nextAnswered.has(requestId)) {
      decisions.push({ requestId, applied: true });
      nextAnswered.delete(requestId);
    } else {
      currency.push([requestId, false]);
    }
  }

  return { currency, decisions, answered: nextAnswered };
}
