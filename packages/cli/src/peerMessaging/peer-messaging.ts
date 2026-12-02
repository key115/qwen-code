/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session-side owner of cross-session messaging.
 *
 * Binds the local socket, runs each arriving message through the inbound
 * gate, and hands accepted ones to the TUI's message queue. Nothing here
 * decides policy — that is {@link InboundGate}'s job — and nothing here
 * renders; the UI subscribes.
 *
 * The submit function arrives late (AppContainer wires it once the queue
 * exists), so messages accepted before then are buffered rather than
 * dropped: a peer that messaged during startup should not have to guess
 * that it needed to wait.
 *
 * Rate limiting lives in the gate, but its two reports are wired here:
 * the receipts that tell a sender it is being dropped travel over the
 * same socket this owns, and the notices that tell the user go to the
 * same listeners the held-message notices do.
 *
 * 日本語
 * セッション側で、セッション間メッセージング（cross-session messaging）を所有するクラス。
 *
 * ローカルソケットをバインドし、届いたメッセージを 1 件ずつ受信ゲート（inbound gate）に通し、
 * 受理されたものを TUI のメッセージキューへ渡す。ここではポリシーを一切決めない — それは
 * {@link InboundGate} の役目 — し、描画もしない。UI が購読（subscribe）する。
 *
 * 送信関数（submit）は遅れて届く（キューが作られた時点で AppContainer が配線する）ので、
 * それ以前に受理したメッセージは捨てずにバッファしておく: 起動中にメッセージを送ってきた peer に、
 * 「待つ必要があった」と推測させるべきではない。
 *
 * レート制限（rate limiting）はゲートにあるが、その 2 つの報告はここで配線する: 送信者に
 * 「破棄されている」と伝える受領通知（receipt）は、このクラスが所有するのと同じソケットを通って届き、
 * ユーザーに伝える通知は、保留（held）メッセージの通知と同じリスナーへ流れる。
 *
 * 【補足】このファイルの役割と全体像:
 * - 同一マシン上の複数の Qwen Code セッションが、ローカルソケット（Unix ドメインソケット/名前付きパイプ）
 *   経由でメッセージを送り合う機能の「受信側の司令塔」。実際のソケット処理・ゲート判定・レート制限は
 *   packages/core 側（startPeerInbox, InboundGate, DropReceiptCoalescer 等）にある。
 * - 生成: 対話 TUI では packages/cli/src/ui/startInteractiveUI.tsx が PeerMessaging.start() を呼ぶ
 *   （単一セッション: getSessionId を渡す）。ACP では packages/cli/src/acp-integration/acpAgent.ts が
 *   複数セッションをホストする形（ownsSessionId を渡す）で起動する。
 * - 受信の流れ: ソケット → onFrame()（宛先チェック）→ gate.admit()（ポリシー判定。承認待ちなら保留）
 *   → deliver()（submitFn 未設定ならバッファ）→ submit()（モデル向け/表示向けテキストに整形してキューへ）。
 * - 受領通知（receipt）: 自分が送ったメッセージについて相手から届く 'delivered'/'held'/'dropped' 等の状態を
 *   onFrame() の control 分岐で処理し、送信側の台帳（ledger）と送信ペーサー（pacer, 送信レートの鏡像）を更新する。
 * - 終了: close() が未消費メッセージの送信者に 'expired' を通知し、レジストリと環境変数から自分の住所を消す。
 */

import { randomBytes } from 'node:crypto';
import {
  clearInheritedPeerMessagingEnv,
  MESSAGING_SOCKET_ENV,
  MESSAGING_TOKEN_ENV,
} from './env.js';
import {
  type ApprovalMode,
  canonicalizeMsgId,
  createDebugLogger,
  drainSendPacer,
  type DropNotice,
  DropNoticeThrottle,
  DropReceiptCoalescer,
  forgetSendPacerMessages,
  formatPeerDisplay,
  formatPeerEnvelope,
  getPeerControllerRegistryPath,
  InboundGate,
  MAX_CONCURRENT_SENDS,
  MAX_HELD_MESSAGES,
  PEER_ADMISSION_LIMITS,
  type HeldMessage,
  type InboundPolicy,
  type PeerAdmission,
  type PolicyScope,
  type PeerControlFrame,
  type PeerDeliveryStatus,
  type PeerDropReason,
  type PeerFrame,
  type PeerInbox,
  type PeerOrigin,
  peerSenderKey,
  type PeerUserFrame,
  readPeerControllerRegistrySync,
  refundSendPacerMessage,
  refundSendPacerToken,
  resolveControllerToken,
  sendDeliveryStatus,
  type SettledPeerReceipt,
  settleSentPeerMessage,
  startPeerInbox,
} from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('PEER_MESSAGING');

/** Identity needed to re-check a queued frame's recipient at drain time. （キューから取り出す時点で、フレームの宛先を再確認するのに必要な識別情報） */
// 【補足】msgId: メッセージ id、admissionKey: 受付（レート制限）の送信者キー、from/replyToken: 受領通知の返送先と認証、
// toSessionId: 送信者が宛先として固定（pin）したセッション id。
export interface PeerQueuedDelivery {
  msgId: string;
  admissionKey?: string;
  from?: string;
  replyToken?: string;
  toSessionId?: string;
}

export {
  clearInheritedPeerMessagingEnv,
  MESSAGING_SOCKET_ENV,
  MESSAGING_TOKEN_ENV,
} from './env.js';

/**
 * Submit an already-formatted message into the session's input queue.
 * Returns false when the queue is too full to take it — the frame is then
 * refused with an honest receipt instead of accumulating unboundedly.
 *
 * 日本語
 * 整形済みのメッセージをセッションの入力キューへ投入する関数の型。
 * キューが満杯で受け取れないときは false を返す — その場合フレームは無制限に溜め込まれるのではなく、
 * 正直な受領通知とともに拒否される。
 * 【補足】modelText はモデルに渡す封筒（envelope）形式、displayText は画面表示用。
 * 実装は packages/cli/src/ui/AppContainer.tsx で setSubmitFn() により登録される。
 */
export type PeerSubmitFn = (
  modelText: string,
  displayText: string,
  delivery?: PeerQueuedDelivery,
) => boolean;

/**
 * Cap on accepted messages waiting to be consumed.
 *
 * Symmetric with the held cap: accepted frames drain at one per model
 * turn while arriving at socket speed, so without a ceiling a chatty
 * peer grows the input queue without bound during a long busy turn —
 * the same leak the hold buffer's ceiling exists to prevent.
 *
 * 日本語
 * 受理済みで消費待ちのメッセージ数の上限。
 *
 * 保留（held）の上限と対称: 受理されたフレームはモデルの 1 ターンに 1 件ずつしか消化されないのに、
 * 到着はソケットの速度なので、上限が無いとおしゃべりな peer が長い処理ターンの間に入力キューを
 * 無制限に膨らませてしまう — 保留バッファの上限が防いでいるのと同じリーク。
 */
export const MAX_ACCEPTED_BACKLOG = MAX_HELD_MESSAGES;

/**
 * How long `close()` waits for folded drop receipts to reach their
 * senders.
 *
 * Nothing here can make three rounds of best-effort receipts fit the exit
 * path's per-entry budget: each individual send may take up to
 * `SEND_TIMEOUT_MS`, which is already longer than the budget on its own.
 * What is choosable is the order, and these receipts go last — so this
 * bound spends only what the corrective ones left, and a slow but living
 * peer still gets its answer.
 *
 * 日本語
 * `close()` が、まとめた（folded）破棄受領通知が送信者へ届くのを待つ時間。
 *
 * ベストエフォートの受領通知を 3 ラウンド分、終了処理の項目ごとの予算に収める方法はここには無い:
 * 個々の送信が最大 `SEND_TIMEOUT_MS` かかり得て、それだけで予算より長い。選べるのは順序で、
 * これらの受領通知は最後に回す — したがってこの上限は、訂正用の通知が残した分だけを使い、
 * 遅いが生きている peer には引き続き答えが届く。
 */
const CLOSE_DROP_FLUSH_BOUND_MS = 1_000;

/** Drop notices held for a listener that has not subscribed yet. （まだ購読していないリスナーのために取り置く破棄通知の最大数） */
const MAX_UNHEARD_DROP_NOTICES = 20;

/**
 * How long the wall a `rate-limited` receipt describes can still stand.
 *
 * A receiver refuses at an empty bucket and refills it in this long, so
 * a receipt older than one refill says nothing about the level now.
 * Derived from the limits rather than written down, so a retune of
 * either cannot leave this stale.
 *
 * 日本語
 * `rate-limited` 受領通知が示す「壁」が、まだ立っている可能性のある時間。
 *
 * 受信側はバケツ（token bucket）が空のときに拒否し、この時間でバケツを満たし直す。よって
 * 1 回の補充時間より古い受領通知は、現在の水位について何も語らない。数値を直書きせず制限値から
 * 導出しているので、どちらの値を調整してもこれが古くなることはない。
 * 【補足】例: 容量 30・毎秒 0.5 補充なら 30/0.5*1000 = 60000ms（数値は PEER_ADMISSION_LIMITS 次第）。
 */
const RECEIVER_REFILL_MS =
  (PEER_ADMISSION_LIMITS.bucketCapacity /
    PEER_ADMISSION_LIMITS.refillPerSecond) *
  1000;

/**
 * A delivery receipt for a message this session sent, as surfaced to
 * the UI: which address it went to and what became of it there.
 *
 * 日本語
 * このセッションが送ったメッセージの配送受領通知（UI に表示する形）: どのアドレスへ送られ、
 * そこでどうなったか。
 */
export interface PeerReceipt {
  status: PeerDeliveryStatus;
  address: string;
  origMsgId: string;
  /** The state the message was in before this receipt. （この受領通知の前にメッセージがあった状態） */
  previous: PeerDeliveryStatus | 'pending';
  /** Which wall a dropped message met. Only set for `status: 'dropped'`. （破棄されたメッセージがどの壁に当たったか。`status: 'dropped'` のときだけ設定） */
  dropReason?: PeerDropReason;
  /**
   * How many of this session's messages this receipt settled, at least
   * one. A `dropped` receipt stands for a burst, so the transcript says
   * how many rather than repeating the line — only set for that status.
   *
   * 日本語
   * この受領通知で確定（settle）したこのセッションのメッセージ数（1 以上）。`dropped` 受領通知は
   * まとめて送られた一群を表すので、トランスクリプトは同じ行を繰り返す代わりに件数を示す — その状態のときだけ設定。
   */
  dropped?: number;
}

// 【補足】PeerMessaging.start() に渡す設定。多くは「関数」で渡され、呼ばれた時点の最新値を読む（設定変更や
// /clear による id 変更に追従するため）。"Test seam" と書かれたものはテストで差し替えるための口で、本番では省略する。
export interface PeerMessagingOptions {
  /**
   * The four settings readers take the session a message is addressed to
   * (its `toSessionId`). A process holding one session ignores it; one
   * hosting several reads the settings of that session. See the gate.
   *
   * 日本語
   * 4 つの設定読み取り関数は、メッセージの宛先セッション（`toSessionId`）を引数に取る。1 つのセッションしか
   * 持たないプロセスはそれを無視し、複数をホストするプロセスはそのセッションの設定を読む。詳細はゲートを参照。
   * 【補足】4 つ = getApprovalMode / getPolicySetting / getHeldExpiryMs / getPolicyScope。
   */
  getApprovalMode: (sessionId?: string) => ApprovalMode | null;
  getPolicySetting: (sessionId?: string) => InboundPolicy | undefined;
  /**
   * How long a held message waits, in milliseconds, or null for "until
   * the session ends". Omitted in tests, which take the default.
   *
   * 日本語
   * 保留メッセージが待つ時間（ミリ秒）。null なら「セッション終了まで」。テストでは省略して既定値を使う。
   */
  getHeldExpiryMs?: (sessionId?: string) => number | null;
  /** Which scope set the policy, for wording a hold cause. See the gate. （保留理由の文言用に、ポリシーを設定したスコープ。inbound-policy-scope.ts を参照） */
  getPolicyScope?: (sessionId?: string) => PolicyScope | undefined;
  updateSessionRegistryIpcPath: (
    ipcPath: string | undefined,
    ipcToken?: string,
  ) => Promise<void>;
  /**
   * Apply a receipt to the send it answers, returning the send only when
   * the receipt moved it to a new state. Defaults to the send-side
   * ledger; injectable so the wiring can be tested without a real send.
   *
   * 日本語
   * 受領通知を、それが答える送信に適用する。受領通知によって送信が新しい状態に遷移したときだけ、
   * その送信を返す。既定は送信側の台帳（ledger）。実際に送信しなくても配線をテストできるよう差し替え可能。
   */
  settleSentMessage?: (
    msgId: string,
    status: PeerDeliveryStatus,
  ) => SettledPeerReceipt | undefined;
  /**
   * Re-assert this session's registry record. Called when a frame arrives
   * pinned to a session id this process does not hold, because the record
   * — not only the sender's directory — may be the stale side.
   *
   * 日本語
   * このセッションのレジストリ記録を再主張（書き直し）する。このプロセスが保持していないセッション id に
   * 固定されたフレームが届いたときに呼ばれる。古いのは送信者のディレクトリだけでなく、記録のほうかもしれないため。
   */
  reassertSessionRecord?: () => Promise<void>;
  /**
   * This session's current id. A getter, not a value: /clear and /resume
   * swap the id under a running process, and a frame pinned to the id a
   * sender read from the registry must be judged against the id this
   * session holds now. Absent means frames are never checked against it.
   *
   * 日本語
   * このセッションの現在の id。値ではなくゲッター: /clear や /resume は実行中のプロセスのまま id を
   * 差し替えるので、送信者がレジストリから読んだ id に固定されたフレームは、このセッションが「今」持つ id と
   * 照合しなければならない。省略した場合、フレームは id と照合されない。
   */
  getSessionId?: () => string;
  /**
   * For a process hosting several sessions: whether `id` is one of them.
   *
   * Wired instead of `getSessionId` — the two are mutually exclusive,
   * because a process either has one session to name or a set to test
   * against. With this set, a frame naming no session at all is
   * misaddressed: an unpinned frame could have meant the one session a
   * single-session process holds, and here it could mean any of several.
   *
   * 日本語
   * 複数のセッションをホストするプロセス用: `id` がそのうちの 1 つかどうか。
   *
   * `getSessionId` の代わりに配線する — 2 つは排他的。プロセスは「名乗るべき 1 つのセッション」か
   * 「照合すべきセッションの集合」のどちらかを持つため。これを設定した場合、どのセッションも名指ししない
   * フレームは宛先誤り（misaddressed）になる: 単一セッションのプロセスなら固定なしのフレームはその唯一の
   * セッション宛てと解釈できたが、ここでは複数のどれを指すか分からない。
   */
  ownsSessionId?: (id: string) => boolean;
  /** See `InboundGateOptions.presentsHolds`. （`InboundGateOptions.presentsHolds` を参照） */
  presentsHolds?: boolean;
  /**
   * Where accepted messages go, installed before the socket binds. A host
   * that knows this up front never buffers: a buffered message whose
   * session had gone would block every message behind it.
   *
   * 日本語
   * 受理したメッセージの行き先。ソケットのバインド前に設定される。これを最初から知っているホストは
   * バッファリングしない: セッションが既に無くなったメッセージがバッファに残ると、その後ろの全メッセージを塞いでしまう。
   */
  submit?: PeerSubmitFn;
  socketPath?: string;
  /**
   * Overrides the generated inbox token. A test seam like `socketPath`:
   * a frame staged before `start` resolves must already authenticate,
   * and the generated token is not observable until after.
   *
   * 日本語
   * 生成される inbox トークンを上書きする。`socketPath` と同様のテスト用の口: `start` の完了前に用意した
   * フレームが既に認証を通る必要があるが、生成トークンは完了後まで観測できないため。
   */
  ipcToken?: string;
  /** Overrides the generated child token. Same seam, same reason. （生成される子プロセス用トークンを上書きする。理由は上と同じ） */
  childToken?: string;
  /**
   * Read controller grants from here instead of the Qwen home. A test
   * seam only: production reads the one file per home, which is what
   * makes a grant apply to whichever sessions the user is running.
   *
   * 日本語
   * コントローラー権限（grant）を Qwen ホームではなくここから読む。テスト用の口のみ: 本番ではホームごとに
   * 1 つのファイルを読み、それによって権限がユーザーが実行中のどのセッションにも適用される。
   */
  controllerRegistryPath?: string;
  /**
   * Meter arrivals with this instead of a fresh one. A test seam: the
   * limits are minutes wide, so a suite that wants to see a drop injects
   * a clock rather than sending thirty real messages.
   *
   * 日本語
   * 到着の計量（レート制限）に新規インスタンスではなくこれを使う。テスト用の口: 制限の時間幅は分単位なので、
   * 破棄を確認したいテストは実際に 30 通送る代わりに時計を注入する。
   */
  admission?: PeerAdmission;
  /** How long a dropped-receipt batch waits. A test seam; see the gate. （破棄受領通知のまとめ送信を待つ時間。テスト用の口） */
  dropReceiptTrailMs?: number;
  /**
   * Empty this session's send-side mirror for an address. Defaults to the
   * real pacer; injectable for the same reason `settleSentMessage` is —
   * the wiring from a receipt to the drain is a decision this class
   * makes, and it should be observable without staging a real send.
   *
   * 日本語
   * あるアドレスについて、このセッションの送信側ミラー（送信ペーサーのバケツ）を空にする。既定は本物のペーサー。
   * `settleSentMessage` と同じ理由で差し替え可能 — 受領通知からドレインへの配線はこのクラスが下す判断であり、
   * 実際の送信を用意せずに観測できるべきだから。
   */
  drainMirror?: (ipcPath: string) => void;
  /** Remove messages the receiver confirmed never reached its model. （受信側がモデルに届かなかったと確認したメッセージをミラーから取り除く） */
  forgetMirror?: (ipcPath: string, messageIds: readonly string[]) => void;
  /** Refund a message rejected before the receiver's admission meter. （受信側の受付計量より前に拒否されたメッセージ分を払い戻す） */
  refundMirror?: (ipcPath: string, messageId: string) => void;
  /** Refund a duplicate's token while retaining its body baseline. （重複メッセージのトークンを払い戻しつつ、本文の基準値は保持する） */
  refundMirrorToken?: (ipcPath: string, messageId: string) => void;
}

/** An accepted message waiting for the TUI's submit function. （TUI の送信関数を待っている受理済みメッセージ） */
interface BufferedDelivery {
  frame: PeerUserFrame;
  origin: PeerOrigin;
}

// 【補足】フィールドの多くは start() の中で options から設定される。既定値として core の実装
// （settleSentPeerMessage, drainSendPacer など）を入れておき、テストでは options で差し替える。
export class PeerMessaging {
  private inbox: PeerInbox | null = null;
  private gate: InboundGate | null = null;
  private updateSessionRegistryIpcPath: (
    ipcPath: string | undefined,
    ipcToken?: string,
  ) => Promise<void> = async () => {};
  private getSessionId: (() => string) | null = null;
  private ownsSessionId: ((id: string) => boolean) | null = null;
  private settleSentMessage: (
    msgId: string,
    status: PeerDeliveryStatus,
  ) => SettledPeerReceipt | undefined = settleSentPeerMessage;
  private reassertSessionRecord: (() => Promise<void>) | null = null;
  private drainMirror: (ipcPath: string) => void = drainSendPacer;
  private forgetMirror: (
    ipcPath: string,
    messageIds: readonly string[],
  ) => void = forgetSendPacerMessages;
  private refundMirror: (ipcPath: string, messageId: string) => void =
    refundSendPacerMessage;
  private refundMirrorToken: (ipcPath: string, messageId: string) => void =
    refundSendPacerToken;
  private readonly receiptListeners = new Set<(receipt: PeerReceipt) => void>();
  private readonly dropListeners = new Set<(notice: DropNotice) => void>();
  /** Notices raised before anything subscribed; see `onDropped`. （購読者がいない間に発生した通知。`onDropped` を参照） */
  private readonly unheardDrops: DropNotice[] = [];
  /** Folds dropped receipts so a flood draws few connections, not many. （破棄受領通知をまとめ、大量到着でも接続数を少なく抑える） */
  private dropReceipts: DropReceiptCoalescer | null = null;
  private submitFn: PeerSubmitFn | null = null;
  private readonly buffered: BufferedDelivery[] = [];
  private controllerRegistryPath: string | null = null;
  private validControllerIds: ReadonlySet<string> | null = null;
  /**
   * Accepted frames whose 'delivered' receipt has not been earned yet:
   * still buffered here or still queued in the session's input queue.
   * Settled with a corrective receipt at close.
   *
   * 日本語
   * まだ 'delivered'（配達済み）受領通知に値しない受理済みフレーム: ここにバッファされているか、
   * セッションの入力キューに並んでいるもの。close 時に訂正の受領通知で確定させる。
   */
  private readonly outstanding: PeerUserFrame[] = [];
  private queuedPeerCount: (() => number) | null = null;
  private readonly heldListeners = new Set<
    (held: readonly HeldMessage[]) => void
  >();
  private listedHeld: ReadonlyArray<{ id: string; heldAt: number }> | null =
    null;
  private closed = false;

  // Options are consumed by `start`, which wires them into the gate and the
  // inbox; the instance itself holds none of them.
  // options は `start` が消費し、ゲートと inbox に配線する。インスタンス自身はそれらを保持しない。
  // 【補足】コンストラクタを private にし、生成は非同期のファクトリーメソッド start() に限定している
  // （ソケットのバインドが非同期のため。Java の static factory パターンと同様）。
  private constructor() {}

  /**
   * Bind the socket and start accepting messages.
   *
   * Returns null when the inbox could not be bound. Callers treat that as
   * "this session is not reachable" and carry on — it is never fatal.
   *
   * 日本語
   * ソケットをバインドし、メッセージの受け付けを開始する。
   *
   * inbox をバインドできなかった場合は null を返す。呼び出し側はそれを「このセッションには到達できない」
   * として扱い処理を続ける — 致命的なエラーにはならない。
   *
   * 【補足】処理手順:
   * 1. getSessionId と ownsSessionId の同時指定を拒否（設定ミス）
   * 2. 破棄受領通知のまとめ役（DropReceiptCoalescer）と通知の間引き役（DropNoticeThrottle）を作る
   * 3. InboundGate を作り、受理・破棄・状態通知・保留変更のコールバックをこのインスタンスへ配線
   * 4. ソケットのバインド前にゲート等をフィールドへ設定（バインド完了前に届くフレームに備える）
   * 5. 継承した環境変数ペアを消去し、peer 用トークンと子プロセス用トークンを生成
   * 6. startPeerInbox() でソケットをバインド。失敗なら null
   * 7. レジストリにアドレスとトークンを公開し、子プロセス用に環境変数を設定
   */
  static async start(
    options: PeerMessagingOptions,
  ): Promise<PeerMessaging | null> {
    if (options.getSessionId && options.ownsSessionId) {
      // A configuration mistake rather than a runtime condition: one asks
      // which session this process is, the other which sessions it hosts,
      // and a process that answered both would judge pins against
      // whichever happened to be checked first.
      // 実行時の状況ではなく設定ミス: 一方は「このプロセスはどのセッションか」、もう一方は「どのセッションを
      // ホストしているか」を問う。両方に答えるプロセスは、たまたま先に確認された方で固定を判定してしまう。
      throw new Error(
        'PeerMessaging: pass getSessionId or ownsSessionId, not both',
      );
    }
    const messaging = new PeerMessaging();
    const controllerRegistryPath =
      options.controllerRegistryPath ?? getPeerControllerRegistryPath();
    messaging.controllerRegistryPath = controllerRegistryPath;

    // Reads `messaging.inbox` at send time rather than capturing it: the
    // socket is bound below, and a drop can happen before it resolves.
    // `messaging.inbox` はキャプチャせず送信時に読む: ソケットのバインドは下で行われ、
    // その完了前に破棄が起こり得るため。
    const dropReceipts = new DropReceiptCoalescer(
      ({ frame, reason, droppedMsgIds }) => {
        if (!frame.from) return;
        return sendDeliveryStatus(
          frame.from,
          {
            status: 'dropped',
            origMsgId: frame.msgId,
            from: messaging.inbox?.socketPath,
            dropReason: reason,
            droppedMsgIds,
          },
          frame.replyToken,
        );
      },
      options.dropReceiptTrailMs !== undefined
        ? { trailMs: options.dropReceiptTrailMs }
        : {},
    );
    messaging.dropReceipts = dropReceipts;
    const dropNotices = new DropNoticeThrottle((notice) =>
      messaging.emitDropped(notice),
    );

    const gate = new InboundGate({
      getApprovalMode: options.getApprovalMode,
      getPolicySetting: options.getPolicySetting,
      ...(options.getHeldExpiryMs !== undefined
        ? { getHeldExpiryMs: options.getHeldExpiryMs }
        : {}),
      ...(options.getPolicyScope
        ? { getPolicyScope: options.getPolicyScope }
        : {}),
      isControllerValid: (id) => messaging.validControllerIds?.has(id) ?? true,
      ...(options.admission ? { admission: options.admission } : {}),
      getSessionId: options.getSessionId,
      ...(options.ownsSessionId
        ? { ownsSessionId: options.ownsSessionId }
        : {}),
      ...(options.presentsHolds !== undefined
        ? { presentsHolds: options.presentsHolds }
        : {}),
      deliver: (frame, origin) => messaging.deliver(frame, origin),
      reportDropped: (frame, reason, origin) =>
        dropReceipts.note(frame, origin ?? { selfSent: false }, reason),
      onDropped: (frame, origin, reason) =>
        dropNotices.note(frame, origin, reason),
      reportStatus: (frame, status) => {
        if (!frame.from) return;
        return sendDeliveryStatus(
          frame.from,
          {
            status,
            origMsgId: frame.msgId,
            from: messaging.inbox?.socketPath,
          },
          frame.replyToken,
        );
      },
      onHeldChange: (held) => messaging.emitHeldChange(held),
    });

    // Wire the gate before the socket binds: startPeerInbox resolves only
    // after its post-listen chmod, and frames arriving in that window are
    // already dispatched. A frame that reaches a null gate is dropped
    // without a receipt, and the sender has no way to tell.
    // ソケットのバインド前にゲートを配線する: startPeerInbox は listen 後の chmod が終わってから解決するが、
    // その間に届いたフレームは既に振り分けられている。null のゲートに届いたフレームは受領通知なしで捨てられ、
    // 送信者はそれを知る手段が無い。
    messaging.gate = gate;
    // Same reason for these: a frame in that window is judged against the
    // session id and the send ledger this process holds, not against the
    // nulls a later assignment would leave in place.
    // 以下も同じ理由: その間に届いたフレームは、後から代入するまで残る null ではなく、このプロセスが持つ
    // セッション id と送信台帳に照らして判定されるべきだから。
    messaging.getSessionId = options.getSessionId ?? null;
    messaging.ownsSessionId = options.ownsSessionId ?? null;
    messaging.submitFn = options.submit ?? null;
    messaging.settleSentMessage =
      options.settleSentMessage ?? settleSentPeerMessage;
    messaging.reassertSessionRecord = options.reassertSessionRecord ?? null;
    messaging.drainMirror = options.drainMirror ?? drainSendPacer;
    messaging.forgetMirror = options.forgetMirror ?? forgetSendPacerMessages;
    messaging.refundMirror = options.refundMirror ?? refundSendPacerMessage;
    messaging.refundMirrorToken =
      options.refundMirrorToken ?? refundSendPacerToken;

    // Any pair still in the environment at this point was inherited from an
    // ancestor session, and every exit below this line other than a bound
    // inbox must leave nothing for children to pick up. Dropped before the
    // bind rather than on each failure branch so a future early return
    // cannot reintroduce the leak; the success path re-exports this
    // session's own pair once the socket is accepting.
    // この時点で環境に残っているペアは祖先セッションから継承したもので、これより下の終了経路のうち
    // inbox のバインド成功以外はすべて、子に拾わせるものを何も残してはならない。失敗分岐ごとではなく
    // バインド前に消しておくので、将来早期 return を足してもリークは再発しない。成功経路では、
    // ソケットが受け付けを始めた時点でこのセッション自身のペアを再 export する。
    clearInheritedPeerMessagingEnv();

    // Two tokens for two audiences. The first is published in the registry
    // record for peers; the second proves descent from a single session.
    // A shared host cannot prove which session started a child.
    // 2 つの聴衆に 2 つのトークン。1 つ目は peer 向けにレジストリ記録で公開する。2 つ目は単一セッションの
    // 子孫であることを証明する。共有ホスト（複数セッションをホストするプロセス）は、どのセッションが子を
    // 起動したかを証明できない。
    // 【補足】randomBytes(32) で 256 ビットの乱数トークンを作る。ownsSessionId（複数ホスト）の場合は
    // 子用トークンを作らない＝子プロセスからの「自分自身のメッセージ」注入を受け付けない。
    const ipcToken = options.ipcToken ?? randomBytes(32).toString('hex');
    const childToken = options.ownsSessionId
      ? undefined
      : (options.childToken ?? randomBytes(32).toString('hex'));
    const inbox = await startPeerInbox({
      ...(options.socketPath !== undefined
        ? { socketPath: options.socketPath }
        : {}),
      requiredToken: ipcToken,
      ...(childToken !== undefined ? { childToken } : {}),
      // Read from disk per auth line rather than captured here: a grant
      // the user mints or revokes mid-session must take effect on the
      // next connection, with nothing to restart.
      // ここでキャプチャせず、認証行ごとにディスクから読む: ユーザーがセッション途中で発行・失効させた権限は、
      // 何も再起動せずに次の接続から有効にならなければならない。
      resolveController: (presented) =>
        resolveControllerToken(presented, controllerRegistryPath),
      // 【補足】auth === 'child' は子プロセス用トークンで認証された接続 = セッション自身が起動したプロセスから。
      onFrame: (frame, auth, controller) =>
        messaging.onFrame(frame, {
          selfSent: auth === 'child',
          ...(controller ? { controller } : {}),
        }),
    });
    if (!inbox) return null;

    messaging.inbox = inbox;
    messaging.updateSessionRegistryIpcPath =
      options.updateSessionRegistryIpcPath;

    // Advertise the address only once the socket is actually accepting.
    // Publishing it earlier would hand peers an address that refuses
    // connections, which reads to them as "the session just exited".
    // The token travels in the same record: discovering the address and
    // being able to authenticate to it are one capability.
    // ソケットが実際に受け付けを始めてからアドレスを公開する。早く公開すると、接続を拒否するアドレスを
    // peer に渡すことになり、相手には「そのセッションは終了した」と読めてしまう。
    // トークンは同じ記録に載せる: アドレスを知ることと、そこに認証できることは 1 つの権限だから。
    await messaging.updateSessionRegistryIpcPath(inbox.socketPath, ipcToken);

    // Exported even if the registry publish above failed: children inherit
    // the environment, not the record, and the inbox is accepting either
    // way. Children get the child token, never the published one: what
    // makes a child's message recognizable as the session's own is that
    // nothing else ever holds this value.
    // 上のレジストリ公開が失敗しても export する: 子が継承するのは記録ではなく環境であり、inbox はどちらにせよ
    // 受け付けている。子に渡すのは子用トークンで、公開用トークンは決して渡さない: 子のメッセージをセッション自身の
    // ものと識別できるのは、この値を他の誰も持たないからである。
    if (childToken !== undefined) {
      process.env[MESSAGING_SOCKET_ENV] = inbox.socketPath;
      process.env[MESSAGING_TOKEN_ENV] = childToken;
    }

    return messaging;
  }

  get socketPath(): string | undefined {
    return this.inbox?.socketPath;
  }

  /**
   * Register the TUI's submit function and flush anything accepted before
   * the queue existed.
   *
   * 日本語
   * TUI の送信関数を登録し、キューが存在する前に受理したものを流し込む。
   * 【補足】呼び出し元: packages/cli/src/ui/AppContainer.tsx。
   */
  setSubmitFn(fn: PeerSubmitFn): void {
    if (this.closed) return;
    this.withControllerValidity(() => {
      this.submitFn = fn;
      // A refused frame means the queue is full; leave it and the rest
      // buffered — `deliver` retries them, in order, on the next arrival.
      // フレームが拒否されたらキューが満杯ということ。それと残りはバッファに残す — `deliver` が次の到着時に
      // 順番どおり再試行する。
      while (this.buffered.length > 0) {
        const head = this.buffered[0];
        if (!head || !this.submit(head.frame, head.origin)) break;
        this.buffered.shift();
      }
    });
  }

  /**
   * Register a counter for the peer entries still waiting in the
   * session's input queue. At close, that many of the most recently
   * submitted frames are settled alongside the buffered ones: the queue
   * drains in order, so the unconsumed tail is exactly the queue's
   * current depth.
   *
   * 日本語
   * セッションの入力キューでまだ待っている peer エントリの数を返す関数を登録する。close 時には、
   * 最も新しく投入したフレームのうちその数だけを、バッファ中のものと一緒に確定させる: キューは順番どおりに
   * 消化されるので、未消費の末尾はちょうどキューの現在の深さに等しい。
   */
  setQueuedPeerCount(fn: () => number): void {
    this.queuedPeerCount = fn;
  }

  // 【補足】現在ゲートに保留されている（ユーザーの承認待ちの）メッセージ一覧。`/peers` コマンドの表示に使う。
  getHeld(): readonly HeldMessage[] {
    return this.withControllerValidity(() => this.gate?.getHeld() ?? []);
  }

  /**
   * How long a held message addressed to `sessionId` has to live, in
   * milliseconds, or null when holds do not expire for it. Used by
   * `/peers` to show what is left, and asked per message: a process
   * holding several sessions gives each its own lifetime.
   *
   * 日本語
   * `sessionId` 宛ての保留メッセージが生きられる時間（ミリ秒）。そのセッションで保留が期限切れしないなら null。
   * `/peers` が残り時間を表示するのに使い、メッセージごとに問い合わせる: 複数セッションを持つプロセスは
   * セッションごとに独自の寿命を与えるため。
   */
  getHeldExpiryMs(sessionId?: string): number | null {
    return this.gate?.getHeldExpiryMs(sessionId) ?? null;
  }

  /**
   * Remember the held entries the `/peers` listing just showed the user.
   *
   * Accept/deny decisions are bound to this snapshot: the held set moves
   * between listing and decision (arrivals, evictions, releases), and a
   * handle that uniquely named the message the user reviewed must not
   * resolve to a different one by decide time. The snapshot pins each
   * entry's `heldAt` as well as its id: once an id's eviction tombstone
   * is pruned from the gate's bounded settled-memory, a peer can re-send
   * it with a swapped body, and only the fresh hold timestamp tells the
   * re-admitted entry apart from the one the user reviewed.
   *
   * 日本語
   * `/peers` の一覧がさっきユーザーに見せた保留エントリを記憶する。
   *
   * 承認/拒否の判断はこのスナップショットに紐付く: 保留の集合は一覧表示と判断の間に動く（到着、追い出し、解放）ので、
   * ユーザーが確認したメッセージを一意に指していたハンドルが、判断時に別のメッセージに解決されてはならない。
   * スナップショットは各エントリの id だけでなく `heldAt`（保留時刻）も固定する: ある id の追い出し記録
   * （tombstone）がゲートの有限な確定済みメモリから消されると、peer は本文を差し替えて同じ id を再送できるため、
   * 再受付されたエントリとユーザーが確認したエントリを区別できるのは新しい保留時刻だけである。
   */
  recordHeldListing(heldEntries: readonly HeldMessage[]): void {
    this.listedHeld = heldEntries.map((entry) => ({
      id: entry.frame.msgId,
      heldAt: entry.heldAt,
    }));
  }

  /**
   * True when the held set no longer matches the last recorded listing.
   *
   * Entries *leaving* the set are not a change. The expiry timer removes
   * them with no peer or user activity -- a fourth mover the rationale
   * above does not name -- and a shrinking set can never make a printed
   * handle resolve to a different message: `resolveHeld` prefix-matches
   * over the current set, so removing entries only narrows it. Bouncing
   * those refuses a decision that would have been correct, and tells the
   * user the list changed when what they can still uniquely name is
   * exactly what they reviewed.
   *
   * Dropping an expired entry is safe because the gate tombstones it
   * before it leaves the set, so a re-admitted id arrives with a fresh
   * `heldAt` and still mismatches the pin below.
   *
   * What must still bounce: an arrival, and a re-sent id whose body may
   * have been swapped, which the `heldAt` pin is what catches.
   *
   * 日本語
   * 保留集合が最後に記録した一覧と一致しなくなっていれば true。
   *
   * 集合からエントリが *出ていく* のは変化とみなさない。期限切れタイマーは peer やユーザーの操作なしに
   * エントリを取り除く — 上の理由付けが挙げていない 4 番目の動因 — が、集合が縮んでも、表示済みのハンドルが
   * 別のメッセージに解決されることはない: `resolveHeld` は現在の集合に対して接頭辞一致を行うので、
   * エントリを取り除いても候補が狭まるだけ。それを弾くと、正しかったはずの判断を拒否し、ユーザーがまだ
   * 一意に指せるものがまさに確認したものなのに「一覧が変わった」と伝えることになる。
   *
   * 期限切れエントリを落とすのは安全: ゲートは集合から出す前に tombstone を記録するので、再受付された id は
   * 新しい `heldAt` で届き、下の固定値と一致しない。
   *
   * それでも弾かなければならないもの: 新しい到着と、本文が差し替えられたかもしれない再送 id
   * （これを捕まえるのが `heldAt` の固定）。
   *
   * 【補足】呼び出し元: packages/cli/src/ui/commands/peers-command.ts（承認/拒否の前に一覧の鮮度を確認）。
   */
  heldSetChangedSinceListing(): boolean {
    const listed = this.listedHeld;
    if (listed === null) return true;
    const pinned = new Map(listed.map((entry) => [entry.id, entry.heldAt]));
    const current = this.getHeld();
    if (current.some((entry) => pinned.get(entry.frame.msgId) !== entry.heldAt))
      return true;

    // A departure is normally harmless -- `resolveHeld` prefix-matches
    // over the current set, so a smaller set only narrows what a printed
    // handle can mean. The exception is an id that *extends* the departed
    // one: `msgId` is peer-chosen and only shape-checked, so a peer can
    // park `abc` beside `abc12345`. While both are held the handles are
    // distinct, and `resolveHeld`'s exact-match tier gives `abc` to the
    // shorter. Once `abc` expires, that same handle falls through to
    // prefix-matching and silently decides `abc12345` -- a different
    // message than the one the user reviewed, released under the reviewed
    // one's handle.
    //
    // Canonicalized the way `resolveHeld` canonicalizes, or the check
    // would miss the dashed forms it matches on.
    // 出ていくこと自体は通常無害 — `resolveHeld` は現在の集合に対して接頭辞一致を行うので、集合が小さくなっても
    // 表示済みハンドルの意味が狭まるだけ。例外は、出ていった id を *延長した* id がある場合: `msgId` は peer が
    // 選び形しか検査されないので、peer は `abc` と `abc12345` を並べて置ける。両方が保留中ならハンドルは区別され、
    // `resolveHeld` の完全一致の段で `abc` は短い方に割り当てられる。`abc` が期限切れになると、同じハンドルが
    // 接頭辞一致に落ちて黙って `abc12345` を判断してしまう — ユーザーが確認したのとは別のメッセージが、
    // 確認したものの ハンドルで解放される。
    //
    // `resolveHeld` と同じ方法で正規化（canonicalize）する。そうしないと、それが照合するハイフン付きの形を見逃す。
    const liveIds = current.map((entry) =>
      canonicalizeMsgId(entry.frame.msgId),
    );
    const liveSet = new Set(liveIds);
    for (const id of pinned.keys()) {
      const departed = canonicalizeMsgId(id);
      if (liveSet.has(departed)) continue;
      if (liveIds.some((live) => live.startsWith(departed))) return true;
    }
    return false;
  }

  // 【補足】保留メッセージを承認（approve）または拒否（deny）する。戻り値: 'done' 成功 / 'failed' 失敗 /
  // 'gone' 既に存在しない。呼び出し元は `/peers` コマンド。
  decide(
    msgId: string,
    decision: 'approve' | 'deny',
  ): 'done' | 'failed' | 'gone' {
    return this.withControllerValidity(
      () => this.gate?.decide(msgId, decision) ?? 'gone',
    );
  }

  /** Remove a revoked grant's authority from messages already waiting. （失効したコントローラー権限を、既に待機中のメッセージから取り除く） */
  forgetController(id: string): number {
    return this.withControllerValidity(
      () => this.gate?.forgetController(id) ?? 0,
    );
  }

  /** Release everything the gate now considers acceptable. （ゲートが今は受理可能と判断するものをすべて解放する。設定変更後などに呼ばれる【推測】） */
  reevaluate(reason: string): number {
    return this.withControllerValidity(
      () => this.gate?.reevaluate(reason) ?? 0,
    );
  }

  onHeldChange(listener: (held: readonly HeldMessage[]) => void): () => void {
    this.heldListeners.add(listener);
    // Replay the current state: start() binds the socket before it
    // returns, so messages can be held before the first listener
    // subscribes, and the gate only emits on change — without a replay
    // those holds would never be announced.
    // 現在の状態を再送（replay）する: start() は戻る前にソケットをバインドするので、最初のリスナーが
    // 購読する前にメッセージが保留され得る。ゲートは変化時にしか通知しないので、再送しないと
    // それらの保留は永遠に知らされない。
    // 【補足】戻り値は購読解除用の関数（React の useEffect のクリーンアップでそのまま返せる形）。
    try {
      listener(this.getHeld());
    } catch (error) {
      debugLogger.debug(
        `held-change listener threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return () => this.heldListeners.delete(listener);
  }

  /** Subscribe to receipts for messages this session sent. （このセッションが送ったメッセージの受領通知を購読する） */
  onReceipt(listener: (receipt: PeerReceipt) => void): () => void {
    this.receiptListeners.add(listener);
    return () => this.receiptListeners.delete(listener);
  }

  /**
   * Subscribe to notices about messages this session turned away.
   *
   * Already throttled when they get here: one per sender per minute,
   * carrying the count of what it stands for.
   *
   * 日本語
   * このセッションが追い返したメッセージに関する通知を購読する。
   *
   * ここに届く時点で既に間引き済み: 送信者ごとに 1 分に 1 件で、それが代表する件数を持つ。
   */
  onDropped(listener: (notice: DropNotice) => void): () => void {
    const first = this.dropListeners.size === 0;
    this.dropListeners.add(listener);
    // The socket is accepting before the UI subscribes, and a notice
    // raised in that window has already spent its sender's once-a-minute
    // budget — so dropping it would cost the user the line *and* delay
    // the next one by a full window. Replayed as it was, never re-noted,
    // so the throttle that produced it stays the only thing rationing
    // these. The same replay `onHeldChange` does, for the same reason.
    // UI が購読する前からソケットは受け付けており、その間に発生した通知は既にその送信者の「1 分に 1 回」の
    // 枠を使っている — よってそれを捨てると、ユーザーはその行を失う *うえに* 次の通知が丸 1 窓分遅れる。
    // 発生時のまま再送し、再計上はしないので、これらを配給するのはそれを生んだ間引き役だけのまま。
    // `onHeldChange` と同じ理由での同じ再送。
    if (first && this.unheardDrops.length > 0) {
      const unheard = this.unheardDrops.splice(0, this.unheardDrops.length);
      for (const notice of unheard) {
        try {
          listener(notice);
        } catch (error) {
          debugLogger.debug(
            `drop listener threw on replay: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    return () => this.dropListeners.delete(listener);
  }

  private emitDropped(notice: DropNotice): void {
    if (this.dropListeners.size === 0) {
      // Bounded: one per sender and reason is all the throttle can raise
      // in a window anyway, and the startup gap is far shorter than that.
      // 上限あり: 間引き役が 1 窓の間に出せるのは送信者×理由ごとに 1 件だけで、起動時の空白期間はそれよりずっと短い。
      if (this.unheardDrops.length < MAX_UNHEARD_DROP_NOTICES) {
        this.unheardDrops.push(notice);
      }
      return;
    }
    for (const listener of this.dropListeners) {
      try {
        listener(notice);
      } catch (error) {
        debugLogger.debug(
          `drop listener threw: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  // 【補足】リスナーへの通知はそれぞれ try/catch で囲み、1 つのリスナーの例外が他のリスナーや受信処理を止めないようにする。
  private emitReceipt(receipt: PeerReceipt): void {
    for (const listener of this.receiptListeners) {
      try {
        listener(receipt);
      } catch (error) {
        debugLogger.debug(
          `receipt listener threw: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  async close(deliveries: readonly PeerQueuedDelivery[] = []): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // The exit path gives this whole method one bounded slot, and three
    // separate rounds of best-effort receipts want to travel in it, each
    // send of which may take longer than the slot on its own. So the
    // order is the decision, and it is made by what a lost receipt costs:
    //
    //  - `gate.shutdown()` tells senders their parked messages expired.
    //    Its bounded burst is awaited before the corrective burst below,
    //    so both get the whole outbound-send ceiling instead of racing for
    //    the same slots.
    //  - the inbox closes next, so no new drop can be noted into a
    //    coalescer that is about to be flushed.
    //  - The input queue corrections update receipts this host already sent
    //    as `delivered` for messages it never read. Those are the only
    //    ones that are actively *wrong* rather than merely missing, so
    //    they go before the drop receipts.
    //  - the registry and environment clears come next; leaving a socket
    //    path advertised after the socket is gone makes this session look
    //    reachable to every peer that lists.
    //  - the folded drop receipts last, under their own bound.
    //
    // Outbound receipts do not need the listening socket: each opens its
    // own connection, and `socketPath` survives `close()`.
    //
    // 日本語
    // 終了処理はこのメソッド全体に 1 つの有限な枠しか与えず、そこにベストエフォートの受領通知が 3 ラウンド
    // 別々に流れようとし、その個々の送信がそれだけで枠より長くかかり得る。よって順序こそが判断であり、
    // それは受領通知を失ったときのコストで決める:
    //
    //  - `gate.shutdown()` は送信者に「保留中のメッセージが期限切れになった」と伝える。その有限な一斉送信を
    //    下の訂正の一斉送信より前に await するので、両方が送信上限をまるごと使え、同じ枠を奪い合わない。
    //  - 次に inbox を閉じる。これにより、これから flush するまとめ役に新しい破棄が記録されることがない。
    //  - 入力キューの訂正は、このホストが読んでもいないのに `delivered` として既に送った受領通知を更新する。
    //    これらは単に欠けているのではなく積極的に *誤っている* 唯一のものなので、破棄受領通知より先に送る。
    //  - 次にレジストリと環境の消去。ソケットが無くなった後もソケットパスを公開し続けると、一覧を見る
    //    すべての peer にこのセッションが到達可能に見えてしまう。
    //  - まとめた破棄受領通知は最後に、独自の上限のもとで送る。
    //
    // 外向きの受領通知に listen 中のソケットは不要: それぞれが自分の接続を開き、`socketPath` は `close()` 後も残る。
    //
    // 【補足】呼び出し元: startInteractiveUI.tsx の終了処理、acpAgent.ts の closePeerMessaging()。
    // deliveries は複数セッションホストの場合に、キューに残っていたメッセージを名指しで渡すためのもの。
    const shuttingDown = this.gate?.shutdown();
    await this.inbox?.close();
    await shuttingDown;
    await this.settleUnconsumed();
    await this.expireQueued(deliveries);
    // Same pair, same removal as the startup scrub — one writer for it.
    // 起動時の消去と同じペア・同じ削除処理 — 書き手を 1 つにまとめる。
    clearInheritedPeerMessagingEnv();
    await this.updateSessionRegistryIpcPath(undefined);
    await this.dropReceipts?.flush(CLOSE_DROP_FLUSH_BOUND_MS);
    this.dropReceipts?.dispose();
  }

  /**
   * Correct the 'delivered' receipts of accepted messages the session
   * never consumed. Without this, a sender told "delivered" about a
   * message that dies in the buffer or the input queue at exit cannot
   * tell that from "delivered and read" — the distinction the receipts
   * exist to carry.
   *
   * 日本語
   * セッションが消費しなかった受理済みメッセージの 'delivered' 受領通知を訂正する。これが無いと、
   * 終了時にバッファや入力キューの中で消えたメッセージについて「配達済み」と伝えられた送信者は、
   * それを「配達され、読まれた」と区別できない — 受領通知が伝えるべき区別そのものなのに。
   *
   * 【補足】outstanding の末尾から「バッファ数 + キュー内の数」件が未消費とみなされ、'expired' を送る。
   * Promise.allSettled は一部が失敗しても全部の完了を待つ（Promise.all と違い reject で打ち切らない）。
   */
  private async settleUnconsumed(): Promise<void> {
    const queued = this.queuedPeerCount?.() ?? 0;
    const dropped = this.outstanding.slice(
      Math.max(0, this.outstanding.length - this.buffered.length - queued),
    );
    const receipts = dropped
      .filter((frame) => frame.from !== undefined)
      .map((frame) =>
        sendDeliveryStatus(
          frame.from!,
          {
            status: 'expired',
            origMsgId: frame.msgId,
            from: this.inbox?.socketPath,
          },
          frame.replyToken,
        ),
      );
    await Promise.allSettled(receipts);
  }

  /**
   * Apply a receipt that says a burst of this session's messages was
   * turned away at the far inbox.
   *
   * Every id it names is settled, but only ids this session actually sent
   * and has not settled already — the same rule every other receipt
   * follows, applied to a list. A receipt that moves nothing is noise
   * from a stranger, or a repeat, and says nothing to the user.
   *
   * One notice for the whole batch: the point of folding the receipt was
   * that a flood must not become a flood of lines, and unfolding it here
   * would undo that.
   *
   * 日本語
   * このセッションのメッセージの一群が相手の inbox で追い返された、という受領通知を適用する。
   *
   * 通知が挙げる各 id を確定させるが、このセッションが実際に送り、まだ確定していない id だけ — 他のすべての
   * 受領通知が従うのと同じ規則をリストに適用したもの。何も動かさない受領通知は、見知らぬ者からのノイズか
   * 繰り返しであり、ユーザーには何も伝えない。
   *
   * 一群全体に通知は 1 つ: 受領通知をまとめた目的は「洪水を行の洪水にしない」ことであり、ここで展開しては台無しになる。
   *
   * 【補足】確定した id を送信先パス（ipcPath）ごとにまとめ、破棄理由に応じて送信ペーサーのミラーを調整する:
   * duplicate → トークンだけ払い戻す / それ以外 → 本文を忘れる / rate-limited → さらにバケツを空にして待たせる。
   */
  private onDroppedReceipt(frame: PeerControlFrame): void {
    const ids = [frame.origMsgId, ...(frame.droppedMsgIds ?? [])];
    let first: SettledPeerReceipt | undefined;
    let settledCount = 0;
    const settledByPath = new Map<
      string,
      { ids: string[]; freshestAgeMs: number }
    >();
    for (const id of ids) {
      const settled = this.settleSentMessage(id, 'dropped');
      if (!settled) continue;
      first ??= settled;
      settledCount += 1;
      const entry = settledByPath.get(settled.ipcPath) ?? {
        ids: [],
        freshestAgeMs: Number.POSITIVE_INFINITY,
      };
      entry.ids.push(id);
      entry.freshestAgeMs = Math.min(entry.freshestAgeMs, settled.ageMs);
      settledByPath.set(settled.ipcPath, entry);
    }
    if (!first) {
      debugLogger.debug(
        `ignoring dropped receipt for ${frame.origMsgId}: unknown message or repeated receipt`,
      );
      return;
    }
    debugLogger.debug(
      `dropped receipt from ${first.address} (${frame.dropReason ?? 'unspecified'}) settled ${settledCount} message(s)`,
    );
    // A duplicate was rejected before charging the receiver, but it remains
    // that receiver's latest-body baseline. Other drops do not leave a
    // baseline, so the mirror forgets those bodies entirely.
    // 重複は受信側の課金前に拒否されたが、引き続きその受信側の「最新本文」の基準値として残る。
    // 他の破棄は基準値を残さないので、ミラーはそれらの本文を完全に忘れる。
    if (frame.dropReason === 'duplicate') {
      for (const [ipcPath, entry] of settledByPath) {
        for (const id of entry.ids) this.refundMirrorToken(ipcPath, id);
      }
    } else {
      for (const [ipcPath, entry] of settledByPath) {
        this.forgetMirror(ipcPath, entry.ids);
      }
    }
    if (frame.dropReason === 'rate-limited') {
      for (const [ipcPath, entry] of settledByPath) {
        // The mirror bucket also said there was room and the receiver
        // disagreed: empty it so the next send waits for the rate the
        // receiver actually refills at rather than for the one guessed
        // here. Keyed by the path the ledger recorded, which is the one
        // the mirror reserved against.
        //
        // Only while the wall it describes can still be standing. A
        // receipt can wait out a spent receipt budget on the far side,
        // and one that describes a bucket the receiver has since
        // refilled would hold this session back from sends that session
        // would take. The ids are settled either way: a sender told
        // nothing cannot tell a drop from a delivery.
        // ミラー側のバケツも空きがあると判断したのに受信側は同意しなかった: これを空にして、次の送信が
        // ここで推測したレートではなく受信側が実際に補充するレートを待つようにする。キーは台帳が記録した
        // パスで、それはミラーが予約に使ったものと同じ。
        //
        // ただし、それが示す壁がまだ立っている可能性がある間だけ。受領通知は相手側で使い切った受領通知の
        // 予算が回復するのを待ってから届くことがあり、受信側が既に補充したバケツを示す通知だと、相手が
        // 受け付けるはずの送信をこのセッションが控えてしまう。id はどちらにしても確定させる: 何も伝えられない
        // 送信者は、破棄と配達を区別できないから。
        if (entry.freshestAgeMs <= RECEIVER_REFILL_MS)
          this.drainMirror(ipcPath);
      }
    }
    this.emitReceipt({
      status: 'dropped',
      address: first.address,
      origMsgId: frame.origMsgId,
      // A drop can only follow `pending`; the ledger enforced that above.
      // 破棄は `pending` の後にしか起こらない。それは上で台帳が保証済み。
      previous: 'pending',
      ...(frame.dropReason ? { dropReason: frame.dropReason } : {}),
      dropped: settledCount,
    });
  }

  /**
   * `origin` is what the transport established from the connection's auth
   * line — the child token, or a controller grant the user minted. None
   * of it is ever read off the frame.
   *
   * 日本語
   * `origin` は、トランスポートが接続の認証行から確定させたもの — 子用トークン、またはユーザーが発行した
   * コントローラー権限。フレームの中身から読み取ったものは一切含まない（＝送信者が自己申告で偽装できない）。
   *
   * 【補足】受信フレームの入口。control フレーム（自分が送ったメッセージへの受領通知）と、
   * ユーザーメッセージフレームで処理が分かれる。
   */
  private onFrame(frame: PeerFrame, origin: PeerOrigin): void {
    if (frame.type === 'control') {
      // One dropped receipt can answer for a burst, so it settles a list
      // of ids and reports once.
      // 1 つの破棄受領通知が一群に答えることがあるので、id のリストを確定させて 1 回だけ報告する。
      if (frame.status === 'dropped') {
        this.onDroppedReceipt(frame);
        return;
      }
      // A receipt for a message this session sent. Any process that can
      // reach the socket can write one for any id, so only ids the
      // send-side ledger knows are surfaced; the rest are logged and
      // dropped.
      // このセッションが送ったメッセージへの受領通知。ソケットに到達できるプロセスなら誰でも任意の id について
      // 書けるので、送信側の台帳が知っている id だけを表に出し、残りはログに出して捨てる。
      const settled = this.settleSentMessage(frame.origMsgId, frame.status);
      if (!settled) {
        debugLogger.debug(
          `ignoring delivery status ${frame.status} for ${frame.origMsgId}: unknown message or repeated receipt`,
        );
        return;
      }
      debugLogger.debug(
        `delivery status from ${settled.address}: ${settled.previous} -> ${frame.status} for ${frame.origMsgId}`,
      );
      if (frame.status !== 'held' && frame.status !== 'delivered') {
        if (frame.status === 'misaddressed') {
          this.refundMirror(settled.ipcPath, frame.origMsgId);
        } else {
          this.forgetMirror(settled.ipcPath, [frame.origMsgId]);
        }
      }
      this.emitReceipt({
        status: frame.status,
        address: settled.address,
        origMsgId: frame.origMsgId,
        previous: settled.previous,
      });
      return;
    }
    // The socket address is keyed by PID and PIDs get reused, so a frame
    // can arrive here that was written for whoever held this address when
    // the sender last looked. One pinned to a different session id is not
    // ours to act on — refuse it with a receipt that says exactly that, so
    // the sender learns its directory is stale instead of reading silence
    // as delivery or a refusal as a human's decision. The registry record
    // may be the stale side (a skipped /clear patch), so it is re-asserted
    // too; otherwise every later send here would be refused the same way.
    // ソケットアドレスは PID をキーにしており PID は再利用されるので、送信者が最後に見たときにこのアドレスを
    // 持っていた別のセッション宛てのフレームがここに届くことがある。別のセッション id に固定されたフレームは
    // こちらが扱うものではない — まさにそう伝える受領通知とともに拒否し、送信者が沈黙を配達と、拒否を人間の
    // 判断と誤読せず、自分のディレクトリが古いと分かるようにする。レジストリ記録のほうが古い（/clear の
    // パッチが飛ばされた）可能性もあるので、記録も再主張する。そうしないと以後の送信がすべて同じように拒否される。
    const ownSessionId = this.getSessionId?.();
    const ownsSessionId = this.ownsSessionId;
    const misaddressed = ownsSessionId
      ? // Hosting several sessions: a frame has to say which, and name one
        // this process still holds.
        // 複数セッションをホストしている場合: フレームはどれ宛てかを示し、かつこのプロセスがまだ持つものを名指しする必要がある。
        frame.toSessionId === undefined || !ownsSessionId(frame.toSessionId)
      : frame.toSessionId !== undefined &&
        ownSessionId !== undefined &&
        frame.toSessionId !== ownSessionId;
    if (misaddressed) {
      debugLogger.debug(
        `refusing peer message ${frame.msgId}: addressed to session ${
          frame.toSessionId ?? '(unspecified)'
        }, this process does not hold it`,
      );
      if (frame.from) {
        void sendDeliveryStatus(
          frame.from,
          {
            status: 'misaddressed',
            origMsgId: frame.msgId,
            from: this.inbox?.socketPath,
          },
          frame.replyToken,
        );
      }
      void this.reassertSessionRecord?.().catch((error) => {
        debugLogger.debug(
          `re-asserting the session record failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return;
    }
    this.gate?.admit(frame, origin);
  }

  // 【補足】ゲートが受理したメッセージの配送。submitFn 未登録ならバッファ（上限超過で例外）、
  // 登録済みならまずバッファを順に流し、その後このフレームを投入する。キュー満杯は例外で知らせ、
  // ゲート側がそれを捕まえて送信者に拒否を通知する【推測】。
  private deliver(frame: PeerUserFrame, origin: PeerOrigin): void {
    if (!this.submitFn) {
      if (this.buffered.length >= MAX_ACCEPTED_BACKLOG) {
        throw new Error('accepted-message backlog is full');
      }
      this.buffered.push({ frame, origin });
      this.trackOutstanding(frame);
      return;
    }
    if (this.buffered.length > 0) {
      this.withControllerValidity(() => {
        while (this.buffered.length > 0) {
          const head = this.buffered[0];
          if (!head || !this.submit(head.frame, head.origin)) {
            throw new Error('accepted-message backlog is full');
          }
          this.buffered.shift();
        }
      });
    }
    if (!this.submit(frame, origin)) {
      throw new Error('accepted-message backlog is full');
    }
    this.trackOutstanding(frame);
  }

  private trackOutstanding(frame: PeerUserFrame): void {
    this.outstanding.push(frame);
    // Only the unconsumed tail can ever matter, and it is bounded: at
    // most MAX_ACCEPTED_BACKLOG frames wait here and another
    // MAX_ACCEPTED_BACKLOG in the session's input queue. Anything older
    // was necessarily consumed.
    // 問題になるのは未消費の末尾だけで、それには上限がある: ここで待つのは最大 MAX_ACCEPTED_BACKLOG 件、
    // セッションの入力キューにさらに MAX_ACCEPTED_BACKLOG 件。それより古いものは必ず消費済み。
    while (this.outstanding.length > 2 * MAX_ACCEPTED_BACKLOG) {
      this.outstanding.shift();
    }
  }

  // 【補足】action の実行中だけ、コントローラー権限レジストリをディスクから 1 回読み、有効なコントローラー id
  // の集合をキャッシュする（ネスト呼び出しでは再読込しない）。失効したコントローラーの権限はバッファ中の
  // メッセージから剥がす。終了後はキャッシュを捨て、次回の呼び出しで最新状態を読み直す。
  // <T> はジェネリクスで、action の戻り値型をそのまま返す（Java の <T> T method(Supplier<T>) と同様）。
  private withControllerValidity<T>(action: () => T): T {
    if (this.controllerRegistryPath === null || this.validControllerIds) {
      return action();
    }
    this.validControllerIds = new Set(
      readPeerControllerRegistrySync(
        this.controllerRegistryPath,
      ).controllers.map((controller) => controller.id),
    );
    for (const delivery of this.buffered) {
      const controller = delivery.origin.controller;
      if (controller && !this.validControllerIds.has(controller.id)) {
        delete delivery.origin.controller;
      }
    }
    try {
      return action();
    } finally {
      this.validControllerIds = null;
    }
  }

  private submit(frame: PeerUserFrame, origin: PeerOrigin): boolean {
    // A script injecting into its own session rarely listens for a reply,
    // so it usually has no address to give; say what it is instead. A
    // controller often has none either — it drives the session rather
    // than conversing with it.
    // 自分のセッションへ注入するスクリプトは返信を待たないことが多く、通常は渡すアドレスが無い。その場合は
    // 代わりに正体を示す。コントローラーもたいていアドレスを持たない — 会話するのではなくセッションを駆動するため。
    // 【補足】formatPeerEnvelope はモデル向け（出所を明示した封筒形式。プロンプトインジェクション対策で
    // 「これは他者からのメッセージ」と区別させる【推測】）、formatPeerDisplay は画面表示向けの文字列を作る。
    const from =
      frame.from ??
      (origin.controller
        ? 'controller'
        : origin.selfSent
          ? 'own process'
          : 'unknown session');
    const attribution = {
      selfSent: origin.selfSent,
      ...(origin.controller ? { controller: origin.controller } : {}),
    };
    return (
      this.submitFn?.(
        formatPeerEnvelope({
          from,
          ...(frame.fromName !== undefined ? { fromName: frame.fromName } : {}),
          content: frame.message.content,
          ...attribution,
        }),
        formatPeerDisplay({
          from,
          ...(frame.fromName !== undefined ? { fromName: frame.fromName } : {}),
          content: frame.message.content,
          ...attribution,
        }),
        {
          msgId: frame.msgId,
          admissionKey: peerSenderKey(frame, origin),
          ...(frame.from !== undefined ? { from: frame.from } : {}),
          ...(frame.replyToken !== undefined
            ? { replyToken: frame.replyToken }
            : {}),
          ...(frame.toSessionId !== undefined
            ? { toSessionId: frame.toSessionId }
            : {}),
        },
      ) ?? false
    );
  }

  /**
   * Tell the senders of accepted messages that were still queued when
   * their session went that nobody read them. For a host of several
   * sessions, which names the messages rather than counting them: its
   * queues drain independently, so `setQueuedPeerCount` cannot say which
   * ones are left. Wait for send slots shared with other outbound frames.
   *
   * 日本語
   * セッションが無くなった時点でまだキューに並んでいた受理済みメッセージの送信者に、誰もそれを読まなかったと伝える。
   * 複数セッションのホスト用で、件数ではなくメッセージを名指しする: そのキューは互いに独立して消化されるので、
   * `setQueuedPeerCount` ではどれが残っているか分からないため。他の外向きフレームと共有する送信枠を待つ。
   * 【補足】MAX_CONCURRENT_SENDS 件ずつのバッチで送り、同時接続数を抑える。
   */
  async expireQueued(deliveries: readonly PeerQueuedDelivery[]): Promise<void> {
    for (
      let start = 0;
      start < deliveries.length;
      start += MAX_CONCURRENT_SENDS
    ) {
      await Promise.allSettled(
        deliveries
          .slice(start, start + MAX_CONCURRENT_SENDS)
          .map((delivery) => {
            if (delivery.admissionKey !== undefined) {
              this.gate?.forgetAdmittedMessage(
                delivery.admissionKey,
                delivery.msgId,
              );
            }
            if (!delivery.from) return undefined;
            return sendDeliveryStatus(
              delivery.from,
              {
                status: 'expired',
                origMsgId: delivery.msgId,
                from: this.inbox?.socketPath,
              },
              delivery.replyToken,
              { waitForCapacity: true },
            );
          }),
      );
    }
  }

  /** Drop a queued frame if an in-process session swap invalidated its pin. （プロセス内でのセッション切り替えで固定先が無効になったキュー内フレームを捨てる） */
  // 【補足】戻り値 true = そのまま処理してよい、false = 捨てた（送信者には 'misaddressed' を通知）。
  // 呼び出し元: packages/cli/src/ui/AppContainer.tsx（キューから取り出す直前）。/clear などで id が変わった場合に効く。
  drainQueuedFrame(delivery: PeerQueuedDelivery | undefined): boolean {
    const ownSessionId = this.getSessionId?.();
    if (
      delivery?.toSessionId === undefined ||
      ownSessionId === undefined ||
      delivery.toSessionId === ownSessionId
    ) {
      return true;
    }
    debugLogger.debug(
      `dropping queued peer message ${delivery.msgId}: addressed to session ${delivery.toSessionId}, this is ${ownSessionId}`,
    );
    if (delivery.from) {
      void sendDeliveryStatus(
        delivery.from,
        {
          status: 'misaddressed',
          origMsgId: delivery.msgId,
          from: this.inbox?.socketPath,
        },
        delivery.replyToken,
      );
    }
    if (delivery.admissionKey !== undefined) {
      this.gate?.forgetAdmittedMessage(delivery.admissionKey, delivery.msgId);
    }
    return false;
  }

  private emitHeldChange(held: readonly HeldMessage[]): void {
    for (const listener of this.heldListeners) {
      try {
        listener(held);
      } catch (error) {
        debugLogger.debug(
          `held-change listener threw: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
