/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Feature gate for cross-session peer messaging.
 *
 * Everything in `src/messaging/` hangs off this one predicate: when it is false
 * no socket is bound, no session registry entry is written, `ListAgents` is not
 * registered, and `SendMessage` renders its original description. `ListAgents`
 * additionally needs {@link isListAgentsToolEnabled}.
 *
 * 日本語
 * セッション間のピアメッセージング（cross-session peer messaging）の機能ゲート（feature gate）。
 *
 * `src/messaging/` 配下のすべてがこの 1 つの判定に依存している。これが false のときは、
 * ソケットを bind せず、セッションレジストリへの登録も書き込まず、`ListAgents` ツールも登録されず、
 * `SendMessage` は元の（チーム機能用の）説明文のままになる。`ListAgents` にはさらに
 * {@link isListAgentsToolEnabled} も必要。
 *
 * 【補足】このファイルの役割: 機能フラグ（config/feature-flags.ts の isFeatureOpen）を 3 つ束ねた判定関数群。
 * - CROSS_SESSION: 機能全体のオン/オフ
 * - CROSS_SESSION_LIST_AGENTS: ListAgents ツールをモデルに与えるか
 * - CROSS_SESSION_MODE_EMIT: 権限モードの申告（from-mode）を送受信で使うか
 */

import { isFeatureOpen } from '../config/feature-flags.js';

export const CROSS_SESSION_FEATURE_NAME = 'CROSS_SESSION';

/**
 * Whether cross-session peer messaging is available in this process.
 *
 * Windows is unsupported: the transport relies on Unix filesystem permissions
 * (0700 directory, 0600 socket) for same-user isolation, and named pipes have a
 * different ACL model that this implementation does not handle.
 *
 * 日本語
 * このプロセスでセッション間のピアメッセージングが利用可能かどうか。
 *
 * Windows は非対応。トランスポートは同一ユーザー間の隔離に Unix のファイルシステム権限
 * （ディレクトリ 0700、ソケット 0600）を頼っており、名前付きパイプ（named pipe）は
 * この実装が扱わない別の ACL モデルを持つため。
 */
export function isCrossSessionMessagingEnabled(): boolean {
  if (process.platform === 'win32') return false;
  return isFeatureOpen(CROSS_SESSION_FEATURE_NAME);
}

export const CROSS_SESSION_LIST_AGENTS_FEATURE_NAME =
  'CROSS_SESSION_LIST_AGENTS';

/**
 * Whether the model is given `ListAgents`.
 *
 * Default off. A tool whose only purpose is listing other sessions is a
 * standing cue to go and contact them, and the model does, unprompted. Without
 * it the model reaches a peer only through a label the user @-mentioned or the
 * `from` address of a message the peer sent; the user lists sessions with
 * `/peers`.
 *
 * 日本語
 * モデルに `ListAgents` ツールを与えるかどうか。
 *
 * 既定はオフ。他のセッションを一覧するだけのツールがあると、それ自体が「連絡を取りに行け」という
 * 常時の合図になり、実際にモデルは頼まれてもいないのに連絡を取りに行ってしまう。このツールが無ければ、
 * モデルがピアに到達できるのは、ユーザーが @ でメンションしたラベルか、ピアから届いたメッセージの
 * `from` アドレス経由に限られる。ユーザー自身は `/peers` でセッションを一覧できる。
 */
export function isListAgentsToolEnabled(): boolean {
  return (
    isCrossSessionMessagingEnabled() &&
    isFeatureOpen(CROSS_SESSION_LIST_AGENTS_FEATURE_NAME)
  );
}

export const CROSS_SESSION_MODE_EMIT_FEATURE_NAME = 'CROSS_SESSION_MODE_EMIT';

/**
 * Whether a sender may declare its permission-mode class to peers.
 *
 * Default off, and applied on both sides: with it off we neither stamp
 * `from-mode` nor honour one a peer stamps anyway. Honouring the attribute is a
 * convenience between cooperating sessions, never a control — it is
 * self-declared and any same-user process can forge it — so the default is to
 * ignore it and let permission-mode parity fall back to holding for review.
 *
 * Gating only the send side would be worse than not gating at all: a peer on an
 * older build would keep asserting and would keep sliding past this session's
 * gate.
 *
 * 日本語
 * 送信側が自分の権限モードの分類をピアに申告してよいかどうか。
 *
 * 既定はオフで、送信と受信の両側に適用される。オフのときは `from-mode` を付けもしないし、
 * ピアが勝手に付けてきても尊重しない。この属性を尊重するのは協調するセッション同士の便宜であって、
 * 決して制御（セキュリティ上の仕組み）ではない。自己申告であり、同じユーザーの任意のプロセスが
 * 偽造できるからだ。そのため既定では無視し、権限モードの同等性判定はレビュー待ちに保留する側に倒す。
 *
 * 送信側だけをゲートするのは、まったくゲートしないより悪い。古いビルドのピアは申告し続け、
 * このセッションのゲートをすり抜け続けてしまうからだ。
 */
export function isPeerModeEmitEnabled(): boolean {
  return (
    isCrossSessionMessagingEnabled() &&
    isFeatureOpen(CROSS_SESSION_MODE_EMIT_FEATURE_NAME)
  );
}
