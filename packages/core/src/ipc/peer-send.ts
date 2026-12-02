/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sending a message to another session on this machine.
 *
 * Kept apart from the tool so the routing decision — is this name a peer
 * at all? — can be made and tested without a tool invocation.
 *
 * 日本語
 * 同一マシン上の別セッションへメッセージを送る処理。
 *
 * ツール本体とは分離してあり、「この名前はそもそもピアなのか」というルーティング判断を、
 * ツール呼び出しなしで実行・テストできるようにしている。
 */

// 【補足】このファイルの役割: 送信側のピアメッセージング処理一式。
// - sendToPeer(): 宛先名を解決し、フレームを組み立て、送信ペーサーでレート制限を事前判定し、
//   uds-client.ts の sendPeerFrame() で UNIX ソケットへ書き込む。
//   呼び出し元: packages/core/src/tools/send-message.ts（send_message ツール）。
// - 送信済みメッセージの台帳（sentMessages）: 受信側から返ってくる配送受領通知を
//   settleSentPeerMessage() で照合し、状態遷移させる。
// - 送信ペーサー（pacedTargets）: 受信側のトークンバケット（token bucket）を送信側で模倣し、
//   受信側に捨てられるメッセージを書く前に断る。
//   受領通知側の処理は packages/cli/src/peerMessaging/peer-messaging.ts が担い、
//   drainSendPacer / forgetSendPacerMessages / refund* をここから呼ぶ。
// 台帳もペーサーもモジュールスコープの Map（プロセス内シングルトン）で、永続化はしない。

import type { ApprovalMode } from '../config/approval-mode.js';
import {
  readOwnSessionRecord,
  type SessionRecordSlot,
} from '../services/session-registry.js';
import { modeClass } from './inbound-gate.js';
import {
  hasToken,
  hashBody,
  isBodyWithinWindow,
  PEER_ADMISSION_LIMITS,
  PEER_BURST_WINDOW_MS,
  refillBucket,
} from './peer-admission.js';
import {
  buildUserFrame,
  canonicalizeMsgId,
  type PeerDeliveryStatus,
} from './peer-frames.js';
import {
  advertisablePeerAddress,
  listMessageablePeers,
  resolvePeerTarget,
  suggestPeerNames,
  toPeerSessionInfo,
  type PeerSessionInfo,
} from './peer-directory.js';
import { PeerSendError, sendPeerFrame } from './uds-client.js';

/**
 * This session's own reply address and display name.
 *
 * `ipcPath` is only present once the inbox is bound, which is also the
 * flag for "cross-session messaging is enabled here". Sending without it
 * would produce a message no one can answer, so the absence doubles as
 * the send-side gate.
 *
 * 日本語
 * このセッション自身の返信先アドレスと表示名。
 *
 * `ipcPath` は受信箱がバインドされて初めて存在し、それが「このセッションでセッション間
 * メッセージングが有効」というフラグも兼ねる。これが無いまま送ると誰も返信できない
 * メッセージになるので、不在そのものが送信側のゲートの役割も果たす。
 */
export interface OwnPeerIdentity {
  ipcPath: string;
  name: string;
  sessionId: string;
  /** The same short handle peers see next to this session's name. （ピアがこのセッション名の横に見るのと同じ短いハンドル。） */
  ref: string;
}

// 【補足】セッションレジストリ（packages/core/src/services/session-registry.ts）から自分のレコードを読み、
// ピアから見える形に射影して返す。受信箱が無ければ null。
// 呼び出し元: packages/core/src/tools/list-agents.ts（「自分は誰か」を一覧に表示するため）。
export async function getOwnPeerIdentity(
  slot?: SessionRecordSlot,
): Promise<OwnPeerIdentity | null> {
  const record = await readOwnSessionRecord(slot);
  // The same projection peers see, so the name this session reports for
  // itself is the flattened one they would type.
  // ピアが見るのと同じ射影を使う。こうすれば、このセッションが自称する名前は
  // ピアが実際に入力する平坦化された名前と一致する。
  const self = record === null ? null : toPeerSessionInfo(record);
  if (!self) return null;
  return {
    ipcPath: self.ipcPath,
    name: self.name,
    sessionId: self.sessionId,
    ref: self.ref,
  };
}

/**
 * The approval-mode class this session asserts to a receiver.
 *
 * The receiver's parity rule asks whether the two sessions are in the
 * same review class, so this is the same classification the receiving
 * gate applies to itself. Two sessions in the same mode therefore always
 * agree on which class they are in.
 *
 * 日本語
 * このセッションが受信側に主張する承認モード区分。
 *
 * 受信側の整合性ルールは「2 つのセッションが同じレビュー区分にあるか」を問うので、
 * 受信側ゲートが自分自身に適用するのと同じ分類をここでも使う。よって同じモードの
 * 2 セッションは、どちらの区分にいるかで必ず一致する。
 */
// 【補足】実体は inbound-gate.ts の modeClass()。ツール実行前に人の確認を取るモードなら 'prompting'、
// そうでなければ 'bypass'。
export function senderModeClass(mode: ApprovalMode): 'bypass' | 'prompting' {
  return modeClass(mode);
}

/** What this session remembers about a message it sent. （このセッションが送ったメッセージについて記憶している内容。） */
export interface SentPeerMessage {
  /** The address the model used, as list_agents printed it. （モデルが使ったアドレス。list_agents の表示どおり。） */
  address: string;
  /** Exact socket path the send-side mirror reserved against. （送信側ミラー（ペーサー）が予約に使った正確なソケットパス。） */
  ipcPath: string;
  /** When the frame was written, on the pacer's clock. （フレームを書いた時刻。ペーサーの時計基準。） */
  sentAt: number;
  /** Last receipt applied, or 'pending' before any. （最後に適用した受領通知の状態。まだ無ければ 'pending'。） */
  state: PeerDeliveryStatus | 'pending';
}

/** A receipt that moved a sent message to a new state. （送信済みメッセージを新しい状態へ進めた受領通知。） */
// 【補足】settleSentPeerMessage() の戻り値。CLI 側（peer-messaging.ts）がこれを見て
// ユーザーのトランスクリプトに通知行を出し、ペーサーの補正を行う。
export interface SettledPeerReceipt {
  address: string;
  ipcPath: string;
  previous: PeerDeliveryStatus | 'pending';
  /**
   * How long ago this session wrote the message the receipt answers.
   *
   * A receiver drops a message the moment it arrives, so this is also
   * the age of the drop — which the receipt itself cannot carry, since a
   * deferred one is written long after the drop it reports. A throttle
   * computed from a wall the receiver has already refilled past is worse
   * than none: it would make the mirror stricter than the session it
   * models, which is the one thing it must never be.
   *
   * 日本語
   * 受領通知が応答しているメッセージを、このセッションがどれだけ前に書いたか。
   *
   * 受信側はメッセージが到着した瞬間に破棄を決めるので、これは破棄からの経過時間でもある。
   * 遅延して送られる受領通知は破棄よりずっと後に書かれるため、通知自体はこの値を運べない。
   * 受信側がすでに回復済みの壁を基準に絞り込みを計算すると、何もしないより悪い。ミラーが
   * 模倣対象のセッションより厳しくなってしまい、それはミラーが決してしてはならないことだから。
   */
  ageMs: number;
}

/**
 * Bound on remembered sends.
 *
 * A receipt only makes sense while its message could still be pending;
 * the oldest entries are forgotten first, so an unanswered send stops
 * being tracked after this many later ones.
 *
 * 日本語
 * 記憶する送信の上限数。
 *
 * 受領通知が意味を持つのは、そのメッセージがまだ保留中でありうる間だけ。最も古いものから
 * 忘れるので、応答のない送信は、その後にこの件数の送信があった時点で追跡されなくなる。
 */
export const MAX_TRACKED_SENDS = 200;

// 【補足】送信済みメッセージの台帳。キーは canonicalizeMsgId() で正規化した msgId。
// JS の Map は挿入順を保持するので、「delete してから set」で末尾に移し、先頭を最古として
// 追い出す簡易 LRU として使っている（Java の LinkedHashMap に近い）。
const sentMessages = new Map<string, SentPeerMessage>();

// 【補足】「フレームが相手に一切書き込まれていない」と断定できるエラーコード群。
// これらで失敗したときだけ、ペーサーのトークンを返却し台帳からも消す（sendToPeer の catch 節）。
// ETIMEDOUT は含まない: 相手のカーネルバッファに届いていて後で読まれる可能性があるため。
// undefined は code を持たない PeerSendError（uds-client.ts の sendPeerFrame() が非ローカルパスへの
// 接続を拒否した場合）、EMSGSIZE は送信前のサイズ超過、EBUSY は自プロセスの同時送信数上限も含む。
const NEVER_WRITTEN_SEND_CODES = new Set<string | undefined>([
  undefined,
  'ENOENT',
  'ECONNREFUSED',
  'EMSGSIZE',
  'EAGAIN',
  'EBUSY',
]);

// 【補足】台帳に 1 件記録し、上限を超えたら古い順に削除する。
function trackSent(msgId: string, info: SentPeerMessage): void {
  const key = canonicalizeMsgId(msgId);
  sentMessages.delete(key);
  sentMessages.set(key, info);
  while (sentMessages.size > MAX_TRACKED_SENDS) {
    const oldest = sentMessages.keys().next().value;
    if (oldest === undefined) break;
    sentMessages.delete(oldest);
  }
}

/**
 * The receipt transitions a sent message can make. A receiver's gate
 * re-sends `held` on a retry and on a failed release, and corrects
 * `delivered` to `expired` when the session exits with the message still
 * queued, and to `misaddressed` when a session swap outruns a queued
 * envelope; everything else is a repeat, and a repeat must not become
 * another line in the user's transcript.
 *
 * 日本語
 * 送信済みメッセージが受領通知によって遷移できる状態の表。受信側ゲートは再試行時や
 * 解放失敗時に `held` を再送し、メッセージがキューに残ったままセッションが終了したときは
 * `delivered` を `expired` に、セッション切り替えがキュー済みエンベロープを追い越したときは
 * `misaddressed` に訂正する。それ以外は重複であり、重複がユーザーのトランスクリプトに
 * もう 1 行として現れてはならない。
 */
// 【補足】状態機械（state machine）の遷移表。キー = 現在の状態、値 = 次に許される状態の集合。
// Record<K, V> は「K の全値をキーに持つオブジェクト」型で、キーの書き漏れはコンパイルエラーになる。
// 例: pending → held → delivered は許可、delivered → held は不許可（重複として無視）。
const RECEIPT_TRANSITIONS: Record<
  PeerDeliveryStatus | 'pending',
  ReadonlySet<PeerDeliveryStatus>
> = {
  pending: new Set([
    'held',
    'delivered',
    'denied',
    'refused',
    'expired',
    'misaddressed',
    'dropped',
  ]),
  // A refusal is decided at admission, so it cannot follow a hold: a
  // message already parked was not turned away. Switching the setting to
  // `refuse` while it sits there settles it as `denied` — someone chose.
  //
  // A drop is decided even earlier, before the message is anything to the
  // receiver at all, so it can only ever follow `pending`. A `dropped`
  // receipt naming a message this session already saw held or delivered
  // is answering a *later* frame that reused the id, and applying it
  // would tell the user a message that did arrive never did.
  //
  // 日本語
  // 拒絶（refused）は入場時点で決まるので、保留（held）の後には来ない。すでに保留された
  // メッセージは追い返されていない。保留中に設定を `refuse` に変えた場合は `denied`
  // （誰かが選んだ）として決着する。
  //
  // 破棄（dropped）はさらに早く、メッセージが受信側にとって何者にもなる前に決まるので、
  // `pending` の後にしか来ない。このセッションがすでに held や delivered を見たメッセージを
  // 指す `dropped` 通知は、同じ ID を再利用した「後の」フレームへの応答であり、適用すると
  // 実際に届いたメッセージを「届かなかった」とユーザーに伝えてしまう。
  held: new Set(['delivered', 'denied', 'expired', 'misaddressed']),
  delivered: new Set(['expired', 'misaddressed']),
  denied: new Set(),
  refused: new Set(),
  expired: new Set(),
  misaddressed: new Set(),
  dropped: new Set(),
};

/**
 * Apply a receipt to the send it answers.
 *
 * A receipt names a message id, and any process that can reach this
 * session's socket can write one for any id, any number of times. Only
 * ids this session actually sent are answered for, and only a receipt
 * that moves the message to a new state is reported — so a stranger's
 * receipts, and a peer repeating one, are noise the inbox drops rather
 * than notices the user reads. Returns undefined for both.
 *
 * 日本語
 * 受領通知を、それが応答している送信に適用する。
 *
 * 受領通知はメッセージ ID を指定するが、このセッションのソケットに到達できるプロセスなら
 * 誰でも任意の ID に対して何度でも書ける。応答するのはこのセッションが実際に送った ID だけで、
 * 報告するのはメッセージを新しい状態へ進める通知だけ。よって部外者の通知や、ピアによる
 * 同じ通知の繰り返しは、ユーザーが読む通知ではなく受信箱が捨てるノイズになる。
 * どちらの場合も undefined を返す。
 */
// 【補足】呼び出し元: packages/cli/src/peerMessaging/peer-messaging.ts（control フレーム受信時）。
// 戻り値が undefined でなければ、CLI はその状態変化をユーザーに表示する。
export function settleSentPeerMessage(
  msgId: string,
  status: PeerDeliveryStatus,
): SettledPeerReceipt | undefined {
  const entry = sentMessages.get(canonicalizeMsgId(msgId));
  if (!entry || !RECEIPT_TRANSITIONS[entry.state].has(status)) {
    return undefined;
  }
  const previous = entry.state;
  entry.state = status;
  return {
    address: entry.address,
    ipcPath: entry.ipcPath,
    previous,
    ageMs: Math.max(0, pacerWallNow() - entry.sentAt),
  };
}

/**
 * Test-only: the send a receipt refers to, if this session made it.
 *
 * A receipt names a message id, and any process that can reach this
 * session's socket can write a receipt for any id. Only ids this session
 * actually sent are answered for, so a stranger's receipts are noise the
 * inbox drops rather than notices the user reads — production reads that
 * through `settleSentPeerMessage`, which is the only caller that needs to
 * both find the entry and advance it. This is the read-only seam the
 * ledger's own tests observe the private map through; naming it plainly
 * kept reading as an unwired production entry point.
 *
 * 日本語
 * テスト専用: 受領通知が指す送信を、このセッションが行ったものなら返す。
 *
 * 受領通知はメッセージ ID を指定し、このセッションのソケットに到達できる任意のプロセスが
 * 任意の ID の通知を書ける。応答するのはこのセッションが実際に送った ID だけなので、部外者の
 * 通知はノイズとして捨てられる。本番コードでは `settleSentPeerMessage` がそれを担い、
 * エントリの検索と状態更新の両方を必要とする唯一の呼び出し元となっている。これは台帳の
 * テストが非公開の Map を観測するための読み取り専用の接点で、素直な名前にすると未接続の
 * 本番用エントリポイントに見えてしまうので ForTest を付けている。
 */
export function lookupSentPeerMessageForTest(
  msgId: string,
): SentPeerMessage | undefined {
  return sentMessages.get(canonicalizeMsgId(msgId));
}

/**
 * Test-only: remember a send the way `sendToPeer` does.
 *
 * The ledger is process-private, and the only production writer is a real
 * delivery over a real socket to a peer in the registry. A test that needs
 * a *settleable* id — one `settleSentPeerMessage` will answer for — would
 * otherwise have to stage a whole peer session to get one. This calls the
 * same `trackSent` the send path calls, so what lands in the map is what a
 * send leaves there; only the trigger is the test.
 *
 * 日本語
 * テスト専用: `sendToPeer` と同じ方法で送信を記録する。
 *
 * 台帳はプロセス内に閉じており、本番での唯一の書き手は、レジストリにいるピアへの実ソケット
 * 経由の実配送だけ。「決着可能な」ID（`settleSentPeerMessage` が応答するもの）が必要な
 * テストは、そうでなければピアセッション一式を用意しなければならない。これは送信経路と同じ
 * `trackSent` を呼ぶので、Map に入る内容は実際の送信と同じで、きっかけがテストであるだけ。
 */
export function trackSentPeerMessageForTest(
  msgId: string,
  address: string,
  ipcPath = address,
): void {
  trackSent(msgId, {
    address,
    ipcPath,
    sentAt: pacerWallNow(),
    state: 'pending',
  });
}

/** Test-only: forget every tracked send. （テスト専用: 追跡中の送信をすべて忘れる。） */
export function resetSentPeerMessagesForTest(): void {
  sentMessages.clear();
}

/**
 * Most targets the pacer meters at once. Same shape and reasoning as the
 * receiver's own sender table.
 *
 * 日本語
 * ペーサーが同時に計測する宛先の最大数。受信側自身の送信者テーブルと同じ形・同じ理由。
 */
export const MAX_PACED_TARGETS = 256;

/**
 * This session's model of what each target will accept.
 *
 * The receiver drops what arrives too fast and says so, but that answer
 * comes back over a socket, one round trip later, by which time a model
 * in a loop has sent five more. Mirroring the receiver's bucket here
 * turns that into an answer the sender gets *before* it writes: the send
 * fails, the tool result says to batch, and the receiver never spends a
 * connection on a message it was going to drop.
 *
 * Keyed by socket path rather than by name, and by path alone. The path
 * is what an inbox is and what the receiver meters by (`from` is the
 * mirror image of this key), and several sessions can share one inbox:
 * re-minting the bucket when the addressed session id changes would let
 * a sender alternating between siblings reset its allowance on every
 * send, and forget the bodies the receiver still remembers.
 *
 * A mirror can only ever be approximate: this session is not the only one
 * sending, and the receiver's bucket is shared. It is deliberately no
 * stricter than the real limit, so it never refuses a send the receiver
 * would have taken; when it turns out to have been optimistic, a
 * `rate-limited` receipt empties it (`drainSendPacer`).
 *
 * 日本語
 * 各宛先が何を受け付けるかについての、このセッション側のモデル。
 *
 * 受信側は速すぎる到着を破棄してその旨を返すが、その応答はソケット越しに 1 往復遅れて返るので、
 * ループ中のモデルはその間にさらに 5 通送ってしまう。受信側のバケットをここで模倣すれば、
 * 送信側は「書く前に」答えを得られる。送信は失敗し、ツール結果が「まとめて送れ」と伝え、
 * 受信側は破棄する予定のメッセージに接続を費やさずに済む。
 *
 * キーは名前ではなくソケットパス、それもパスだけ。パスこそが受信箱の実体であり、受信側が
 * 計測に使うもの（`from` はこのキーの鏡像）で、複数セッションが 1 つの受信箱を共有しうる。
 * 宛先セッション ID が変わるたびにバケットを作り直すと、兄弟セッションに交互に送る送信者が
 * 送信ごとに枠をリセットでき、受信側がまだ覚えている本文も忘れてしまう。
 *
 * ミラーは近似にしかなりえない。送っているのはこのセッションだけではなく、受信側のバケットは
 * 共有されている。意図的に本物の制限より厳しくしないので、受信側が受け入れたはずの送信を
 * 断ることはない。楽観的すぎたと判明したときは、`rate-limited` 受領通知がミラーを空にする
 * （`drainSendPacer`）。
 */
// 【補足】PacedBody は「最近その宛先に送った本文」1 件分の記録。重複判定（hash）と、
// 失敗時のトークン返却（tokenSpent / generation）に使う。at は単調時計、atWall は壁時計の時刻。
interface PacedBody {
  messageId: string;
  hash: string;
  at: number;
  atWall: number;
  generation: number;
  tokenSpent: boolean;
}

// 【補足】宛先（ソケットパス）1 つ分のトークンバケット状態。
interface PacedTarget {
  tokens: number;
  lastRefill: number;
  /** Sends in the current burst, for the message the refusal carries. （現在のバースト内の送信数。拒否メッセージに載せる件数。） */
  sentInBurst: number;
  burstStartedAt: number;
  /**
   * The previous body sent to this target, as the digest the receiver's
   * meter keeps. The receiver drops a repeat of it inside the dedup
   * window without charging the sender's bucket, so the mirror skips the
   * charge for one too; charging would drift the mirror below the real
   * bucket until it refuses sends the receiver would have taken.
   *
   * 日本語
   * この宛先に送った直前の本文を、受信側の計測器が保持するのと同じダイジェスト（ハッシュ）で持つ。
   * 受信側は重複判定の時間窓内での繰り返しを、送信者のバケットを消費せずに破棄するので、
   * ミラーも 1 件分の消費を省く。消費してしまうとミラーが本物のバケットより低くずれていき、
   * 受信側なら受け入れた送信まで断るようになる。
   */
  bodies: PacedBody[];
  /**
   * Bumped whenever the mirror's level is set by something other than
   * this session's own arithmetic — a drain, or a fresh entry. A refund
   * carrying an older stamp is answering a question that has since been
   * settled by the receiver, and must not hand a token back.
   *
   * 日本語
   * ミラーの水位が、このセッション自身の計算以外（drain や新規エントリ）によって設定される
   * たびに増やす世代番号。古い世代の刻印を持つ返却は、すでに受信側が決着させた問いへの
   * 応答なので、トークンを返してはならない。
   */
  generation: number;
}

// 【補足】ソケットパス → バケット状態。sentMessages と同様に挿入順を LRU として使う。
const pacedTargets = new Map<string, PacedTarget>();

// 【補足】宛先のバケットを取得（なければ満タンで新規作成）する。上限 MAX_PACED_TARGETS に
// 達していたら、まず「すでに満タンまで回復した」宛先（忘れても挙動が変わらない）を追い出し、
// 無ければ最も古いものを追い出す。`??=` は左辺が null/undefined のときだけ代入する演算子。
function pacedTargetFor(ipcPath: string, now: number): PacedTarget {
  const existing = pacedTargets.get(ipcPath);
  if (existing !== undefined) {
    pacedTargets.delete(ipcPath);
    pacedTargets.set(ipcPath, existing);
    return existing;
  }
  while (pacedTargets.size >= MAX_PACED_TARGETS) {
    let victim: string | undefined;
    for (const [candidate, target] of pacedTargets) {
      const level = refillBucket(
        target.tokens,
        target.lastRefill,
        now,
        PEER_ADMISSION_LIMITS.bucketCapacity,
        PEER_ADMISSION_LIMITS.refillPerSecond,
      );
      if (level >= PEER_ADMISSION_LIMITS.bucketCapacity) {
        victim = candidate;
        break;
      }
    }
    victim ??= pacedTargets.keys().next().value;
    if (victim === undefined) break;
    pacedTargets.delete(victim);
  }
  const fresh: PacedTarget = {
    tokens: PEER_ADMISSION_LIMITS.bucketCapacity,
    lastRefill: now,
    sentInBurst: 0,
    burstStartedAt: now,
    bodies: [],
    generation: 0,
  };
  pacedTargets.set(ipcPath, fresh);
  return fresh;
}

// 【補足】ペーサーの時計。performance.now() は単調増加時計（システム時刻変更の影響を受けない）、
// Date.now() は壁時計。テストで差し替えられるよう let の関数変数にしている。
let pacerNow: () => number = () => performance.now();
let pacerWallNow: () => number = () => Date.now();

/**
 * Test-only: drive the pacer's clock. Pass nothing to restore the
 * monotonic clock production runs on.
 *
 * 日本語
 * テスト専用: ペーサーの時計を操作する。何も渡さなければ本番で使う単調時計に戻す。
 */
export function setSendPacerClockForTest(
  now?: () => number,
  wallNow?: () => number,
): void {
  pacerNow = now ?? (() => performance.now());
  pacerWallNow = wallNow ?? (() => Date.now());
}

/**
 * Take one token for a send of `body` to `ipcPath`, or report that there
 * is none.
 *
 * The refund exists because a token stands for a message the receiver
 * will have to meter, and a frame that was never written is not one. It
 * is idempotent: a caller that refunds twice must not hand itself an
 * extra send.
 *
 * 日本語
 * `ipcPath` への `body` の送信用にトークンを 1 つ取る。無ければその旨を報告する。
 *
 * 返却（refund）があるのは、トークンが「受信側が計測しなければならないメッセージ」を表すからで、
 * 一度も書かれなかったフレームはそれに当たらない。返却は冪等（idempotent）で、2 回返却しても
 * 余分な送信枠が手に入ってはならない。
 */
// 【補足】戻り値は判別可能なユニオン型:
//   - { ok: true, refund }          … 予約成功。書き込み失敗時に refund() でトークンを戻す
//   - { ok: false, repeat: true }   … 直前と同じ本文（受信側で重複として捨てられる）
//   - { ok: false, sentInBurst }    … バケットが空（レート制限）
// 処理手順: 1) バケットを現在時刻まで補充 2) 時間窓外の本文記録を除去 3) 重複判定
// 4) トークン有無の判定 5) バースト計数のリセット判定 6) トークン消費と本文記録。
function reservePacerToken(
  ipcPath: string,
  body: string,
  messageId: string,
):
  | { ok: true; refund: () => void }
  | { ok: false; repeat: true }
  | { ok: false; repeat?: false; sentInBurst: number } {
  const now = pacerNow();
  const wallNow = pacerWallNow();
  const target = pacedTargetFor(ipcPath, now);
  target.tokens = refillBucket(
    target.tokens,
    target.lastRefill,
    now,
    PEER_ADMISSION_LIMITS.bucketCapacity,
    PEER_ADMISSION_LIMITS.refillPerSecond,
  );
  target.lastRefill = now;

  target.bodies = target.bodies.filter((record) =>
    isBodyWithinWindow(
      record.at,
      record.atWall,
      now,
      wallNow,
      PEER_ADMISSION_LIMITS.dedupWindowMs,
    ),
  );
  const bodyHash = hashBody(body);
  const lastBody = target.bodies.at(-1);
  if (lastBody?.hash === bodyHash) {
    // The receiver remembers this exact body and will turn it away before
    // policy, so writing it buys a connection there, a line in its drop
    // report and a receipt back — and the caller would be told "sent" for
    // a message that is never read. Nothing sendToPeer writes can reach
    // the receiver's own exemptions (a peer connection is neither a child
    // process nor a controller grant), so refusing here matches its rule
    // rather than exceeding it.
    //
    // 日本語
    // 受信側はこのまったく同じ本文を覚えており、ポリシー判定前に追い返す。書き込んでも
    // 得られるのは受信側での接続 1 本、破棄レポートの 1 行、返ってくる受領通知だけで、
    // 呼び出し側には決して読まれないメッセージについて「送信済み」と伝わってしまう。
    // sendToPeer が書くものは受信側の免除対象（子プロセスでもコントローラー許可でもないピア接続）
    // に該当しえないので、ここで断るのは受信側の規則に合わせているだけで、それを超えてはいない。
    return { ok: false, repeat: true };
  }

  if (!hasToken(target.tokens)) {
    // Refused before the burst window rolls over, so the count this
    // quotes is the window that emptied the bucket, not a fresh one.
    // バースト時間窓が切り替わる前に拒否するので、ここで示す件数はバケットを空にした窓の件数であり、
    // 新しい窓の件数ではない。
    return { ok: false, sentInBurst: target.sentInBurst };
  }

  // The burst is over once the bucket is whole again, or once enough time
  // has passed that it would have been had nothing been sent. Without
  // this the count in the refusal would grow for the life of the session
  // and stop describing anything a user could act on.
  //
  // 日本語
  // バケットが再び満タンになるか、何も送らなければ満タンに戻っていたはずの時間が経過したら、
  // バーストは終わり。これが無いと拒否メッセージ中の件数がセッションの寿命を通じて増え続け、
  // ユーザーが行動に移せる情報ではなくなる。
  if (
    target.tokens >= PEER_ADMISSION_LIMITS.bucketCapacity ||
    now - target.burstStartedAt > PEER_BURST_WINDOW_MS
  ) {
    target.sentInBurst = 0;
    target.burstStartedAt = now;
  }

  // Keep each reservation until delivery succeeds or the receiver confirms
  // that exact message never reached its model. Refunds can then remove one
  // failed write without erasing a later send or the body before it.
  //
  // 日本語
  // 各予約は、配送が成功するか、受信側がそのメッセージはモデルに届かなかったと確認するまで保持する。
  // こうすれば返却時に、失敗した 1 回の書き込みだけを、後の送信やその前の本文を消さずに取り除ける。
  const generation = target.generation;

  target.tokens -= 1;
  const record: PacedBody = {
    messageId: canonicalizeMsgId(messageId),
    hash: bodyHash,
    at: now,
    atWall: wallNow,
    generation,
    tokenSpent: true,
  };
  target.bodies.push(record);
  target.sentInBurst += 1;

  let refunded = false;
  return {
    ok: true,
    refund: () => {
      if (refunded) return;
      refunded = true;
      // A drain since the reservation means the receiver has told this
      // session what its level really is. Handing a token back now would
      // silently undo that and write the very message the drain exists to
      // hold back.
      // 予約後に drain があったなら、受信側が本当の水位をこのセッションに伝えたということ。
      // ここでトークンを返すとそれを黙って取り消し、drain が止めようとしたメッセージそのものを
      // 書いてしまう（その判定は refundPacedRecord 内の generation 比較で行う）。
      refundPacedRecord(target, record, true);
      forgetPacedBodies(target, [messageId]);
    },
  };
}

/**
 * Empty the mirror for `ipcPath`.
 *
 * Called when a `rate-limited` receipt arrives: the receiver has just
 * proved the mirror was reading high — other senders share that bucket,
 * or the session was already over its limit when this one started. Only
 * the receiver knows the true level, so the honest thing is to assume
 * nothing is left and let it refill at the rate the receiver refills at.
 *
 * 日本語
 * `ipcPath` のミラーを空にする。
 *
 * `rate-limited` 受領通知が届いたときに呼ばれる。受信側は今まさに、ミラーが高めに見積もって
 * いたことを証明した（他の送信者がそのバケットを共有している、またはこのセッションが送り始めた
 * 時点ですでに制限超過だった）。本当の水位を知るのは受信側だけなので、誠実なのは
 * 「何も残っていない」と仮定し、受信側と同じ速度で回復させること。
 */
// 【補足】呼び出し元: packages/cli/src/peerMessaging/peer-messaging.ts（dropReason が rate-limited の受領通知処理）。
export function drainSendPacer(ipcPath: string): void {
  // Only a target this session has actually paced. A receipt naming
  // anything else would otherwise mint an empty bucket for an address
  // nothing was ever sent to, and the next send there would be refused
  // quoting a burst of zero.
  // 対象はこのセッションが実際にペーシングした宛先だけ。そうでなければ、何も送ったことのない
  // アドレスに空のバケットが作られ、そこへの次の送信が「バースト 0 件」という理由で拒否されてしまう。
  const target = pacedTargets.get(ipcPath);
  if (target === undefined) return;
  target.tokens = 0;
  target.lastRefill = pacerNow();
  target.generation += 1;
  // The burst count is this session's own — the receiver's level says
  // nothing about how much this session sent — so it is left alone. Nor
  // is `burstStartedAt` re-anchored: a drain is a correction to the
  // level, not the start of a new burst, and re-anchoring it on every
  // receipt would stop the window ever rolling, so the count a refusal
  // quotes as "in the last minute" would grow for the life of the
  // session.
  //
  // 日本語
  // バースト件数はこのセッション自身のもので、受信側の水位はこのセッションの送信量について
  // 何も語らないので、そのままにする。`burstStartedAt` も付け直さない。drain は水位の補正であって
  // 新しいバーストの開始ではなく、受領通知のたびに付け直すと時間窓が永遠に切り替わらず、
  // 拒否メッセージが「直近 1 分間」として示す件数がセッションの寿命を通じて増え続けてしまう。
}

/** Remove sends the receiver confirmed never reached its model. （受信側がモデルに届かなかったと確認した送信を記録から除く。） */
// 【補足】トークンは返さず、重複判定用の本文記録だけを消す。peer-messaging.ts（CLI）が、重複以外の
// dropped 受領通知や denied / refused / expired の受領通知を受けたときに呼ぶ。
export function forgetSendPacerMessages(
  ipcPath: string,
  messageIds: readonly string[],
): void {
  const target = pacedTargets.get(ipcPath);
  if (target === undefined) return;
  forgetPacedBodies(target, messageIds);
}

/** Refund a send the receiver proved was addressed to another session. （受信側が「別セッション宛てだった」と証明した送信を返却する。） */
// 【補足】misaddressed 受領通知向け。トークンを返し、本文記録も消す。
export function refundSendPacerMessage(
  ipcPath: string,
  messageId: string,
): void {
  const target = pacedTargets.get(ipcPath);
  if (target === undefined) return;
  const canonicalId = canonicalizeMsgId(messageId);
  const record = target.bodies.find((body) => body.messageId === canonicalId);
  if (record === undefined) return;
  refundPacedRecord(target, record);
  forgetPacedBodies(target, [messageId]);
}

/** Refund a duplicate's token while retaining its body baseline. （重複メッセージのトークンを返却しつつ、本文の基準記録は残す。） */
// 【補足】受信側は重複を破棄してもバケットを消費しないので、ミラーもトークンだけ戻す。
// 本文記録は残し、次の同一本文を引き続き重複として検出できるようにする。
export function refundSendPacerToken(ipcPath: string, messageId: string): void {
  const target = pacedTargets.get(ipcPath);
  if (target === undefined) return;
  const canonicalId = canonicalizeMsgId(messageId);
  const record = target.bodies.find((body) => body.messageId === canonicalId);
  if (record === undefined) return;
  refundPacedRecord(target, record);
}

// 【補足】1 件分のトークンを返却する共通処理。tokenSpent フラグで二重返却を防ぎ、
// 予約時から generation が変わっていれば（その間に drain や再作成があった）トークンは戻さない。
function refundPacedRecord(
  target: PacedTarget,
  record: PacedBody,
  decrementBurst = false,
): void {
  if (!record.tokenSpent) return;
  record.tokenSpent = false;
  if (decrementBurst) {
    target.sentInBurst = Math.max(0, target.sentInBurst - 1);
  }
  if (record.generation === target.generation) {
    target.tokens = Math.min(
      PEER_ADMISSION_LIMITS.bucketCapacity,
      target.tokens + 1,
    );
  }
}

function forgetPacedBodies(
  target: PacedTarget,
  messageIds: readonly string[],
): void {
  const forgotten = new Set(messageIds.map(canonicalizeMsgId));
  target.bodies = target.bodies.filter(
    (record) => !forgotten.has(record.messageId),
  );
}

/** Test-only: forget what every target has been sent. （テスト専用: 全宛先への送信記録を忘れる。） */
export function resetSendPacerForTest(): void {
  pacedTargets.clear();
}

// 【補足】sendToPeer() の結果。例外を投げる代わりにすべての結果を値として返す（Result 型パターン）。
// 呼び出し元の send-message.ts は kind ごとにモデル向けの文面を組み立てる。
export type PeerSendOutcome =
  | { kind: 'sent'; peer: PeerSessionInfo; address: string }
  | { kind: 'disabled' }
  | { kind: 'self'; name: string }
  | { kind: 'not-found'; suggestions: string[] }
  | { kind: 'ambiguous'; matches: string[] }
  | { kind: 'failed'; peer: PeerSessionInfo; address: string; reason: string };

export interface SendToPeerOptions {
  target: string;
  message: string;
  /** Current approval mode, asserted to the receiver for mode parity. （現在の承認モード。モード整合性のため受信側へ主張する。） */
  approvalMode: ApprovalMode | null;
  /**
   * Addresses the caller's own routing keeps in-process (a teammate's
   * name, the broadcast keyword). A peer whose bare name is reserved is
   * reported — in suggestions and in the sent address — as `name [ref]`,
   * the form that reaches it.
   *
   * 日本語
   * 呼び出し側自身のルーティングがプロセス内に留めるアドレス（チームメイトの名前、
   * ブロードキャストキーワード）。素の名前が予約済みのピアは、候補一覧でも送信先アドレスでも、
   * 実際に届く形式である `name [ref]` として報告する。
   */
  isReserved?: (address: string) => boolean;
  /**
   * Which of this process's registry records describes the sending
   * session. Omitted by a process holding one session, which is most of
   * them; a process hosting several has a record per session, and the
   * `from`, name and id on the frame have to come from the right one.
   *
   * 日本語
   * このプロセスのレジストリレコードのうち、どれが送信元セッションを表すか。1 セッションだけを
   * 持つプロセス（大半）は省略する。複数セッションをホストするプロセスはセッションごとに
   * レコードを持つので、フレームの `from`・名前・ID は正しいレコードから取らねばならない。
   */
  slot?: SessionRecordSlot;
}

/**
 * Resolve `target` against the reachable peers and deliver `message`.
 *
 * Every failure is a described outcome rather than a thrown error: the
 * caller renders all of them to a model, and each one has a different
 * next step (turn the feature on, fix the name, add a ref, retry).
 *
 * 日本語
 * 到達可能なピアに対して `target` を解決し、`message` を配送する。
 *
 * すべての失敗は例外ではなく説明付きの結果として返す。呼び出し側はそれらすべてをモデルに
 * 提示し、それぞれ次の一手が異なる（機能を有効にする、名前を直す、ref を付ける、再試行する）。
 */
// 【補足】処理の流れ:
//   1. 自分のレコードを読む。受信箱が無ければ 'disabled'
//   2. ピア一覧を取得し、自分と同じセッション ID のもの（別プロセスで resume した分身）を除外
//   3. 宛先名を解決: 該当なし → 'self' か 'not-found'（候補付き）、複数 → 'ambiguous'
//   4. 自分の受信箱上のピアなら最新レコードで本当に自分でないか再確認
//   5. 空メッセージは 'failed'
//   6. フレームを作り、ペーサーでトークンを予約（不可なら 'failed'）
//   7. 台帳に記録してから sendPeerFrame() で書き込む。確実に未書き込みの失敗なら予約と台帳を取り消す
// 呼び出し元: packages/core/src/tools/send-message.ts。
export async function sendToPeer(
  options: SendToPeerOptions,
): Promise<PeerSendOutcome> {
  const own = await readOwnSessionRecord(options.slot);
  const self = own === null ? null : toPeerSessionInfo(own);
  if (!self) return { kind: 'disabled' };

  const directory = await listMessageablePeers();
  // Exclude every incarnation of this session — `qwen --resume <id>` from
  // a second pane runs the same session id under another process,
  // differently named when resumed from another directory. The receiver's
  // gate accepts a frame pinned to its own id, so such a twin would
  // deliver a message right back to this session while the ledger reads
  // delivered.
  //
  // By session id alone. The reply address used to join the test as a
  // proxy for the same thing, and stopped being one when a process could
  // host several sessions: they share one inbox, so excluding by address
  // would hide every sibling of the sending session from it.
  //
  // 日本語
  // このセッションのあらゆる化身を除外する。別ペインから `qwen --resume <id>` を実行すると、
  // 同じセッション ID が別プロセスで動き、別ディレクトリから再開すれば名前も異なる。受信側の
  // ゲートは自分の ID に紐付いたフレームを受け入れるので、そうした分身があるとメッセージが
  // このセッションに戻ってきて、台帳上は delivered と表示されてしまう。
  //
  // 判定はセッション ID だけで行う。以前は同じことの代理として返信アドレスも判定に使っていたが、
  // 1 プロセスが複数セッションをホストできるようになって代理にならなくなった。それらは
  // 1 つの受信箱を共有するので、アドレスで除外すると送信元セッションの兄弟がすべて見えなくなる。
  const peers = directory.filter((peer) => peer.sessionId !== self.sessionId);
  const resolved = resolvePeerTarget(peers, options.target);

  if (resolved.kind === 'none') {
    // A session can find its own name — or a twin's — in list_agents;
    // addressing it is a mistake worth naming, not a silent "no such
    // session".
    // セッションは list_agents で自分自身（や分身）の名前を見つけることがある。それを宛先にするのは
    // 名指しすべき誤りであり、黙って「そのようなセッションはない」と返すべきではない。
    const incarnations = [
      self,
      ...directory.filter((peer) => peer.sessionId === self.sessionId),
    ];
    if (resolvePeerTarget(incarnations, options.target).kind !== 'none') {
      return { kind: 'self', name: self.name };
    }
    return {
      kind: 'not-found',
      suggestions: suggestPeerNames(
        peers,
        options.target,
        undefined,
        options.isReserved,
      ),
    };
  }
  if (resolved.kind === 'ambiguous') {
    return {
      kind: 'ambiguous',
      // Round-trip every address before printing it. `name [ref]` is the
      // form the caller is told to retry with, but two sessions can share
      // both — one name over a 6-hex ref collision — and then this list
      // prints one string twice and the retry it advises resolves straight
      // back to this branch. `advertisablePeerAddress` is the same
      // uniqueness check `list_agents` prints through, so an entry that
      // survives it is an address the retry can actually use.
      //
      // 日本語
      // 表示する前に各アドレスを往復検証する。`name [ref]` は呼び出し側が再試行に使うよう
      // 案内される形式だが、2 つのセッションが両方を共有することがある（同名で 6 桁 16 進の
      // ref が衝突）。そうなるとこの一覧は同じ文字列を 2 回表示し、案内した再試行はこの分岐に
      // 戻ってくる。`advertisablePeerAddress` は `list_agents` の表示と同じ一意性チェックなので、
      // それを通ったエントリは再試行で実際に使えるアドレスである。
      matches: resolved.matches.map((peer) => {
        const address = advertisablePeerAddress(
          peer,
          peers,
          options.isReserved,
        );
        return address === undefined
          ? `${peer.name} [${peer.ref}] in ${peer.cwd} — no address reaches ` +
              `this one while its twin is running`
          : `${address} in ${peer.cwd}`;
      }),
    };
  }

  const peer = resolved.peer;
  // This session's own record can be patched — a /clear re-id, or the
  // re-assert a misaddressed inbound frame triggers — between the two
  // reads above, and the stale id filter then keeps it under its new
  // id. The reply address does not move on a re-id, so a peer on this
  // session's own inbox is checked against a fresh read before it is
  // believed to be a sibling.
  //
  // 日本語
  // このセッション自身のレコードは、上の 2 回の読み取りの間に更新されうる（/clear による ID 変更や、
  // 宛先違いの受信フレームが引き起こす再登録）。そのとき古い ID によるフィルタは、新 ID の自分を
  // 残してしまう。返信アドレスは ID 変更では変わらないので、自分の受信箱上にいるピアは、
  // 兄弟セッションだと信じる前に最新の読み取りで確認する。
  if (peer.ipcPath === self.ipcPath) {
    const fresh = await readOwnSessionRecord(options.slot);
    if (fresh !== null && fresh.sessionId === peer.sessionId) {
      return { kind: 'self', name: self.name };
    }
  }
  // The address the ledger remembers is the one list_agents would print:
  // a receipt that names an address which re-resolves ambiguous — or that
  // the listing never showed — sends the model in circles.
  //
  // When no advertisable form exists, the caller's own target is the one
  // address known to reach this peer: `resolved.kind === 'one'` says it
  // just resolved here uniquely, and a reserved target would have been
  // routed in-process before reaching this function. A synthesized
  // `[ref]` had neither guarantee — it is exactly the form
  // `advertisablePeerAddress` may have just rejected.
  //
  // 日本語
  // 台帳が覚えるアドレスは list_agents が表示するのと同じもの。再解決すると曖昧になるアドレスや、
  // 一覧に一度も出なかったアドレスを受領通知が示すと、モデルが堂々巡りになる。
  //
  // 公開可能な形式が無いときは、呼び出し側自身の target がこのピアに届くと分かっている唯一の
  // アドレス。`resolved.kind === 'one'` はそれがここで一意に解決したことを示し、予約済みの
  // target ならこの関数に来る前にプロセス内へルーティングされている。合成した `[ref]` には
  // どちらの保証もなく、まさに `advertisablePeerAddress` が直前に却下したかもしれない形式である。
  const address =
    advertisablePeerAddress(peer, peers, options.isReserved) ??
    options.target.trim();
  // The wire contract drops frames with empty content silently, and no
  // receipt can ever follow; reporting such a write as sent would strand
  // the ledger entry pending and tell the model not to re-send.
  // ワイヤー規約は空の content を持つフレームを黙って捨て、受領通知も決して返らない。
  // そうした書き込みを送信済みと報告すると、台帳エントリが pending のまま取り残され、
  // モデルに「再送するな」と伝えてしまう。
  if (options.message.length === 0) {
    return {
      kind: 'failed',
      peer,
      address,
      reason:
        'the message is empty — there is nothing to deliver. Say what to send.',
    };
  }
  // Refused here rather than dropped there. The receiver would turn this
  // message away, and the only thing writing it anyway buys is a wasted
  // connection and an answer that arrives too late for a model already
  // composing the next one. Failing now puts the reason where the caller
  // will read it: batch, or wait.
  //
  // 日本語
  // 受信側で破棄させるのではなく、ここで断る。受信側はこのメッセージを追い返すので、それでも
  // 書き込んで得られるのは無駄な接続と、次のメッセージをすでに作っているモデルには遅すぎる応答だけ。
  // 今失敗させれば、呼び出し側が読む場所に理由（まとめるか、待つか）を置ける。
  const frame = buildUserFrame({
    content: options.message,
    from: self.ipcPath,
    // Our own inbox token, so the receiver's receipts authenticate back.
    // 自分の受信箱のトークン。受信側からの受領通知がこちらで認証されるようにする。
    ...(self.ipcToken !== undefined ? { replyToken: self.ipcToken } : {}),
    fromName: self.name,
    // Pin the frame to the session the name resolved to. The address is
    // keyed by PID, and PIDs get reused: if that session has since been
    // replaced by another one at the same path, the receiver sees the
    // mismatch and refuses rather than acting on a message meant for its
    // predecessor.
    //
    // 日本語
    // 名前が解決されたセッションにフレームを紐付ける。アドレスは PID をキーにしており、PID は
    // 再利用される。そのセッションが同じパスの別セッションに置き換わっていれば、受信側が
    // 不一致に気づき、前任者宛てのメッセージに基づいて動く代わりに拒否する。
    toSessionId: peer.sessionId,
    ...(options.approvalMode !== null
      ? { fromMode: senderModeClass(options.approvalMode) }
      : {}),
  });
  const reservation = reservePacerToken(
    peer.ipcPath,
    options.message,
    frame.msgId,
  );
  if (!reservation.ok) {
    return {
      kind: 'failed',
      peer,
      address,
      reason: reservation.repeat
        ? `that exact message went to that inbox within the last ${PEER_ADMISSION_LIMITS.dedupWindowMs / 1000} seconds, and it ` +
          'turns away a repeat before anyone reads it, so this one was not sent. ' +
          'Say something different, or wait for a reply rather than re-sending.'
        : reservation.sentInBurst === 0
          ? 'that session inbox is still over its rate limit, so this message was not sent. Wait a little before sending more.'
          : `too many messages to that session just now: ${reservation.sentInBurst} were sent ` +
            `in the last ${PEER_BURST_WINDOW_MS / 1000} seconds and more would be dropped by its rate limit, so this one was ` +
            'not sent. Batch what remains into one message, or wait a little before sending more.',
    };
  }

  // Tracked before the write, not after: a receiver whose loop is stalled
  // accepts the connection and lets the bytes sit in the kernel buffer,
  // so a send can time out here and still be read — and receipted — once
  // it resumes. Only a failure that proves the frame never arrived
  // forgets it again.
  //
  // 日本語
  // 書き込み後ではなく書き込み前に記録する。ループが停滞した受信側は接続を受け付けたまま
  // バイトをカーネルバッファに置いておくので、ここではタイムアウトしても、再開後に読まれて
  // 受領通知が返ることがある。フレームが届かなかったと証明できる失敗の場合だけ、記録を消す。
  trackSent(frame.msgId, {
    address,
    ipcPath: peer.ipcPath,
    sentAt: pacerWallNow(),
    state: 'pending',
  });
  try {
    await sendPeerFrame(peer.ipcPath, frame, {
      ...(peer.ipcToken !== undefined ? { authToken: peer.ipcToken } : {}),
    });
    return { kind: 'sent', peer, address };
  } catch (error) {
    const definitelyUnwritten =
      error instanceof PeerSendError &&
      NEVER_WRITTEN_SEND_CODES.has(error.code);
    if (definitelyUnwritten) {
      reservation.refund();
      sentMessages.delete(canonicalizeMsgId(frame.msgId));
    }
    return {
      kind: 'failed',
      peer,
      address,
      reason: describeSendFailure(error),
    };
  }
}

/**
 * Turn an errno into something a model can act on.
 *
 * The distinction that matters: a stale address means "re-discover", a
 * busy pipe means "retry the same address". Collapsing both into "send
 * failed" makes the model guess.
 *
 * 日本語
 * errno を、モデルが行動に移せる文に変換する。
 *
 * 重要な区別: 古いアドレスなら「再探索せよ」、ビジーなパイプなら「同じアドレスで再試行せよ」。
 * 両方を「送信失敗」にまとめると、モデルは推測するしかなくなる。
 */
// 【補足】ENOENT（ソケットファイルが無い）/ ECONNREFUSED（待ち受けプロセスがいない）は相手の終了、
// EAGAIN / EBUSY は一時的な混雑、ETIMEDOUT は uds-client.ts の SEND_TIMEOUT_MS（5 秒）超過。
export function describeSendFailure(error: unknown): string {
  if (error instanceof PeerSendError) {
    switch (error.code) {
      case 'ENOENT':
      case 'ECONNREFUSED':
        return 'that session just exited — its address is stale. List the agents again to see who is reachable now.';
      case 'EAGAIN':
      case 'EBUSY':
        return 'the session is alive but momentarily busy. Retry the same name shortly.';
      case 'ETIMEDOUT':
        return 'the session accepted the connection but had not read the message after 5 seconds. It may still read it once it is free, so do not assume it was lost or resend the same message; wait for a delivery receipt, then tell that session user if none arrives.';
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}
