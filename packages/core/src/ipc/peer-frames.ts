/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The wire contract between two Qwen Code sessions on one machine.
 *
 * One frame per line of JSON (NDJSON) over a UNIX domain socket. Newline
 * framing is chosen over a length prefix because it stays debuggable: a
 * frame can be delivered by hand with
 *
 *     echo '{"msgV":1,"type":"user","message":{"role":"user","content":"hi"}}' \
 *       | socat - UNIX-CONNECT:/run/user/1000/qwen-socks/1234.sock
 *
 * Every field is validated on arrival. A frame comes from another process
 * and is therefore untrusted input, even though that process is very
 * likely the same user's own session.
 *
 * 日本語
 * 同一マシン上の 2 つの Qwen Code セッション間の通信規約（ワイヤーフォーマット）。
 *
 * UNIX ドメインソケット上で、1 行 1 フレームの JSON（NDJSON）を送る。長さプレフィックス方式
 * ではなく改行区切りを選んだのは、デバッグしやすいから。上記のように echo と socat で
 * 手動でフレームを届けることもできる。
 *
 * 到着したフィールドはすべて検証する。フレームは別プロセスから来るので、
 * たとえ相手がほぼ確実に同じユーザー自身のセッションであっても、信頼できない入力として扱う。
 */

// 【補足】このファイルの役割: セッション間メッセージング（peer messaging）のフレーム型定義と、
// その解析（parsePeerFrame / parsePeerAuthLine）・生成（buildUserFrame / buildDeliveryStatusFrame /
// buildAuthLine）・NDJSON 化（encodePeerFrame）を担う純粋関数群。
// - 送信側: packages/core/src/ipc/peer-send.ts（buildUserFrame）と
//   packages/core/src/ipc/uds-client.ts（buildAuthLine / buildDeliveryStatusFrame）から使われる。
// - 受信側: packages/core/src/ipc/uds-inbox.ts が 1 行ごとに parsePeerAuthLine / parsePeerFrame を呼ぶ。
// フレームは大きく 2 種類: 'user'（相手のモデルへ届けるメッセージ本体）と
// 'control'（配送結果の通知 = delivery receipt）。Java でいえば DTO + 手書きのバリデータに相当する。

import { randomUUID } from 'node:crypto';
import type { PeerDropReason } from './peer-admission.js';

/** Bumped only for a breaking change to the frame shape. （フレーム形状に破壊的変更があったときだけ上げる。） */
// 【補足】受信側は msgV がこの値より大きいフレームを「新しすぎて理解できない」として黙って捨てる
// （parsePeerFrame 参照）。小さい値は後方互換として受け入れる。
export const PEER_FRAME_VERSION = 1;

/**
 * Most ids one `dropped` receipt may list beyond the one it is addressed
 * for.
 *
 * A receipt that folds a burst has to name what it stands for, but the
 * list is written by the receiver from ids a *sender* chose, so it needs a
 * ceiling like every other peer-supplied array. A sender that lost more
 * than this many in one batch learns the count from its own ledger.
 *
 * 日本語
 * 1 通の `dropped` 受領通知（receipt）が、宛先となる 1 件以外に列挙できる ID の最大数。
 *
 * まとめて破棄したバースト（burst）を 1 通の受領通知に畳むなら、何を代表しているかを
 * 列挙する必要がある。しかしこのリストは受信側が書くとはいえ、中身の ID は「送信側」が
 * 選んだものなので、他のピア由来の配列と同様に上限が必要。1 回でこれを超える数を失った
 * 送信側は、自分の台帳（ledger）から件数を知ることになる。
 */
export const MAX_DROPPED_MSG_IDS = 256;

/**
 * Longest single line accepted before the connection is dropped.
 *
 * Without a cap, a peer that never sends a newline would grow the receive
 * buffer until this process dies — a one-line denial of service against a
 * session that merely agreed to listen.
 *
 * Measured in UTF-16 code units, not bytes, because both sides compare it
 * against a decoded JS string; re-encoding every chunk just to count bytes
 * would cost more than the precision is worth. A line made entirely of
 * astral characters can therefore hold up to four times this many bytes —
 * still bounded, which is the only property the cap has to guarantee.
 *
 * 日本語
 * 接続を切断する前に受け付ける 1 行の最大長。
 *
 * 上限がないと、改行を一切送らないピアが受信バッファを際限なく膨らませ、このプロセスを
 * 落とせてしまう。単に「待ち受けに同意しただけ」のセッションに対する、1 行だけの
 * サービス拒否（DoS）攻撃になる。
 *
 * 単位はバイトではなく UTF-16 コードユニット。両側ともデコード済みの JS 文字列と比較する
 * ためで、バイト数を数えるためだけに毎回再エンコードするのは精度に見合わない。
 * したがってアストラル文字（サロゲートペアになる文字）だけで構成された行は、この値の
 * 最大 4 倍のバイト数になりうるが、それでも有界であり、上限が保証すべき性質はそれだけ。
 */
// 【補足】uds-inbox.ts（受信バッファ）と uds-client.ts（送信前のサイズチェック）の両方で参照される。
export const MAX_FRAME_BYTES = 1024 * 1024;

/** How a delivered message competes with whatever the user is typing. （配送されたメッセージが、ユーザーの入力中の内容とどう競合するか。） */
// 【補足】'now' は現在のターンに割り込む、'next' は次のターンまで待つ（parsePeerFrame では
// 'now' 以外はすべて 'next' に丸める）。TypeScript の文字列リテラルのユニオン型で、Java の enum に近い。
export type PeerMessagePriority = 'now' | 'next';

/** Terminal states a sent message can reach on the receiving side. （送ったメッセージが受信側で到達しうる終端状態。） */
// 【補足】'held' だけは終端ではなく「人のレビュー待ちで保留中」という中間状態。その後
// 'delivered' / 'denied' / 'expired' のいずれかの受領通知が続く。
export type PeerDeliveryStatus =
  | 'held'
  /** A person reviewed the message and declined it. （人がメッセージを確認し、拒否した。） */
  | 'denied'
  /**
   * The receiving session's policy turns peer messages away, so no
   * person ever saw this one. Distinct from `denied`, which is a
   * decision: a sender that is refused should stop rather than wait for
   * a review that will not happen.
   *
   * 日本語
   * 受信セッションのポリシーがピアメッセージを受け付けないため、誰の目にも触れなかった。
   * 「判断」である `denied` とは区別する。拒絶（refused）された送信側は、
   * 起こりえないレビューを待たずに送信をやめるべきだから。
   */
  | 'refused'
  | 'expired'
  | 'delivered'
  /**
   * The frame named a session id the receiver does not hold: the sender's
   * directory was stale (the address changed hands, or the peer ran
   * /clear). Distinct from `denied` — nobody decided anything.
   *
   * 日本語
   * フレームが指定したセッション ID を受信側が持っていない。送信側のディレクトリ情報が
   * 古かった（アドレスが別セッションの手に渡った、または相手が /clear を実行した）。
   * `denied` とは別物で、誰も何も判断していない。
   */
  | 'misaddressed'
  /**
   * The receiver's inbox turned the message away before any policy or
   * person saw it: the sender outran its rate limit, repeated its
   * previous message, or the inbox had no room to queue it. `dropReason`
   * says which, and one receipt may stand for several messages — the
   * rest are named in `droppedMsgIds`.
   *
   * Distinct from `refused`, which is a standing policy, and from
   * `expired`, which is a decision that never came: this one says the
   * message never entered the queue at all and re-sending it now would
   * meet the same wall.
   *
   * 日本語
   * ポリシーや人が見る前に、受信側の受信箱（inbox）がメッセージを追い返した。
   * 送信側がレート制限を超えた、直前のメッセージを繰り返した、またはキューに空きがなかった、
   * のいずれか。どれかは `dropReason` が示し、1 通の受領通知が複数メッセージを代表することがある
   * （残りは `droppedMsgIds` に列挙される）。
   *
   * 恒常的なポリシーである `refused` とも、判断が来なかった `expired` とも異なる。
   * これは「メッセージがそもそもキューに入らなかった」ことを示し、今すぐ再送しても同じ壁に当たる。
   */
  | 'dropped';

// 【補足】'user' フレーム: 相手セッションのモデルに届けたいメッセージ本体。
// peer-send.ts の sendToPeer() が buildUserFrame で組み立て、uds-inbox.ts が受け取る。
// `?:` はオプショナルプロパティ（Java でいえば null 許容フィールド。ただし「キー自体が存在しない」状態を表す）。
export interface PeerUserFrame {
  msgV: number;
  msgId: string;
  type: 'user';
  /** Reply address: the sender's own socket path, or absent if it has none. （返信先アドレス: 送信者自身のソケットパス。持たない場合は省略。） */
  from?: string;
  /**
   * Auth token for the sender's own inbox at `from`, so the receiver can
   * authenticate its delivery receipts. Carried in the frame rather than
   * looked up from the registry per receipt: a peer this session accepted
   * a message from could read the token from the sender's 0600 record
   * anyway, so nothing new is exposed. Untrusted like every field here —
   * a wrong value just makes the best-effort receipt bounce.
   *
   * 日本語
   * `from` にある送信者自身の受信箱用の認証トークン。受信側が配送受領通知を送る際の認証に使う。
   * 受領通知のたびにレジストリから引くのではなくフレームに載せている。このセッションが
   * メッセージを受け入れたピアなら、どのみち送信者の 0600（所有者のみ読み書き可）の
   * レコードからトークンを読めるので、新たに露出するものはない。他のフィールド同様に
   * 信頼できない値であり、誤った値ならベストエフォートの受領通知が弾かれるだけ。
   */
  replyToken?: string;
  /** Sender's display name, for the envelope shown to the model. （送信者の表示名。モデルに見せるエンベロープ（封筒）用。） */
  fromName?: string;
  /**
   * The sender's approval-mode class at send time, used for mode parity on
   * the receiving side. Absent means "asserts nothing", which the gate
   * treats as the cautious case rather than as a match.
   *
   * 日本語
   * 送信時点での送信者の承認モード区分。受信側でのモード整合性（mode parity）判定に使う。
   * 省略は「何も主張しない」を意味し、ゲート（inbound-gate.ts）は一致とはみなさず
   * 慎重な側のケースとして扱う。
   */
  // 【補足】'bypass' は YOLO 等ツール承認を省略するモード、'prompting' は確認を求めるモード
  // （peer-send.ts の senderModeClass() が ApprovalMode から算出）。
  fromMode?: 'bypass' | 'prompting';
  /**
   * Session id of the intended recipient. The address a sender dials is
   * keyed by PID, and PIDs get reused, so a receiver whose session id
   * differs refuses the frame: it was written for whoever held this
   * address when the sender last looked, not for the session holding it
   * now. Absent means the sender did not say, which older senders don't.
   *
   * 日本語
   * 意図した受信者のセッション ID。送信側が接続するアドレスは PID をキーにしており、
   * PID は再利用されるので、セッション ID が異なる受信側はフレームを拒否する
   * （送信側が最後に確認した時点でそのアドレスを持っていた相手宛てであり、今の保持者宛てではない）。
   * 省略は送信側が指定しなかったことを意味する（古い送信側は指定しない）。
   */
  toSessionId?: string;
  priority: PeerMessagePriority;
  message: { role: 'user'; content: string };
}

// 【補足】'control' フレーム: 受信側から送信側へ返す配送状況の受領通知（delivery receipt）。
// uds-client.ts の sendDeliveryStatus() が buildDeliveryStatusFrame で組み立てて送る。
export interface PeerControlFrame {
  msgV: number;
  msgId: string;
  type: 'control';
  action: 'delivery_status';
  status: PeerDeliveryStatus;
  /** `msgId` of the message this reports on. （この通知が報告対象とするメッセージの `msgId`。） */
  origMsgId: string;
  from?: string;
  reason?: string;
  /** Which wall the message met. Only meaningful with `status: 'dropped'`. （メッセージがどの壁に当たったか。`status: 'dropped'` のときのみ意味を持つ。） */
  dropReason?: PeerDropReason;
  /**
   * Further messages this receipt settles, beyond `origMsgId`. A burst of
   * drops from one sender is answered with one receipt rather than one
   * each, so the sender can move every message it lost to a terminal
   * state from a single frame. Only meaningful with `status: 'dropped'`.
   *
   * 日本語
   * `origMsgId` 以外にこの受領通知が決着させる追加のメッセージ。1 送信者からの破棄が
   * まとまって起きたときは 1 件ずつではなく 1 通の受領通知で応答し、送信側は失った全メッセージを
   * 1 フレームで終端状態へ移せる。`status: 'dropped'` のときのみ意味を持つ。
   */
  droppedMsgIds?: string[];
}

// 【補足】判別可能なユニオン型（discriminated union）。`type` フィールドの値で
// どちらのインターフェースかを TypeScript が絞り込める（Java の sealed interface + instanceof に近い）。
export type PeerFrame = PeerUserFrame | PeerControlFrame;

/**
 * Accepted shape of a `msgId` on the wire.
 *
 * An id is also the handle the user types into `/peers` to decide a held
 * message: `/peers` tokenizes input on whitespace and prints dash-stripped
 * handles, so an id with whitespace has no typable handle and an id that
 * dash-strips to nothing renders an empty one. Either defeats per-message
 * review — with a benign-plus-malicious pair, the user who wants the
 * benign message is forced into `accept all`, releasing the malicious one
 * unreviewed. An id that canonicalizes to `all` is refused for the same
 * reason: it aliases the bulk keyword, so it could never be decided
 * individually — acting on its displayed handle would decide every held
 * message instead. `buildUserFrame` emits `randomUUID`, which always
 * passes.
 *
 * 日本語
 * ワイヤー上で受け付ける `msgId` の形式。
 *
 * ID は、保留中メッセージを判断する際にユーザーが `/peers` に入力するハンドルでもある。
 * `/peers` は入力を空白で区切り、ダッシュを除いたハンドルを表示するので、空白を含む ID は
 * 入力可能なハンドルを持てず、ダッシュを除くと空になる ID は空のハンドルとして表示される。
 * どちらもメッセージ単位のレビューを無効化してしまう。無害なものと悪意あるものが並んだとき、
 * 無害な方だけ受け入れたいユーザーが `accept all` を強いられ、悪意ある方までレビューなしで
 * 通してしまう。正規化すると `all` になる ID も同じ理由で拒否する。一括キーワードと
 * 区別できず、個別に判断できない（表示されたハンドルで操作すると全保留メッセージに作用してしまう）。
 * `buildUserFrame` は `randomUUID` を出力するので常に通る。
 */
// 【補足】先頭は英数字、続く 0〜63 文字は英数字・アンダースコア・ハイフン（最大 64 文字）。
const MSG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Largest authentication token retained from an untrusted peer frame.
 *
 * A real token is 64 hex characters, and a sender's own inbox refuses a
 * presented token over 256, so a longer one cannot authenticate anything
 * and holding it would let a peer choose how many bytes a waiting receipt
 * pins. It is dropped where the token would be *retained* rather than at
 * the parser: the message itself may be perfectly ordinary, and refusing
 * to deliver it over a field that only routes the answer would lose a
 * message in order to bound a buffer.
 *
 * 日本語
 * 信頼できないピアフレームから保持（retain）する認証トークンの最大長。
 *
 * 本物のトークンは 16 進 64 文字で、送信者自身の受信箱は 256 文字を超えるトークンを拒否する。
 * よってそれより長いものは何も認証できず、保持すれば待機中の受領通知が抱えるバイト数をピアが
 * 決められてしまう。破棄はパーサーではなく「保持する箇所」で行う。メッセージ自体はごく普通の
 * ものかもしれず、返信の経路にしか使わないフィールドのせいで配送を拒むと、バッファを有界に
 * するためにメッセージを失うことになるから。
 */
export const MAX_RETAINED_REPLY_TOKEN_CHARS = 256;

/**
 * The one handle form every id comparison and display uses: dashes
 * stripped, case folded. `/peers` resolution prints and matches handles in
 * this form, so the gate's duplicate guard must compare ids in it too —
 * two ids that canonicalize alike would otherwise both park while showing
 * the identical handle, undecidable individually.
 *
 * 日本語
 * あらゆる ID 比較と表示で使う唯一のハンドル形式（ダッシュ除去・小文字化）。
 * `/peers` の解決処理はこの形式でハンドルを表示・照合するので、ゲートの重複ガードも
 * この形式で比較しなければならない。そうしないと、正規化後に同じになる 2 つの ID が
 * 両方とも保留され、同一ハンドルで表示されて個別に判断できなくなる。
 */
// 【補足】例: 'AB-cd-12' → 'abcd12'。
export function canonicalizeMsgId(msgId: string): string {
  return msgId.replace(/-/g, '').toLowerCase();
}

// 【補足】型ガード（戻り値型 `value is ...`）。true を返した後は呼び出し側で value が
// その型に絞り込まれる。JSON.parse の結果（unknown 型）を安全に扱うための入口チェック。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * True for an id that could name a real message on this wire — the same
 * test the frame's own `msgId` passes, applied to the ids a `dropped`
 * receipt folds in. One definition, so a form the parser would refuse at
 * the top of a frame cannot arrive inside one.
 *
 * 日本語
 * このワイヤー上で実在のメッセージを指しうる ID なら true。フレーム自身の `msgId` が通るのと
 * 同じ判定を、`dropped` 受領通知が畳み込む ID にも適用する。定義を 1 つにすることで、
 * パーサーがフレームのトップレベルで拒否する形式が、フレームの内側から入り込むことを防ぐ。
 */
function isAddressableMsgId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    MSG_ID_RE.test(value) &&
    canonicalizeMsgId(value) !== 'all'
  );
}

/** The `dropReason` on a control frame, or undefined for anything else. （control フレームの `dropReason`。それ以外の値なら undefined。） */
function optionalDropReason(value: unknown): PeerDropReason | undefined {
  return value === 'rate-limited' ||
    value === 'duplicate' ||
    value === 'queue-full'
    ? value
    : undefined;
}

/**
 * The ids a `dropped` receipt folds in: well-formed ones only, capped.
 *
 * Written by the receiver but drawn from what senders put on the wire, so
 * it is checked here like every other array that crosses a process
 * boundary. A malformed entry is skipped rather than failing the frame —
 * the receipt still settles every id it got right.
 *
 * 日本語
 * `dropped` 受領通知が畳み込む ID 群。整形式のものだけを、上限付きで返す。
 *
 * 書くのは受信側だが中身は送信側がワイヤーに載せたものなので、プロセス境界を越える
 * 他の配列と同様にここで検査する。不正な要素はフレーム全体を失敗にせずスキップする
 * （正しく書けた ID はすべて決着させられる）。
 */
function parseDroppedMsgIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter(isAddressableMsgId).slice(0, MAX_DROPPED_MSG_IDS);
  return ids.length > 0 ? ids : undefined;
}

/**
 * Parse one line into a frame, or return null.
 *
 * Unknown `type` values and unknown-but-higher `msgV` values return null
 * rather than throwing: a newer peer is expected to be unintelligible, and
 * that is not an error condition worth surfacing to the user.
 *
 * 日本語
 * 1 行をフレームに解析する。解析できなければ null を返す。
 *
 * 未知の `type` や、未知でより大きい `msgV` は例外を投げずに null を返す。新しいピアの
 * フレームが理解できないのは想定内であり、ユーザーに見せるべきエラー状態ではない。
 */
// 【補足】uds-inbox.ts の接続ハンドラが 1 行受信するごとに呼ぶ。処理の流れ:
//   1. JSON としてパースできない／オブジェクトでない → null
//   2. msgV が数値でない、または自分より新しい → null
//   3. msgId が許容形式でない → null
//   4. type === 'user' なら message.role/content を検証して PeerUserFrame を作る
//   5. type === 'control' なら action/status/origMsgId を検証して PeerControlFrame を作る
//   6. それ以外の type → null
// 返すオブジェクトは入力を流用せず、必要なフィールドだけを詰め直して作る（余計なキーを持ち込まない）。
export function parsePeerFrame(line: string): PeerFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const msgV = parsed['msgV'];
  if (typeof msgV !== 'number' || msgV > PEER_FRAME_VERSION) return null;

  // `all` is reserved at the wire boundary: `/peers` intercepts the bulk
  // keyword before it ever resolves an id.
  // `all` はワイヤー境界で予約済み: `/peers` は ID を解決する前に一括キーワードとして横取りする。
  const msgId = parsed['msgId'];
  if (!isAddressableMsgId(msgId)) return null;

  if (parsed['type'] === 'user') {
    const message = parsed['message'];
    if (!isRecord(message)) return null;
    if (message['role'] !== 'user') return null;
    const content = message['content'];
    if (typeof content !== 'string' || content.length === 0) return null;

    const priority = parsed['priority'];
    const fromMode = parsed['fromMode'];
    const toSessionId = optionalString(parsed['toSessionId']);
    const replyToken = optionalString(parsed['replyToken']);
    // 【補足】`...(cond ? { key } : {})` は「条件を満たすときだけプロパティを追加する」
    // スプレッド構文のイディオム。replyToken / fromMode / toSessionId では値が無いときにキー自体を作らない
    // （from / fromName は optionalString の結果をそのまま入れるので undefined のキーが残りうる）。
    // priority は 'now' 以外なら安全側の 'next' に丸める。
    return {
      msgV,
      msgId,
      type: 'user',
      from: optionalString(parsed['from']),
      ...(replyToken !== undefined ? { replyToken } : {}),
      fromName: optionalString(parsed['fromName']),
      ...(fromMode === 'bypass' || fromMode === 'prompting'
        ? { fromMode }
        : {}),
      ...(toSessionId !== undefined ? { toSessionId } : {}),
      priority: priority === 'now' ? 'now' : 'next',
      message: { role: 'user', content },
    };
  }

  if (parsed['type'] === 'control') {
    if (parsed['action'] !== 'delivery_status') return null;
    const status = parsed['status'];
    if (
      status !== 'held' &&
      status !== 'denied' &&
      status !== 'refused' &&
      status !== 'expired' &&
      status !== 'delivered' &&
      status !== 'misaddressed' &&
      status !== 'dropped'
    ) {
      return null;
    }
    const origMsgId = parsed['origMsgId'];
    if (typeof origMsgId !== 'string' || origMsgId.length === 0) return null;

    // Only a drop carries these. Reading them off any other status would
    // let a peer attach a list of ids to, say, a `delivered` receipt and
    // settle messages the receipt says nothing about.
    //
    // 日本語
    // これらを持つのは drop だけ。他の status から読み取ると、ピアがたとえば `delivered`
    // 受領通知に ID リストを付け、その通知が何も言っていないメッセージまで決着させられてしまう。
    const dropReason =
      status === 'dropped'
        ? optionalDropReason(parsed['dropReason'])
        : undefined;
    const droppedMsgIds =
      status === 'dropped'
        ? parseDroppedMsgIds(parsed['droppedMsgIds'])
        : undefined;

    return {
      msgV,
      msgId,
      type: 'control',
      action: 'delivery_status',
      status,
      origMsgId,
      from: optionalString(parsed['from']),
      reason: optionalString(parsed['reason']),
      ...(dropReason !== undefined ? { dropReason } : {}),
      ...(droppedMsgIds !== undefined ? { droppedMsgIds } : {}),
    };
  }

  return null;
}

/** Serialize a frame as one NDJSON line, terminator included. （フレームを NDJSON の 1 行に直列化する。末尾の改行を含む。） */
// 【補足】uds-client.ts の sendPeerFrame() から呼ばれる。JSON.stringify は文字列中の改行を
// \n にエスケープするので、出力される実改行は末尾の 1 つだけになり、行区切りが崩れない。
export function encodePeerFrame(frame: PeerFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

// 【補足】buildUserFrame の引数。msgV / msgId / type は自動で埋めるので呼び出し側は指定しない。
export interface BuildUserFrameFields {
  content: string;
  from?: string;
  replyToken?: string;
  fromName?: string;
  fromMode?: 'bypass' | 'prompting';
  toSessionId?: string;
  priority?: PeerMessagePriority;
}

// 【補足】送信用の 'user' フレームを組み立てる。msgId は毎回新しい UUID（MSG_ID_RE を必ず満たす）。
// priority 未指定時は 'next'（`??` は null/undefined のときだけ右辺を使う Null 合体演算子）。
// 呼び出し元: packages/core/src/ipc/peer-send.ts の sendToPeer()。
export function buildUserFrame(fields: BuildUserFrameFields): PeerUserFrame {
  return {
    msgV: PEER_FRAME_VERSION,
    msgId: randomUUID(),
    type: 'user',
    ...(fields.from !== undefined ? { from: fields.from } : {}),
    ...(fields.replyToken !== undefined
      ? { replyToken: fields.replyToken }
      : {}),
    ...(fields.fromName !== undefined ? { fromName: fields.fromName } : {}),
    ...(fields.fromMode !== undefined ? { fromMode: fields.fromMode } : {}),
    ...(fields.toSessionId !== undefined
      ? { toSessionId: fields.toSessionId }
      : {}),
    priority: fields.priority ?? 'next',
    message: { role: 'user', content: fields.content },
  };
}

/**
 * Human-readable explanation of a delivery status, sent back to the peer
 * so the sending model can tell "parked for review" apart from "delivered
 * and ignored" — a distinction it cannot otherwise observe.
 *
 * 日本語
 * 配送状況の人間向け説明文。ピアに送り返され、送信側モデルが「レビュー待ちで保留中」と
 * 「配送されたが無視された」を区別できるようにする（そうしなければ観測できない違い）。
 */
// 【補足】戻り値の英文は相手モデルが読むプロンプトの一部になる（control フレームの reason）。
// default 節の `const exhaustive: never = status` は網羅性チェック: ユニオン型に新しい値を
// 追加して case を書き忘れると、ここでコンパイルエラーになる。
export function describeDeliveryStatus(status: PeerDeliveryStatus): string {
  switch (status) {
    case 'held':
      return 'Your message is held for the recipient user to review before it reaches their Qwen Code session.';
    case 'denied':
      return 'The recipient declined your message; it was not delivered.';
    case 'refused':
      return "The recipient session does not accept messages from other sessions, so nobody saw this one. Don't re-send it; reach that session's user another way.";
    case 'expired':
      return 'Your held message expired without a decision and was not delivered.';
    case 'delivered':
      return 'Your message was released to the recipient session.';
    case 'misaddressed':
      return 'That address now belongs to a different session than the one you addressed; it was not delivered. List the agents again before re-sending.';
    case 'dropped':
      return "Your message was dropped at the recipient's inbox before anyone saw it: sent too fast, a repeat of your previous message, or the inbox queue was full. Treat it as unsent; fold what still matters into one later message rather than re-sending.";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

/**
 * The half-sentence that names which wall a dropped message met.
 *
 * Written to sit inside the sending session's own transcript line, where
 * the surrounding sentence already says the message was dropped — so this
 * is a cause, not a sentence of its own.
 *
 * 日本語
 * 破棄されたメッセージがどの壁に当たったかを示す、文の後半部分。
 *
 * 送信側セッション自身のトランスクリプト行に埋め込まれる前提で書かれており、周囲の文が
 * すでに「破棄された」と述べているので、これは独立した文ではなく原因の説明だけを担う。
 */
// 【補足】呼び出し元: packages/cli/src/ui/AppContainer.tsx（受領通知を履歴に表示する箇所）。
export function describeDropReason(reason: PeerDropReason): string {
  switch (reason) {
    case 'rate-limited':
      return 'you sent faster than that session accepts';
    case 'duplicate':
      return 'it repeated your previous message';
    case 'queue-full':
      return 'its queue of undelivered peer messages was full';
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

/**
 * The connection-level admission line, not a member of {@link PeerFrame}:
 * an inbox that requires a token reads it off the first line of a
 * connection before any frame is parsed, and it never reaches `onFrame`.
 *
 * Shaped like a frame (`msgV` + `type`) so an inbox that does NOT require
 * a token — an older build — sees an unknown `type` in `parsePeerFrame`,
 * skips the line, and reads the frames after it: a sender can therefore
 * always lead with the auth line when it has the peer's token, without
 * knowing which side of the upgrade the peer is on.
 *
 * 日本語
 * 接続レベルの入場（admission）行。{@link PeerFrame} の一種ではない。トークンを要求する
 * 受信箱は、フレームを解析する前に接続の 1 行目からこれを読み取り、`onFrame` には渡さない。
 *
 * フレームと同じ形（`msgV` + `type`）にしてあるので、トークンを要求しない受信箱（古いビルド）は
 * `parsePeerFrame` で未知の `type` として行を読み飛ばし、後続のフレームを読む。よって送信側は
 * 相手のトークンを持っていれば、相手がアップグレード前か後かを知らなくても常に認証行を先頭に送れる。
 */
// 【補足】呼び出し元: uds-client.ts の sendPeerFrame()（authToken 指定時に先頭行として付与）。
export function buildAuthLine(token: string): string {
  return `${JSON.stringify({ msgV: PEER_FRAME_VERSION, type: 'auth', token })}\n`;
}

/** The token an auth line presents, or null if the line is not one. （認証行が提示するトークン。認証行でなければ null。） */
// 【補足】呼び出し元: uds-inbox.ts の接続ハンドラ（1 行目の認証チェック）。トークンの照合自体は
// uds-inbox.ts 側（tokenMatches）で行う。
export function parsePeerAuthLine(line: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const msgV = parsed['msgV'];
  if (typeof msgV !== 'number' || msgV > PEER_FRAME_VERSION) return null;
  if (parsed['type'] !== 'auth') return null;
  const token = parsed['token'];
  return typeof token === 'string' && token.length > 0 ? token : null;
}

// 【補足】配送状況の受領通知（control フレーム）を組み立てる。reason には describeDeliveryStatus の
// 説明文が自動で入る。呼び出し元: uds-client.ts の sendDeliveryStatus()。
export function buildDeliveryStatusFrame(fields: {
  status: PeerDeliveryStatus;
  origMsgId: string;
  from?: string;
  dropReason?: PeerDropReason;
  droppedMsgIds?: string[];
}): PeerControlFrame {
  return {
    msgV: PEER_FRAME_VERSION,
    msgId: randomUUID(),
    type: 'control',
    action: 'delivery_status',
    status: fields.status,
    origMsgId: fields.origMsgId,
    ...(fields.from !== undefined ? { from: fields.from } : {}),
    reason: describeDeliveryStatus(fields.status),
    ...(fields.dropReason !== undefined
      ? { dropReason: fields.dropReason }
      : {}),
    // An empty list is left off rather than sent as `[]`: the field means
    // "these ids too", and there are none.
    // 空リストは `[]` として送らず省略する: このフィールドは「これらの ID も」という意味で、該当がないから。
    ...(fields.droppedMsgIds !== undefined && fields.droppedMsgIds.length > 0
      ? { droppedMsgIds: fields.droppedMsgIds.slice(0, MAX_DROPPED_MSG_IDS) }
      : {}),
  };
}
