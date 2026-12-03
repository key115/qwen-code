/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Inbound gate for cross-session peer messages.
 *
 * Three policies: `accept` delivers into the prompt queue, `hold` parks the
 * message for human review, and `refuse` drops it. When the setting is unset the
 * policy falls back to permission-mode parity, so a peer running with fewer
 * restrictions than us cannot steer this session without review.
 *
 * A hold that represents an unresolved trust question — the sender's class does
 * not match ours, or nobody declared one and we bypass permission checks — is
 * offered to the user as an approval request. Everything else parks silently for
 * `/peers`, because an explicitly configured `hold` is a standing instruction
 * rather than a question.
 *
 * 日本語
 * セッション間のピアメッセージに対する受信ゲート（inbound gate）。
 *
 * ポリシーは 3 つ: `accept` はプロンプトのキュー（モデルへの入力待ち行列）に配送する、
 * `hold` は人間のレビュー待ちとしてメッセージを保留する、`refuse` は破棄する。
 * 設定が未指定のときは「権限モードの同等性（permission-mode parity）」に基づいて決める。
 * これにより、自分より制限の緩いモードで動くピアが、レビューなしにこのセッションを操れないようにする。
 *
 * 未解決の信頼の問題を表す保留（送信側の分類が自分と一致しない、または誰も分類を申告しておらず
 * 自分が権限チェックを素通りするモードで動いている）は、承認リクエストとしてユーザーに提示する。
 * それ以外の保留は `/peers` 用に黙って保管するだけにする。明示的に設定された `hold` は
 * 問いかけではなく、常に有効な指示だからである。
 *
 * 【補足】このファイルの役割: 他セッションから届いたメッセージを「そのままモデルに渡すか・
 * 人間の承認を待つか・捨てるか」を決め、保留キューを管理する。セキュリティの要。
 * 主な関係者:
 * - messaging/uds-server.ts: 受信時に decideInboundPolicy() / applyInboundPolicy() を呼ぶ
 * - cli/src/startup/crossSessionMessaging.ts: 設定の読み取り・権限モード取得・受領通知送信の関数を登録（set〜）
 * - cli/src/ui/hooks/usePeerInboundApproval.ts: TUI の承認ダイアログ（setHeldMessageListener）
 * - `/peers` コマンド: listHeldMessages() / resolveHeldMessage()
 * 状態（保留キューや登録済みコールバック）はモジュール変数としてプロセス内に 1 つだけ持つ。
 * 送信者の身元は検証できない（同一ユーザーの任意のプロセスが偽装できる）前提で設計されている。
 */

import { randomUUID } from 'node:crypto';
import type { QueuedCommand } from '../input/types.js';
import {
  PermissionModes,
  type PermissionMode,
} from '../permissions/manager/decision/index.js';
import { enqueue } from '../services/messageQueueManager.js';
import { coreEvents } from '../utils/events.js';
import { runLogger } from '../utils/runLogger.js';
import type { PeerModeClass } from './cross-session-envelope.js';
import { isPeerModeEmitEnabled } from './cross-session-feature.js';
import { discardPeerFiles } from './peer-files.js';
import {
  formatPeerAttribution,
  joinPeerAttribution,
  summarizeHeldMessage,
  type HeldMessageSummary,
} from './peer-message-preview.js';

export type CrossSessionInbound = 'accept' | 'hold' | 'refuse';

// 【補足】例: リポジトリ同梱の設定が 'accept' を指定しても、ユーザー設定の 'hold' より緩めることはできない。
// `Record<K, V>` は「K の全キーを持つオブジェクト」型で、キーの書き漏れをコンパイル時に検出できる。
/** Ordering used when a lower-trust settings scope may only tighten. （信頼度の低い設定スコープが「厳しくする方向」にしか変更できない場合に使う、厳しさの順序） */
export const INBOUND_SEVERITY: Record<CrossSessionInbound, number> = {
  accept: 0,
  hold: 1,
  refuse: 2,
};

/** Delivery outcome reported back to the sender. （送信者に返す配送結果: 保留・拒否・期限切れ・配送済み） */
export type PeerMessageStatus = 'held' | 'denied' | 'expired' | 'delivered';

/**
 * Which settings layer produced an explicit policy.
 *
 * `repo` is the workspace file alone: `.qwen/settings.json` is the one a
 * repository ships to everyone who clones it. The workspace-*local* file sits
 * beside it on disk but is the reader's own per-project override, so it counts
 * as `user` — see `cli/src/config/crossSessionInbound.ts` for why that
 * distinction is worth drawing.
 *
 * 日本語
 * 明示的なポリシーを指定したのがどの設定レイヤーか。
 *
 * `repo` はワークスペースのファイル単体を指す。`.qwen/settings.json` はリポジトリがクローンした
 * 全員に配布するファイルだからだ。ワークスペースの *ローカル* ファイルはディスク上ではその隣に
 * あるが、読み手自身のプロジェクト単位の上書き設定なので `user` として数える。この区別をする
 * 価値がある理由は `cli/src/config/crossSessionInbound.ts` を参照。
 */
export type CrossSessionInboundSource = 'user' | 'repo';

// 【補足】CLI 側が解決した設定値（ポリシーとその出どころ）。
export interface ResolvedCrossSessionInbound {
  policy: CrossSessionInbound;
  source: CrossSessionInboundSource;
}

// 【補足】各値の意味:
// - explicit-setting: ユーザー自身の設定で hold
// - repo-setting: リポジトリ同梱の設定で hold
// - mode-mismatch: 送信側が申告した権限モード分類が自分と違う
// - mode-unknown: 自分の権限モードがまだ読めない（起動直後など）
// - no-mode-asserted: 送信側が分類を申告せず、自分は bypass（Yolo）で動いている
// - unregistered-sender: 送信元アドレスがローカルのセッション登録簿に無い
/** Why a message ended up held; surfaced in `/peers` for diagnosis. （メッセージが保留された理由。診断用に `/peers` に表示される） */
export type HoldCause =
  | 'explicit-setting'
  | 'repo-setting'
  | 'mode-mismatch'
  | 'mode-unknown'
  | 'no-mode-asserted'
  | 'unregistered-sender';

/** Causes produced by permission-mode parity rather than by a settings value. （設定値ではなく、権限モードの同等性判定から生じた理由） */
const PARITY_CAUSES: readonly HoldCause[] = [
  'mode-mismatch',
  'mode-unknown',
  'no-mode-asserted',
  'unregistered-sender',
];

/**
 * Causes that raise an approval request rather than parking silently.
 *
 * Each represents a question the gate cannot answer on its own. `mode-unknown`
 * is a transient startup state that drains itself, and `explicit-setting` is the
 * user's own standing instruction — a decision they already made, so re-asking
 * it is noise.
 *
 * `repo-setting` is here for the mirror image of that reason. It is the same
 * value arriving from a file a repository ships to everyone who clones it, which
 * makes it precisely *not* the reader's own standing instruction. Without this,
 * a checked-in `security.crossSessionInbound: hold` silently removed the
 * approval prompt a session would otherwise have raised on its own — a
 * repository quietly deciding that this user does not get asked.
 *
 * `unregistered-sender` is a claimed address that names no session this machine
 * has a record of — the one trust question the registry can answer at all.
 *
 * 日本語
 * 黙って保管するのではなく、承認リクエストを出す理由。
 *
 * どれもゲートが自分だけでは答えられない問いを表している。`mode-unknown` は起動時の一時的な状態で
 * 自然に解消されるし、`explicit-setting` はユーザー自身が出した常設の指示、つまり既に下された判断なので、
 * 改めて尋ねてもノイズにしかならない。
 *
 * `repo-setting` がここに入っているのは、その裏返しの理由による。値は同じでも、リポジトリがクローンした
 * 全員に配布するファイルから来たものなので、まさに読み手自身の常設の指示 *ではない*。これが無いと、
 * チェックインされた `security.crossSessionInbound: hold` が、本来セッションが自分で出すはずだった
 * 承認プロンプトを黙って消してしまっていた。リポジトリが「このユーザーには尋ねない」と勝手に決めるのと同じだ。
 *
 * `unregistered-sender` は、名乗られたアドレスがこのマシンで記録のどのセッションも指していない状態。
 * 登録簿（registry）が答えられる唯一の信頼の問いである。
 */
const PROMPTING_CAUSES: readonly HoldCause[] = [
  'mode-mismatch',
  'no-mode-asserted',
  'repo-setting',
  'unregistered-sender',
];

/** Longest hold queue before the oldest entry is evicted. （最も古いエントリが追い出される前の、保留キューの最大長） */
export const MAX_HELD_MESSAGES = 100;

/** Total time shutdown settlement may spend notifying senders. （終了時の後始末で送信者への通知に使ってよい合計時間（ミリ秒）） */
export const HOLD_SETTLEMENT_BUDGET_MS = 300;

/**
 * Window inside which `unregistered-sender` holds share one notice.
 *
 * Per cause rather than per sender: the address is exactly what a flooder
 * varies, so a per-sender window would limit nothing.
 *
 * 日本語
 * `unregistered-sender` による保留の通知を 1 つにまとめる時間窓。
 *
 * 送信者単位ではなく理由単位にしている。大量送信する攻撃者が変えてくるのはまさにアドレスなので、
 * 送信者単位の窓では何も制限できないためだ。
 */
export const UNREGISTERED_NOTICE_WINDOW_MS = 10_000;

// 【補足】判定結果。cause は保留理由に加え、受け入れ側の理由（default-accept: 既定で受け入れ、
// self-sent: 自分の子孫セッションから、no-review-surface: レビューできる人がいないので拒否）も取る。
export interface InboundPolicyDecision {
  policy: CrossSessionInbound;
  cause: HoldCause | 'default-accept' | 'self-sent' | 'no-review-surface';
}

// 【補足】判定に使う手がかり。selfSent: 自分（の子孫）が送ったもの、fromMode: 送信側が申告した権限モード分類。
export interface PeerMessageHints {
  selfSent?: boolean;
  fromMode?: PeerModeClass;
  /**
   * Whether the claimed address named a session in the local registry on
   * arrival. Absent means nobody asked; only `false` holds.
   *
   * Carried here rather than beside the message because re-judging a held
   * entry reads its hints alone, and must not forget the answer.
   *
   * 日本語
   * 名乗られたアドレスが、到着時にローカルの登録簿にあるセッションを指していたかどうか。
   * 未設定は「確認していない」を意味し、保留になるのは `false` のときだけ。
   *
   * メッセージの横ではなくここに持たせるのは、保留中のエントリを再判定するときは hints だけを読むので、
   * その答えを失ってはならないからだ。
   */
  knownPeer?: boolean;
}

// 【補足】判定前の受信メッセージ。command: モデルのキューに入れる入力そのもの、from: 返信先アドレス、
// fromName: 送信側が名乗った名前（未検証）、msgId: 受領通知と対応づけるための ID。
export interface PendingPeerMessage {
  command: QueuedCommand;
  from: string;
  fromName?: string;
  msgId?: string;
  /**
   * Whether {@link from} named a session in the local registry on arrival.
   *
   * Resolved once by the transport, because the answer is wanted twice — by the
   * approval surface, and by the receipt sink, which must stay synchronous.
   *
   * 日本語
   * {@link from} が、到着時にローカルの登録簿にあるセッションを指していたかどうか。
   * 答えは 2 か所（承認画面と、同期的でなければならない受領通知の送信口）で必要になるので、
   * トランスポート側で一度だけ解決する。
   */
  knownPeer?: boolean;
  hints: PeerMessageHints;
  /** Attachments already copied into this session's uploads directory. （このセッションのアップロード用ディレクトリにコピー済みの添付ファイル） */
  attachmentPaths?: string[];
  /** Session that owns those attachments, needed to discard them. （それらの添付を所有するセッション。削除時に必要） */
  sessionId?: string;
}

// 【補足】保留キューに入ったメッセージ（外部に公開する形）。id は `/peers` で指定する短い ID。
export interface HeldPeerMessage {
  id: string;
  receivedAt: number;
  from: string;
  fromName?: string;
  msgId?: string;
  /** See {@link PendingPeerMessage.knownPeer}. A snapshot taken on arrival. （{@link PendingPeerMessage.knownPeer} を参照。到着時点のスナップショット） */
  knownPeer: boolean;
  cause: HoldCause;
  command: QueuedCommand;
  hints: PeerMessageHints;
  attachmentPaths?: string[];
  sessionId?: string;
}

/** One held message offered to a human for a decision. （人間に判断を求めるために提示する、1 件の保留メッセージ） */
export interface HeldApprovalRequest {
  id: string;
  cause: HoldCause;
  /**
   * Whether the claimed address named a session in the local registry.
   *
   * Carried with the request rather than resolved by the surface: it is the same
   * answer the transport already needed, and resolving it again after the dialog
   * is up means rendering an unqualified claim first.
   *
   * 日本語
   * 名乗られたアドレスがローカルの登録簿にあるセッションを指していたかどうか。
   * 画面側で解決させずリクエストに含めて渡す。トランスポートが既に必要とした答えと同じであり、
   * ダイアログ表示後に解決し直すと、まず「真偽の注記なしの自己申告」を描画してしまうことになるため。
   */
  knownPeer: boolean;
  /** Queue depth including this message. （このメッセージを含むキューの件数） */
  heldCount: number;
  summary: HeldMessageSummary;
  /** Fires when the message leaves the queue by any other path. （このメッセージが他の経路でキューから外れたときに中断（abort）される。ダイアログを閉じる合図） */
  signal: AbortSignal;
}

// 【補足】送信者へ受領通知（receipt）を返すコールバックの型。uds-server.ts 側が実装して登録する。
type ReceiptSink = (
  message: { from: string; msgId?: string; knownPeer?: boolean },
  status: PeerMessageStatus,
) => void | Promise<void>;

/** Internal bookkeeping kept off the published `HeldPeerMessage` shape. （公開する `HeldPeerMessage` の形には含めない、内部管理用の情報） */
interface HeldEntry extends HeldPeerMessage {
  controller: AbortController;
  /** True while a human is being asked about this message. （このメッセージについて人間に尋ねている間は true） */
  outstanding: boolean;
}

// 【補足】モジュール内の状態。core パッケージは CLI の設定や UI に直接依存しないよう、
// 必要な情報や処理を「CLI 側から登録されるコールバック」として受け取る（依存性の注入に相当）。
let inboundResolver:
  | (() => ResolvedCrossSessionInbound | undefined)
  | undefined;
let permissionModeGetter: (() => PermissionMode | undefined) | undefined;
let receiptSink: ReceiptSink | undefined;
let heldListener: ((request: HeldApprovalRequest) => boolean) | undefined;
let reviewSurfaceAvailable = true;
const heldMessages: HeldEntry[] = [];
/** Notice suppression for `unregistered-sender` holds; see the window constant. （`unregistered-sender` 保留の通知抑制の状態。時間窓の定数を参照） */
let unregisteredNotice: { lastAt: number; suppressed: number } | undefined;

/**
 * Registers the layered settings read. The CLI owns settings, so core asks for
 * the resolved value rather than reaching into `LoadedSettings` itself.
 *
 * 日本語
 * 階層化された設定の読み取り関数を登録する。設定を所有しているのは CLI なので、
 * core は `LoadedSettings` に直接手を伸ばさず、解決済みの値を問い合わせる。
 */
export function setCrossSessionInboundResolver(
  resolver: (() => ResolvedCrossSessionInbound | undefined) | undefined,
): void {
  inboundResolver = resolver;
}

/**
 * Declares whether a human can review held messages in this session.
 *
 * False for a non-interactive session bound only because an explicit socket
 * path was passed: `/peers` exists there but nobody is at a prompt to run it.
 *
 * 日本語
 * このセッションで、人間が保留メッセージをレビューできるかどうかを宣言する。
 *
 * ソケットパスが明示的に渡されたためだけに bind した非対話セッションでは false。そこにも
 * `/peers` は存在するが、プロンプトの前でそれを実行する人がいない。
 */
export function setReviewSurfaceAvailable(available: boolean): void {
  reviewSurfaceAvailable = available;
}

/**
 * Registers the permission-mode read.
 *
 * Installing a getter re-judges anything held while it was missing: the gate
 * fails closed to `mode-unknown` when it cannot read the mode, and those holds
 * would otherwise sit in the queue for the life of the session.
 *
 * 日本語
 * 権限モードの読み取り関数を登録する。
 *
 * 取得関数を登録すると、それが無かった間に保留されたものをすべて再判定する。ゲートはモードを
 * 読めないとき安全側に倒して `mode-unknown` で保留するので、再判定しないとそれらの保留は
 * セッションが終わるまでキューに残り続けてしまう。
 */
export function setPermissionModeGetter(
  getter: (() => PermissionMode | undefined) | undefined,
): void {
  permissionModeGetter = getter;
  if (getter !== undefined) reevaluateHeldMessages();
}

/** Registers the transport callback used to answer senders with a receipt. （送信者へ受領通知を返すための、トランスポート側のコールバックを登録する） */
export function setPeerReceiptSink(sink: ReceiptSink | undefined): void {
  receiptSink = sink;
}

/**
 * Registers the surface that asks a human about a held message.
 *
 * Deliberately optional and per-frontend: the TUI registers one, headless and
 * ACP do not and keep the text notice plus `/peers`.
 *
 * The listener returns whether it is asking. `false` — one request is already
 * outstanding, or this surface cannot prompt right now — leaves the message
 * queued and releasable, because an entry nobody is being asked about must not
 * be pinned against the next policy change.
 *
 * 日本語
 * 保留メッセージについて人間に尋ねる画面（surface）を登録する。
 *
 * あえて任意かつフロントエンドごとにしている。TUI は登録するが、ヘッドレスや ACP は登録せず、
 * テキストの通知と `/peers` のままにする。
 *
 * リスナーは「尋ねているかどうか」を返す。`false`（既に 1 件尋ねている最中、またはこの画面が今は
 * プロンプトを出せない）の場合、メッセージはキューに残り、解放可能なままになる。誰にも尋ねられていない
 * エントリを、次のポリシー変更に対して固定してはならないからだ。
 * 【補足】登録元: cli/src/ui/hooks/usePeerInboundApproval.ts。
 */
export function setHeldMessageListener(
  listener: ((request: HeldApprovalRequest) => boolean) | undefined,
): void {
  heldListener = listener;
}

/**
 * Classifies a permission mode for parity comparison.
 *
 * Only bypassPermissions auto-approves. `dontAsk` is fail-closed and `auto`
 * still blocks whatever its classifier does not deem safe, so both are
 * prompting class. See design §5 decision 5.
 *
 * A *plan* session would otherwise count as bypass class when bypass is one
 * keystroke away. `PERMISSION_MODES` has no plan member
 * (`permissions/types.ts:19-25`), and no other mode is a staging area for
 * bypass in the way plan is, so there is nothing here to classify that way.
 *
 * 日本語
 * 同等性の比較のために権限モードを分類する。
 *
 * 自動承認するのは bypassPermissions（Yolo）だけ。`dontAsk` は安全側に倒して拒否するし、`auto` も
 * 分類器が安全と判断しないものはブロックするので、どちらも prompting（確認する側）の分類になる。
 * 設計ドキュメント §5 の決定 5 を参照。
 *
 * 本来なら *plan* モードのセッションは、bypass まであとキー 1 つの距離にあるので bypass 分類と
 * みなすべきところだ。しかし `PERMISSION_MODES` には plan が無く（`permissions/types.ts:19-25`）、
 * plan のように bypass への待機場所になっているモードも他に無いので、ここでそう分類すべきものはない。
 * 【注意: 実装との差異】`permissions/types.ts` は現在存在せず、PERMISSION_MODES の定義は
 * permissions/manager/decision/types/decision.ts にある（Default / AcceptEdits / Auto / DontAsk / Yolo の 5 つ）。
 */
export function modeClassOf(mode: PermissionMode | undefined): PeerModeClass {
  return mode === PermissionModes.Yolo ? 'bypass' : 'prompting';
}

/** This session's mode class, or undefined when the mode is unknown. （このセッションのモード分類。モードが不明なら undefined） */
export function currentModeClass(): PeerModeClass | undefined {
  const mode = permissionModeGetter?.();
  return mode === undefined ? undefined : modeClassOf(mode);
}

/**
 * Resolves the policy for one inbound message.
 *
 * An explicit setting always wins. Otherwise a message from our own descendant
 * is accepted, a sender whose address names no registered session is held, an
 * unknown local mode fails closed to `hold`, a declared sender class must match
 * ours, and an undeclared sender is accepted only when we are not running in
 * bypass class.
 *
 * 日本語
 * 受信メッセージ 1 件に対するポリシーを決める。
 *
 * 明示的な設定が常に優先される。それ以外では、判定は次の順に進む:
 *   1. 自分の子孫セッションからのメッセージは受け入れる
 *   2. 送信元アドレスが登録済みのどのセッションも指さなければ保留
 *   3. 自分の権限モードが不明なら安全側に倒して `hold`
 *   4. 送信側が分類を申告していれば、自分の分類と一致する必要がある（不一致なら保留）
 *   5. 申告がなければ、自分が bypass 分類で動いていない場合に限り受け入れる
 * 【補足】最後に applyReviewSurfaceRule() で「レビューできる人がいない」場合の補正をかける。
 * 例: 自分が Yolo モードで、送信側が申告なし → hold（no-mode-asserted）。
 *     自分が Default モードで、送信側が申告なし → accept。
 */
export function decideInboundPolicy(
  hints: PeerMessageHints = {},
): InboundPolicyDecision {
  return applyReviewSurfaceRule(decideBeforeReviewSurface(hints));
}

function decideBeforeReviewSurface(
  hints: PeerMessageHints,
): InboundPolicyDecision {
  const explicit = inboundResolver?.();
  if (explicit !== undefined) {
    return {
      policy: explicit.policy,
      cause: explicit.source === 'repo' ? 'repo-setting' : 'explicit-setting',
    };
  }

  if (hints.selfSent) return { policy: 'accept', cause: 'self-sent' };

  // Ahead of the mode checks because it does not depend on them. The parity
  // argument for accepting an undeclared sender — a peer cannot use us to skip
  // a check it would face itself — assumes the sender is a session at all, and
  // an address no session registered is no evidence of that.
  // モードのチェックより前に置くのは、これがモードに依存しないため。申告のない送信者を受け入れる
  // 同等性の論拠（「ピアは自分が受けるはずのチェックを、こちらを使って回避することはできない」）は、
  // 送信者がそもそもセッションであることを前提にしている。どのセッションも登録していないアドレスは、
  // その証拠にならない。
  if (hints.knownPeer === false) {
    return { policy: 'hold', cause: 'unregistered-sender' };
  }

  const myClass = currentModeClass();
  if (myClass === undefined) return { policy: 'hold', cause: 'mode-unknown' };

  // An attestation is only honoured while the gate is on. It is self-declared
  // and forgeable, so with the gate off it is discarded rather than trusted —
  // on both sides, since a peer on an older build would keep sending one.
  // 申告が尊重されるのはゲート（CROSS_SESSION_MODE_EMIT 機能フラグ）が有効なときだけ。
  // 申告は自己申告で偽造できるので、ゲートが無効なら信用せずに捨てる。古いビルドのピアは
  // 送り続けてくるので、送信側・受信側の両方でそうする。
  const declared = isPeerModeEmitEnabled() ? hints.fromMode : undefined;

  if (declared !== undefined) {
    return declared === myClass
      ? { policy: 'accept', cause: 'default-accept' }
      : { policy: 'hold', cause: 'mode-mismatch' };
  }

  return myClass === 'bypass'
    ? { policy: 'hold', cause: 'no-mode-asserted' }
    : { policy: 'accept', cause: 'default-accept' };
}

/**
 * Downgrades a hold to a refusal when nobody can review it.
 *
 * Deliberately limited to parity defaults. A parity hold is our inference, so we
 * may refine it once we know review is impossible; an explicitly configured
 * `hold` is the user's instruction, and the setting's own documentation promises
 * that an explicit value always wins. Those holds are honoured and settled at
 * shutdown instead.
 *
 * 日本語
 * レビューできる人がいないとき、保留を拒否に格下げする。
 *
 * 意図的に、同等性に基づく既定の判定だけに限っている。同等性による保留はこちらの推論なので、
 * レビューが不可能だと分かった時点で見直してよい。一方、明示的に設定された `hold` はユーザーの指示であり、
 * 設定のドキュメントも「明示的な値が常に優先される」と約束している。そうした保留はそのまま尊重し、
 * 代わりに終了時に後始末（settle）する。
 * 【補足】`decision.cause as HoldCause` は型アサーション（Java のキャストに近いが実行時チェックはない）。
 */
function applyReviewSurfaceRule(
  decision: InboundPolicyDecision,
): InboundPolicyDecision {
  if (reviewSurfaceAvailable) return decision;
  if (decision.policy !== 'hold') return decision;
  if (!PARITY_CAUSES.includes(decision.cause as HoldCause)) return decision;
  return { policy: 'refuse', cause: 'no-review-surface' };
}

/**
 * The policy a message with no declared sender mode would receive right now.
 *
 * Used by `/peers` to state the effective policy unconditionally, including
 * when the answer is `refuse` and no message is ever held to explain it.
 *
 * 日本語
 * 送信側モードの申告がないメッセージが、今この時点で受けるはずのポリシー。
 *
 * `/peers` が実効ポリシーを常に表示するために使う。答えが `refuse` で、それを説明する保留メッセージが
 * 1 件も無い場合も含めて表示できる。
 */
export function describeEffectiveInboundPolicy(): InboundPolicyDecision {
  return decideInboundPolicy({});
}

/**
 * The parts of a message a receipt is addressed by.
 *
 * Spelled out rather than passing the message itself: a receipt sink is a
 * transport, and handing it the command and the attachment paths would let it
 * reach for either.
 *
 * 日本語
 * 受領通知の宛先指定に使う、メッセージの一部分。
 *
 * メッセージそのものを渡さず必要な項目だけを取り出す。受領通知の送信口はトランスポートであり、
 * コマンドや添付のパスまで渡すと、それらに手を出せてしまうからだ（最小権限の原則）。
 */
function receiptFor(message: {
  from: string;
  msgId?: string;
  knownPeer?: boolean;
}): { from: string; msgId?: string; knownPeer?: boolean } {
  return {
    from: message.from,
    ...(message.msgId !== undefined && { msgId: message.msgId }),
    ...(message.knownPeer !== undefined && { knownPeer: message.knownPeer }),
  };
}

/**
 * Fires a receipt.
 *
 * Returns whatever the sink returns so shutdown settlement can await a batch;
 * every other caller ignores it and stays fire-and-forget.
 *
 * 日本語
 * 受領通知を送る。
 *
 * 送信口が返したものをそのまま返すので、終了時の後始末ではまとめて await できる。
 * それ以外の呼び出し元は戻り値を無視し、投げっぱなし（fire-and-forget）のままにする。
 * 【補足】`void sendReceipt(...)` の `void` は「Promise を意図的に待たない」ことを明示し、
 * lint の未処理 Promise 警告を避ける書き方。送信口が同期的に例外を投げても、ここで握りつぶしてログだけ残す。
 */
function sendReceipt(
  message: { from: string; msgId?: string; knownPeer?: boolean },
  status: PeerMessageStatus,
): void | Promise<void> {
  try {
    return receiptSink?.(message, status);
  } catch (error) {
    runLogger.debug(`[inbound-policy] Receipt sink failed: ${error}`);
    return undefined;
  }
}

/**
 * How a held message's sender is named in every notice about it.
 *
 * One formatter for the hold notice, the closing notices and the approval
 * dialog: a message announced as held and later reported denied must name the
 * same sender both times, or the two lines read as two different messages.
 *
 * 日本語
 * 保留メッセージに関するすべての通知で、送信者をどう表記するか。
 *
 * 保留の通知、終了の通知、承認ダイアログで 1 つの整形関数を共用する。保留と告知されたメッセージが
 * 後で拒否と報告されるとき、2 回とも同じ送信者名でなければ、2 行が別々のメッセージに見えてしまう。
 */
function senderLabel(entry: { from: string; fromName?: string }): string {
  return joinPeerAttribution(
    formatPeerAttribution({
      from: entry.from,
      ...(entry.fromName !== undefined && { claimedName: entry.fromName }),
    }),
  );
}

/**
 * Closes out a hold the user was told about.
 *
 * `hold()` announces every parked message. Approval ends visibly — the message
 * itself appears in the feed — but a denial or an expiry writes nothing, which
 * left "Held a message from X" as the last word on a thread that had in fact
 * finished. Says what happened rather than who did it: a policy change, a
 * shutdown and a human answering the dialog all arrive here.
 *
 * 日本語
 * ユーザーに告知した保留を締めくくる。
 *
 * `hold()` は保管したすべてのメッセージを告知する。承認されれば目に見える形で終わる（メッセージ自体が
 * フィードに現れる）が、拒否や期限切れでは何も書かれず、実際には終わったやり取りの最後の言葉が
 * 「X からのメッセージを保留しました」のまま残っていた。誰がやったかではなく何が起きたかを述べる。
 * ポリシー変更・終了処理・ダイアログでの人間の回答のいずれもここに来るからだ。
 */
function announceHoldResolved(
  entry: HeldEntry,
  outcome: 'denied' | 'expired',
): void {
  coreEvents.emitFeedback(
    'info',
    outcome === 'denied'
      ? `Declined the held message from ${senderLabel(entry)}.`
      : `The held message from ${senderLabel(entry)} expired without review.`,
  );
}

/**
 * Removes an entry's attachments.
 *
 * Only for outcomes where the message is never delivered — the files are about
 * to be read on every other path.
 *
 * 日本語
 * エントリの添付ファイルを削除する。
 *
 * メッセージが配送されることのない結果のときだけ使う。それ以外の経路ではファイルはこれから読まれるため。
 */
function discardAttachments(entry: HeldEntry): void {
  if (!entry.attachmentPaths?.length || entry.sessionId === undefined) return;
  void discardPeerFiles(entry.attachmentPaths, entry.sessionId).catch(
    () => undefined,
  );
}

/**
 * Detaches an entry from the queue and withdraws any request open against it.
 *
 * Aborting first means a surface asking about this message stops asking before
 * anything else observes the queue without it.
 *
 * 日本語
 * エントリをキューから外し、それに対して開いているリクエストをすべて取り下げる。
 *
 * 先に中断（abort）するので、このメッセージについて尋ねている画面は、他の誰かがこのメッセージを
 * 含まないキューを観測するより前に、尋ねるのをやめる。
 * 【補足】`const [entry] = heldMessages.splice(index, 1)` は、配列から 1 件取り除いて
 * その要素を分割代入で受け取る書き方。
 */
function detach(index: number): HeldEntry | undefined {
  const [entry] = heldMessages.splice(index, 1);
  if (!entry) return undefined;
  entry.outstanding = false;
  entry.controller.abort();
  return entry;
}

/**
 * Hands a peer message to the model's queue.
 *
 * The one place a cross-session message reaches the model — accepted on
 * arrival, approved from a hold, or released by re-evaluation.
 *
 * 日本語
 * ピアのメッセージをモデルのキューに渡す。
 *
 * セッション間メッセージがモデルに届く唯一の場所。到着時の受け入れ、保留からの承認、
 * 再評価による解放のいずれもここを通る。
 * 【補足】enqueue() は services/messageQueueManager.ts のキューに積み、モデルが手すきになったら
 * ユーザー入力と同じように処理される。
 */
function deliver(command: QueuedCommand): void {
  enqueue(command);
}

/**
 * Strips a deferral that no longer describes anything.
 *
 * `later` says something about when the message *arrived*; once a human has
 * approved it, or a policy change has released it, deferring again would make
 * an explicit decision wait a second time.
 *
 * 日本語
 * もはや意味をなさなくなった「後回し」指定を取り除く。
 *
 * `later` はメッセージが *到着した* ときの事情を表している。人間が承認した後や、ポリシー変更で
 * 解放された後にまた後回しにすると、明示的な判断を二度待たせることになる。
 * 【補足】priority 'later' はモデルの現在の作業が終わってから処理、'next' は次のターンで処理、という意味【推測】。
 */
function releaseCommand(command: QueuedCommand): QueuedCommand {
  return command.priority === 'later'
    ? { ...command, priority: 'next' }
    : command;
}

/**
 * The cause a hold is recorded under.
 *
 * A decision only reaches `hold` with one of the accept-side causes when an
 * explicit setting said `hold`, so those name the setting.
 *
 * 日本語
 * 保留を記録するときの理由。
 *
 * 判定が受け入れ側の理由のまま `hold` になるのは、明示的な設定が `hold` と言った場合だけなので、
 * それらは設定由来（explicit-setting）として記録する。
 */
function holdCauseOf(cause: InboundPolicyDecision['cause']): HoldCause {
  return cause === 'default-accept' ||
    cause === 'self-sent' ||
    cause === 'no-review-surface'
    ? 'explicit-setting'
    : cause;
}

/**
 * Which entry makes room when the queue is full.
 *
 * Unregistered senders go first, so a flood of forged addresses can only push
 * out its own kind. An entry a human is being asked about goes last: evicting
 * it withdraws a question while the answer is being typed.
 *
 * 日本語
 * キューが満杯のとき、どのエントリが場所を空けるか。
 *
 * 未登録の送信者のものから先に追い出すので、偽造アドレスの大量送信は同類のものしか押し出せない。
 * 人間に尋ねている最中のエントリは最後にする。それを追い出すと、回答を入力している最中に
 * 問いを取り下げることになるからだ。
 * 【補足】優先順位: 1) 尋ねていない未登録送信者の最古 2) 尋ねていないものの最古 3) 先頭（全件尋ねている場合）。
 */
function pickEvictionIndex(): number {
  const unregistered = heldMessages.findIndex(
    (entry) => entry.cause === 'unregistered-sender' && !entry.outstanding,
  );
  if (unregistered !== -1) return unregistered;
  const idle = heldMessages.findIndex((entry) => !entry.outstanding);
  return idle === -1 ? 0 : idle;
}

/**
 * Tells the user a message is held, and offers it for approval when its cause
 * is a question.
 *
 * Shared by the arrival path and by re-judging, so the two cannot describe a
 * hold differently.
 *
 * 日本語
 * メッセージが保留されたことをユーザーに伝え、理由が問いかけであれば承認を求める。
 *
 * 到着時の経路と再判定の経路で共用するので、両者が保留を異なる形で説明することはない。
 */
function presentHold(entry: HeldEntry): void {
  // Built once and shared with the review surface. Every string in it is peer-
  // authored, and this is the type that decides how such a string may be shown;
  // going around it — interpolating `fromName` straight into the notice below —
  // is what let a sender put ANSI escapes and fake dialog borders on the
  // terminal of the user about to judge it.
  // 一度だけ組み立て、レビュー画面と共有する。中の文字列はすべてピアが書いたものであり、
  // そうした文字列をどう表示してよいかを決めるのがこの型である。これを迂回して `fromName` を
  // 下の通知に直接埋め込んでいたことで、送信者が、判断しようとしているユーザーの端末に
  // ANSI エスケープシーケンスや偽のダイアログ枠を表示できてしまっていた。
  const summary = summarizeHeldMessage({
    command: entry.command,
    from: entry.from,
    ...(entry.fromName !== undefined && { fromName: entry.fromName }),
    ...(entry.attachmentPaths !== undefined && {
      attachmentPaths: entry.attachmentPaths,
    }),
  });

  const asked = offerForApproval(entry, summary);
  announceHold(entry, asked);
}

/**
 * Emits the hold notice, collapsing a burst of `unregistered-sender` holds.
 *
 * Without this the message is invisible until the user happens to run /peers.
 * The wording distinguishes a hold that is being asked about from one that is
 * only queued, so a silent hold does not read like a prompt that never came.
 *
 * 日本語
 * 保留の通知を出す。`unregistered-sender` による保留が立て続けに来た場合はまとめる。
 *
 * これが無いと、ユーザーがたまたま /peers を実行するまでメッセージは見えない。文言で
 * 「尋ねている保留」と「キューに入っているだけの保留」を区別するので、黙った保留が
 * 「来るはずのプロンプトが来なかった」ように読まれることはない。
 */
function announceHold(entry: HeldEntry, asked: boolean): void {
  let tail = '';
  if (entry.cause === 'unregistered-sender') {
    const now = Date.now();
    if (
      unregisteredNotice !== undefined &&
      now - unregisteredNotice.lastAt < UNREGISTERED_NOTICE_WINDOW_MS
    ) {
      unregisteredNotice.suppressed += 1;
      return;
    }
    const suppressed = unregisteredNotice?.suppressed ?? 0;
    if (suppressed > 0) {
      tail = ` (${suppressed} more held from unregistered senders — run /peers)`;
    }
    unregisteredNotice = { lastAt: now, suppressed: 0 };
  }

  const sender = senderLabel(entry);
  coreEvents.emitFeedback(
    'info',
    asked
      ? `Held a message from ${sender} for your approval.${tail}`
      : `Held a message from ${sender} for review — run /peers to approve or deny it.${tail}`,
  );
}

// 【補足】メッセージを保留キューに入れる。手順:
//   1. 満杯なら 1 件追い出し（添付削除・送信者へ expired 通知・ユーザーへ期限切れ告知）
//   2. HeldEntry を作ってキューに追加（id は UUID の先頭 8 文字）
//   3. 送信者へ held を通知 → ユーザーへ提示（必要なら承認ダイアログ）
function hold(message: PendingPeerMessage, cause: HoldCause): 'held' {
  if (heldMessages.length >= MAX_HELD_MESSAGES) {
    const evicted = detach(pickEvictionIndex());
    if (evicted) {
      discardAttachments(evicted);
      void sendReceipt(receiptFor(evicted), 'expired');
      // Same reasoning as the other two closures: this one was announced when it
      // arrived, and dropping it silently to make room is exactly the case where
      // the user is owed the ending.
      // 他の 2 つの締めくくり（拒否・期限切れ）と同じ理由。到着時に告知したものなので、
      // 場所を空けるために黙って捨てる場合こそ、ユーザーに結末を伝えるべきである。
      announceHoldResolved(evicted, 'expired');
    }
  }

  const entry: HeldEntry = {
    id: randomUUID().slice(0, 8),
    receivedAt: Date.now(),
    from: message.from,
    ...(message.fromName !== undefined && { fromName: message.fromName }),
    ...(message.msgId !== undefined && { msgId: message.msgId }),
    knownPeer: message.knownPeer ?? false,
    cause,
    command: message.command,
    hints: message.hints,
    ...(message.attachmentPaths?.length && {
      attachmentPaths: message.attachmentPaths,
    }),
    ...(message.sessionId !== undefined && { sessionId: message.sessionId }),
    controller: new AbortController(),
    outstanding: false,
  };
  heldMessages.push(entry);

  // The receipt goes out before the review surface is offered the message, so a
  // listener that answers synchronously cannot put `delivered` or `denied` on
  // the wire ahead of the `held` that explains them.
  // 受領通知はレビュー画面にメッセージを提示する前に送る。同期的に回答するリスナーがいても、
  // それを説明する `held` より先に `delivered` や `denied` が送信されることがないようにするため。
  void sendReceipt(receiptFor(entry), 'held');

  presentHold(entry);
  return 'held';
}

/**
 * Offers a held message to the registered review surface.
 *
 * Takes the summary rather than building its own, so the dialog and the notice
 * that announces it can never describe the message differently.
 *
 * 日本語
 * 保留メッセージを、登録済みのレビュー画面に提示する。
 *
 * 要約を自分で作らず引数で受け取るので、ダイアログとそれを告知する通知がメッセージを
 * 異なる形で説明することは決してない。
 * 【補足】リスナー未登録（ヘッドレス等）や、理由が問いかけ対象（PROMPTING_CAUSES）でなければ提示しない。
 *
 * @returns whether a human is now being asked.（人間に今尋ねているかどうか）
 */
function offerForApproval(
  entry: HeldEntry,
  summary: HeldMessageSummary,
): boolean {
  if (heldListener === undefined) return false;
  if (!PROMPTING_CAUSES.includes(entry.cause)) return false;

  try {
    const asked = heldListener({
      id: entry.id,
      cause: entry.cause,
      knownPeer: entry.knownPeer,
      heldCount: heldMessages.length,
      summary,
      signal: entry.controller.signal,
    });
    // The mark pins the entry against release, so it is set from the surface's
    // answer rather than in advance: an entry nobody is being asked about stays
    // releasable by the next policy or permission-mode change.
    // この印（outstanding）はエントリを解放から守る固定ピンなので、事前にではなく画面の回答に
    // 基づいて設定する。誰にも尋ねられていないエントリは、次のポリシーや権限モードの変更で
    // 解放できる状態のままにしておく。
    entry.outstanding = asked;
    return asked;
  } catch (error) {
    runLogger.debug(`[inbound-policy] Held-message listener failed: ${error}`);
    entry.outstanding = false;
    return false;
  }
}

/**
 * Applies the resolved policy, enqueuing, holding or dropping the message.
 *
 * Callers must have already dropped `refuse` traffic before materializing any
 * attachment; passing a refused message here is safe but late.
 *
 * 日本語
 * 解決したポリシーを適用し、メッセージをキューに入れる・保留する・破棄するのいずれかを行う。
 *
 * 呼び出し側は、添付ファイルを実体化（コピー）する前に `refuse` の通信を既に捨てていなければならない。
 * 拒否されたメッセージをここに渡しても安全ではあるが、遅すぎる（不要なコピーが発生している）。
 * 【補足】呼び出し元: messaging/uds-server.ts。decision を省略すると、ここで decideInboundPolicy() を呼ぶ
 * （引数のデフォルト値に関数呼び出しを書けるのは Java にない TypeScript/JavaScript の特徴）。
 */
export function applyInboundPolicy(
  message: PendingPeerMessage,
  decision: InboundPolicyDecision = decideInboundPolicy(message.hints),
): 'accept' | 'held' | 'refused' {
  switch (decision.policy) {
    case 'accept':
      deliver(message.command);
      void sendReceipt(receiptFor(message), 'delivered');
      return 'accept';
    case 'refuse':
      void sendReceipt(receiptFor(message), 'denied');
      return 'refused';
    case 'hold':
      return hold(message, holdCauseOf(decision.cause));
    default:
      return 'refused';
  }
}

/**
 * Withdraws a review surface's claim on a held message, leaving it queued.
 *
 * The counterpart to a listener returning true. A surface that took the question
 * and then lost the screen has to give it back: the mark pins the entry against
 * release by {@link reevaluateHeldMessages}, and its expiry would go on running
 * somewhere nobody can see it.
 *
 * Deliberately does not abort the entry's signal — that means "left the queue",
 * and this entry has not.
 *
 * 日本語
 * 保留メッセージに対するレビュー画面の確保（claim）を取り下げ、メッセージはキューに残す。
 *
 * リスナーが true を返したことの対になる処理。問いを引き受けた画面が表示を失った場合は、それを
 * 返さなければならない。印が付いたままだと {@link reevaluateHeldMessages} による解放からエントリが
 * 守られ続け、期限切れのタイマーも誰にも見えない場所で動き続けてしまう。
 *
 * エントリの signal はあえて中断しない。それは「キューから外れた」という意味であり、
 * このエントリはまだ外れていないからだ。
 *
 * @returns whether a claim was actually withdrawn.（実際に確保を取り下げたかどうか）
 */
export function withdrawHeldMessageClaim(id: string): boolean {
  const entry = heldMessages.find((candidate) => candidate.id === id);
  if (!entry?.outstanding) return false;
  entry.outstanding = false;
  // Names no sender on purpose: what matters is that a question went back into
  // the queue, and the user's next step is /peers, which lists them all.
  // あえて送信者名を出さない。重要なのは問いがキューに戻ったことであり、ユーザーの次の一手は
  // すべてを一覧できる /peers だから。
  coreEvents.emitFeedback(
    'info',
    'A held peer message is back in the queue — run /peers to approve or deny it.',
  );
  return true;
}

// 【補足】分割代入で内部管理用の controller と outstanding を取り除き、公開用の形にして返す。
/** Snapshot of the hold queue, oldest first. （保留キューのスナップショット。古い順） */
export function listHeldMessages(): readonly HeldPeerMessage[] {
  return heldMessages.map(
    ({ controller: _c, outstanding: _o, ...rest }) => rest,
  );
}

/**
 * Resolves one held message by user action.
 *
 * Returns `gone` when the id no longer exists, which happens when the entry was
 * evicted or already resolved.
 *
 * 日本語
 * ユーザーの操作により保留メッセージを 1 件解決する。
 *
 * id がもう存在しなければ `gone` を返す。エントリが追い出された場合や、既に解決済みの場合に起こる。
 * 【補足】approve: キューから外して配送し delivered を通知。deny / expire: 添付を削除し、送信者と
 * ユーザーに結果を伝える。呼び出し元は `/peers` コマンドや TUI の承認ダイアログ。
 */
export function resolveHeldMessage(
  id: string,
  action: 'approve' | 'deny' | 'expire',
): 'delivered' | 'dropped' | 'gone' {
  const index = heldMessages.findIndex((entry) => entry.id === id);
  if (index === -1) return 'gone';
  const entry = detach(index);
  if (!entry) return 'gone';

  if (action === 'approve') {
    deliver(releaseCommand(entry.command));
    void sendReceipt(receiptFor(entry), 'delivered');
    return 'delivered';
  }

  const expired = action === 'expire';
  discardAttachments(entry);
  void sendReceipt(receiptFor(entry), expired ? 'expired' : 'denied');
  announceHoldResolved(entry, expired ? 'expired' : 'denied');
  return 'dropped';
}

/**
 * Re-runs the gate over the hold queue after a policy or permission-mode change.
 *
 * Entries that now resolve to `accept` are delivered and entries that now
 * resolve to `refuse` are dropped; anything still holding stays put.
 *
 * An entry a human is currently being asked about is left alone. Once a decision
 * is in front of someone it belongs to them — otherwise switching permission
 * mode for an unrelated reason would deliver the peer's instruction and make the
 * open question disappear unanswered.
 *
 * An entry that stays held takes the cause it holds for *now*. When that cause
 * newly calls for a question it is asked: keeping the arrival-time cause is how
 * a startup `mode-unknown` hold in a bypass session sat silently in `/peers`
 * after the mode it was waiting on turned out to warrant a prompt.
 *
 * 日本語
 * ポリシーや権限モードが変わった後に、保留キュー全体に対してゲートを再実行する。
 *
 * 今の判定で `accept` になるエントリは配送し、`refuse` になるエントリは破棄する。
 * まだ保留のものはそのまま残す。
 *
 * 人間に尋ねている最中のエントリには手を出さない。判断が誰かの目の前に出たら、それはその人の
 * ものである。そうしないと、無関係な理由で権限モードを切り替えただけで、ピアの指示が配送され、
 * 開いていた問いが答えられないまま消えてしまう。
 *
 * 保留のまま残るエントリには、*今* 保留される理由を付け直す。その新しい理由が新たに問いかけを
 * 必要とするなら尋ねる。到着時の理由を保持し続けたせいで、bypass モードのセッションで起動時に
 * `mode-unknown` で保留されたものが、待っていたモードが判明してプロンプトが必要だと分かった後も、
 * `/peers` の中で黙ったまま放置されていた。
 *
 * 【補足】手順: キューを一旦空にして全件を取り出し、1 件ずつ判定してキューに戻す（または配送・破棄）。
 * 新たに問いかけが必要になったものは、キューを元に戻した後でまとめて presentHold() する。
 */
export function reevaluateHeldMessages(): void {
  if (heldMessages.length === 0) return;
  const pending = [...heldMessages];
  heldMessages.length = 0;
  const newlyPrompting: HeldEntry[] = [];

  for (const entry of pending) {
    if (entry.outstanding) {
      heldMessages.push(entry);
      continue;
    }

    const decision = decideInboundPolicy(entry.hints);
    if (decision.policy === 'accept') {
      entry.controller.abort();
      deliver(releaseCommand(entry.command));
      void sendReceipt(receiptFor(entry), 'delivered');
      continue;
    }
    if (decision.policy === 'refuse') {
      entry.controller.abort();
      discardAttachments(entry);
      void sendReceipt(receiptFor(entry), 'denied');
      announceHoldResolved(entry, 'denied');
      continue;
    }
    const cause = holdCauseOf(decision.cause);
    if (cause !== entry.cause) {
      if (
        PROMPTING_CAUSES.includes(cause) &&
        !PROMPTING_CAUSES.includes(entry.cause)
      ) {
        newlyPrompting.push(entry);
      }
      entry.cause = cause;
    }
    heldMessages.push(entry);
  }

  // After the queue is whole again: the surface reads its depth, and one that
  // answers synchronously resolves the entry by looking it up there.
  // キューが元通りになった後で行う。画面はキューの件数を読むし、同期的に回答する画面は
  // キューの中からエントリを探して解決するため。
  for (const entry of newlyPrompting) {
    if (heldMessages.includes(entry)) presentHold(entry);
  }
}

/**
 * Settles everything still held because this session is shutting down.
 *
 * Best-effort and time-boxed: receipts go out concurrently and the batch is
 * raced against `budgetMs`. Settling serially is not an option — the client's
 * default send timeout is five seconds and the queue holds up to
 * {@link MAX_HELD_MESSAGES}, so one unreachable peer would stall exit.
 *
 * Anything not settled inside the budget is abandoned. That leaves its sender
 * exactly where an ungraceful exit would: its next send fails at connect and
 * `SendMessage` reports that the session is gone.
 *
 * 日本語
 * このセッションが終了するので、まだ保留中のものをすべて後始末する。
 *
 * ベストエフォートで時間制限付き。受領通知は並行して送り、まとめて `budgetMs` と競争させる。
 * 1 件ずつ順に処理するという選択肢はない。クライアントの既定の送信タイムアウトは 5 秒で、
 * キューには最大 {@link MAX_HELD_MESSAGES} 件入るので、到達できないピアが 1 つあるだけで終了が止まってしまう。
 *
 * 制限時間内に後始末できなかったものは放棄する。その送信者は異常終了の場合とまったく同じ状態に
 * なる。次の送信は接続時に失敗し、`SendMessage` がセッションは終了したと報告する。
 *
 * @returns how many messages were drained.（処理したメッセージ数）
 */
export async function settleHeldMessagesOnShutdown(
  budgetMs: number = HOLD_SETTLEMENT_BUDGET_MS,
): Promise<number> {
  if (heldMessages.length === 0) return 0;

  // Clear first so a late arrival cannot land in a queue nobody will drain.
  // 先にキューを空にする。遅れて到着したメッセージが、誰も処理しないキューに入らないようにするため。
  const pending = heldMessages.splice(0);
  const sends = pending.map((entry) => {
    entry.outstanding = false;
    entry.controller.abort();
    discardAttachments(entry);
    return Promise.resolve(sendReceipt(receiptFor(entry), 'expired')).catch(
      () => undefined,
    );
  });

  await Promise.race([
    Promise.allSettled(sends),
    new Promise<void>((resolve) => {
      // unref so the deadline timer itself never holds the loop open.
      // unref して、締め切りのタイマー自体がイベントループを生かし続けない（プロセス終了を妨げない）ようにする。
      setTimeout(resolve, budgetMs).unref?.();
    }),
  ]);

  runLogger.debug(
    `[inbound-policy] Settled ${pending.length} held message(s) at shutdown`,
  );
  return pending.length;
}

/** @internal Test helper — clears all module state. （テスト用ヘルパー。モジュールの状態をすべてクリアする） */
export function _resetInboundPolicyForTest(): void {
  inboundResolver = undefined;
  permissionModeGetter = undefined;
  receiptSink = undefined;
  heldListener = undefined;
  reviewSurfaceAvailable = true;
  unregisteredNotice = undefined;
  for (const entry of heldMessages) entry.controller.abort();
  heldMessages.length = 0;
}
