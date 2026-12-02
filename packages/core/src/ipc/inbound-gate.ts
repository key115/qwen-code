/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Decides what happens to an inbound peer message before this session's
 * model ever sees it.
 *
 * Four outcomes: **accept** (queue it), **hold** (park it for the user to
 * review, model never sees it), **refuse** (turn it away because policy
 * says so, and tell the sender), **dropped** (never metered in at all —
 * see the admission note below).
 *
 * The explicit `crossSessionInbound` setting wins when set. When it is
 * unset the policy is derived from **approval-mode parity**, which
 * encodes one idea: a message auto-delivers only between sessions of
 * the same review class. Every approval mode falls in one of two
 * classes — `prompting`, where a person still inspects each action, and
 * `bypass`, where some actions can be applied with no one looking — and
 * the sender asserts its class on the frame.
 *
 *   arriving faster than this session takes  → dropped (before policy)
 *   sender is a process this session started → accept
 *   sender presented a controller grant       → accept
 *   receiver mode unknown/unrecognized        → hold  (fail closed)
 *   sender asserts no class                   → hold
 *   sender class equals receiver class        → accept
 *   sender class differs from receiver class  → hold
 *   policy setting unreadable                 → hold  (fail closed)
 *
 * The first two rows are the cases where the transport knows something
 * about the sender. A connection that authenticated with the child token
 * was opened by a script or hook this session itself ran, and whatever it
 * can ask for, the session already chose to run the thing that is asking.
 * A connection that presented a controller grant belongs to a program the
 * user minted a token for by hand and handed it to, to relay their own
 * instructions; parity compares two sessions' review classes, and that is
 * not a session. Parity has nothing to weigh in either case. The explicit
 * setting still wins over both — a user who said `hold` reviews
 * everything, own processes and controllers included.
 *
 * The rule holds in both directions on purpose. A bypassing receiver has
 * to be careful about a prompting sender because a peer can ask it for a
 * file change that no human or classifier sees: auto-edit approves every
 * edit-shaped tool call outright, and AUTO's in-workspace edit fast path
 * runs before its classifier. A prompting receiver has a per-action
 * backstop, but that backstop guards single actions, not the session's
 * agenda: a message from a session nobody is watching is model-authored
 * input, and a user who chose to review everything did not choose to
 * have their model steered by it one benign-looking step at a time.
 * Per-action prompts are also exactly the surface that fatigue turns
 * into rubber stamps. So the prompting receiver holds it too, and the
 * user releases it from `/peers` if they want it.
 *
 * A frame that asserts no class comes from a script, an older build, or
 * an external process. The receiver has nothing to pair it with, so it
 * is held for every receiver; an external process the user wants driving
 * their session earns delivery through a controller grant — explicit
 * trust the user minted — rather than through the receiver guessing.
 *
 * A hold is not open-ended. The sender is blocked on a decision that
 * only a person can give, so a parked message expires after
 * `agents.crossSessionHeldExpiry` (five minutes by default) and the
 * sender is told, rather than being left unable to distinguish "still
 * waiting" from "never coming". The two negative receipts stay distinct
 * for the same reason: `refused` means this session's policy turns peer
 * messages away and nobody looked, `denied` means somebody did.
 *
 * The sender's half of the parity is self-asserted and unverifiable —
 * nothing authenticates `fromMode`, and any process running as this user
 * can claim anything. It is a cooperation signal that keeps honest
 * sessions from surprising each other, not an access control; the
 * envelope's authority notice and the classifier are what stand up to a
 * hostile peer.
 *
 * Before any of that, a message has to get past the admission meter
 * (`peer-admission.ts`). A `rate-limited` or `duplicate` drop happens
 * there, above policy, so it carries no policy verdict and nobody decided
 * anything about it. A `queue-full` drop is the other half of the same
 * outcome and sits lower: policy already said accept, and the buffer it
 * was accepted into — the session's input queue, or the hold buffer —
 * had no room. Whichever it was, the message is never seen by the model
 * or by the user, and none of them leaves a tombstone, so an honest retry
 * later can still land. The sender is told once per burst rather than
 * once per message — see `peer-drop-reports.ts` for why a report about a
 * flood must not scale with it.
 *
 * 日本語
 * 受信したピアメッセージを、このセッションのモデルが目にする前にどう扱うかを決める。
 *
 * 結果は 4 通り: **accept**（キューに入れる）、**hold**（ユーザーの確認用に保留し、モデルには見せない）、
 * **refuse**（ポリシーに従って拒否し、送信者に伝える）、**dropped**（そもそも受け入れ計量を通らなかった —
 * 下の受け入れ（admission）に関する注記参照）。
 *
 * 明示的な `crossSessionInbound` 設定があればそれが優先される。未設定のときは **承認モードの同等性
 * （approval-mode parity）** からポリシーを導く。これは 1 つの考え方を表している: メッセージを自動配送するのは
 * 同じレビュー分類（review class）のセッション同士の間だけ。どの承認モードも 2 つの分類のどちらかに属する —
 * `prompting`（人が今も各操作を確認する）と `bypass`（誰も見ていないまま適用され得る操作がある）— そして
 * 送信者はフレーム上で自分の分類を主張する。
 *
 *   このセッションの処理より速く届く             → dropped（ポリシー判定前）
 *   送信者がこのセッション自身が起動したプロセス   → accept
 *   送信者がコントローラー権限を提示した          → accept
 *   受信側のモードが不明・未知                    → hold（fail closed: 安全側に倒す）
 *   送信者が分類を主張していない                  → hold
 *   送信者の分類が受信側と同じ                    → accept
 *   送信者の分類が受信側と異なる                  → hold
 *   ポリシー設定が読めない                        → hold（fail closed）
 *
 * 先頭 2 行（dropped の次の 2 行）は、トランスポートが送信者について何かを知っているケースだ。子プロセス用
 * トークンで認証した接続は、このセッション自身が実行したスクリプトやフックが開いたものであり、それが何を
 * 求めようと、求めている当の物を実行すると決めたのはセッション自身である。コントローラー権限を提示した接続は、
 * ユーザーが手作業でトークンを発行して渡した、ユーザー自身の指示を中継するためのプログラムに属する。parity は
 * 2 つのセッションのレビュー分類を比べるものであり、それはセッションではない。どちらの場合も parity には
 * 比べるものが無い。明示的な設定はそれでも両方に優先する — `hold` と指定したユーザーは、自分のプロセスや
 * コントローラーも含めてすべてを確認する。
 *
 * このルールは意図的に双方向に適用される。bypass の受信側は prompting の送信者に注意しなければならない。
 * ピアは、人間も分類器（classifier）も見ないファイル変更を依頼できるからだ: auto-edit は編集系のツール呼び出しを
 * すべて無条件に承認し、AUTO のワークスペース内編集の高速経路は分類器より先に実行される。prompting の受信側には
 * 操作ごとの歯止めがあるが、それが守るのは個々の操作であって、セッションの目的（agenda）ではない: 誰も見て
 * いないセッションからのメッセージはモデルが書いた入力であり、すべてを確認すると選んだユーザーは、無害に見える
 * 一歩ずつで自分のモデルが誘導されることまで選んだわけではない。操作ごとのプロンプトは、疲労によってまさに
 * 盲目的な承認に変わってしまう部分でもある。だから prompting の受信側も保留し、ユーザーが望めば `/peers` から
 * 解放する。
 *
 * 分類を主張しないフレームは、スクリプト、古いビルド、または外部プロセスから来る。受信側には照合する相手が
 * 無いので、どの受信側でも保留される。ユーザーが自分のセッションを操作させたい外部プロセスは、受信側の推測ではなく
 * コントローラー権限 — ユーザーが発行した明示的な信頼 — によって配送を得る。
 *
 * 保留は無期限ではない。送信者は人にしか下せない判断を待って止まっているので、保留メッセージは
 * `agents.crossSessionHeldExpiry`（既定 5 分）後に期限切れとなり、送信者に通知される。「まだ待機中」と
 * 「決して来ない」を区別できないまま放置されないようにするためだ。同じ理由で 2 種類の否定的な受領通知は
 * 区別されている: `refused` はこのセッションのポリシーがピアメッセージを拒否し誰も見ていないこと、
 * `denied` は誰かが見て拒否したことを意味する。
 *
 * parity の送信者側は自己申告で検証できない — `fromMode` を認証するものは何も無く、このユーザーとして動く
 * どのプロセスも何でも主張できる。これは誠実なセッション同士が互いを驚かせないための協調シグナルであって、
 * アクセス制御ではない。敵対的なピアに立ち向かうのは、エンベロープの権限説明（authority notice）と分類器である。
 *
 * そのすべての前に、メッセージは受け入れ計量（`peer-admission.ts`）を通過しなければならない。`rate-limited`
 * や `duplicate` による破棄はそこ、つまりポリシーより上で起こるので、ポリシー判定を伴わず、誰もそれについて
 * 何も決めていない。`queue-full` による破棄は同じ結果のもう半分で、より下層にある: ポリシーはすでに accept と
 * 言ったが、受け入れ先のバッファ — セッションの入力キュー、または保留バッファ — に空きが無かった。いずれの場合も
 * メッセージはモデルにもユーザーにも見られず、墓標（tombstone: 決着済み ID の記録）も残さないので、後の誠実な
 * 再試行は届き得る。送信者にはメッセージごとではなくバーストごとに 1 回通知される — 洪水についての報告が
 * 洪水に比例して増えてはならない理由は `peer-drop-reports.ts` を参照。
 *
 * 【補足】このファイルの役割: ピア間メッセージの受信ゲート InboundGate と、その判定に使う型・定数・関数群。
 * InboundGate は packages/cli/src/peerMessaging/peer-messaging.ts で生成され、UDS 受信箱（ipc/uds-inbox.ts）が
 * 受け取ったユーザーメッセージフレームを admit() に渡す【推測: 結線は peer-messaging.ts 側】。
 * 保留メッセージは /peers コマンド（packages/cli/src/ui/commands/peers-command.ts）から承認・拒否される。
 * parseHeldExpiry は packages/cli/src/ui/AppContainer.tsx や startInteractiveUI.tsx からも使われる。
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import { APPROVAL_MODES, ApprovalMode } from '../config/approval-mode.js';
import { PeerAdmission, type PeerDropReason } from './peer-admission.js';
import type { PeerControllerIdentity } from './peer-controllers.js';
import { canonicalizeMsgId, type PeerUserFrame } from './peer-frames.js';

const debugLogger = createDebugLogger('PEER_INBOUND');

// 【補足】InboundPolicy は設定値（crossSessionInbound）で指定できるポリシー、
// GateDecision は handle() が返す最終結果（dropped は受け入れ計量で落とされた場合）。
export type InboundPolicy = 'accept' | 'hold' | 'refuse';
export type GateDecision = 'accept' | 'held' | 'refused' | 'dropped';

/**
 * Why a message ended up where it did. Surfaced to the user so a held
 * message explains itself instead of just appearing.
 *
 * 日本語
 * メッセージがその結果になった理由。ユーザーに表示され、保留メッセージがただ現れるのではなく
 * 理由を説明できるようにする。
 * 【補足】explicit-setting=明示設定が hold、mode-mismatch=分類が異なる、no-mode-asserted=分類の主張なし、
 * mode-unknown=受信側モード不明、policy-unreadable=設定が読めない。
 */
export type HoldCause =
  | 'explicit-setting'
  | 'mode-mismatch'
  | 'no-mode-asserted'
  | 'mode-unknown'
  | 'policy-unreadable';

/**
 * Cap on parked messages, per addressed session.
 *
 * A hold buffer is reachable by anything that can write to the socket, so
 * it needs a ceiling or a chatty peer becomes a memory leak in a session
 * whose user stepped away. Once full it turns arrivals away rather than
 * making room: what is already parked is the user's to decide, and an
 * arrival must not be able to destroy it.
 *
 * Counted per session so a process hosting several cannot have one
 * session's backlog turn away every message for the others. Such a host
 * holds at most this many times its session count.
 *
 * 日本語
 * 保留メッセージの上限（宛先セッションごと）。
 *
 * 保留バッファはソケットに書き込めるものなら何からでも到達できるので、上限が無ければ、おしゃべりなピアが
 * ユーザー不在のセッションでメモリリークになる。満杯になったら空きを作らずに新着を拒否する: すでに保留されて
 * いるものの判断はユーザーに委ねられており、新着がそれを破壊できてはならない。
 *
 * セッションごとに数えるので、複数セッションをホストするプロセスでも、あるセッションの滞留が他のセッション宛ての
 * メッセージをすべて拒否させることはない。そうしたホストが保持するのは最大で「この値 × セッション数」。
 */
export const MAX_HELD_MESSAGES = 50;

/**
 * Cap on settled-id memory.
 *
 * Tombstones only have to outlive a sender's retry window; a map that
 * grew with every id the session ever saw would be the same leak the
 * hold buffer's ceiling exists to prevent. Oldest is pruned first,
 * mirroring the hold buffer.
 *
 * 日本語
 * 決着済み ID の記憶の上限。
 *
 * 墓標（tombstone）は送信者の再試行期間より長く生きれば十分で、セッションが見たすべての ID とともに
 * 大きくなる Map は、保留バッファの上限が防ごうとしているのと同じリークになる。保留バッファと同じく
 * 古いものから削除する。
 */
export const MAX_SETTLED_IDS = 512;

/**
 * True when a human prompt still inspects each action this session takes.
 *
 * YOLO reviews nothing. AUTO_EDIT approves edit-shaped confirmations
 * outright. AUTO's accept-edits fast path also applies in-workspace edits
 * before the classifier runs. A peer asking either mode for a file change
 * can therefore have it applied with no prompt, classifier, or user in the
 * loop — the one thing auto-delivery is supposed to rule out.
 *
 * 日本語
 * このセッションが行う各操作を、今も人間へのプロンプトが確認しているなら true。
 *
 * YOLO は何も確認しない。AUTO_EDIT は編集系の確認を無条件に承認する。AUTO の accept-edits 高速経路も、
 * 分類器が動く前にワークスペース内の編集を適用する。したがって、これらのモードにファイル変更を依頼する
 * ピアは、プロンプトも分類器もユーザーも介さずに変更を適用させられる — それこそが自動配送で排除すべき唯一のことだ。
 * 【補足】ApprovalMode の定義は packages/core/src/config/approval-mode.ts。
 */
export function receiverReviewsActions(mode: ApprovalMode): boolean {
  return (
    mode !== ApprovalMode.YOLO &&
    mode !== ApprovalMode.AUTO_EDIT &&
    mode !== ApprovalMode.AUTO
  );
}

/**
 * The two review classes the parity rule compares. This is the vocabulary
 * of `fromMode` on the wire, and the one predicate above decides both
 * sides of the comparison, so two sessions in the same mode always land
 * in the same class.
 *
 * 日本語
 * parity ルールが比較する 2 つのレビュー分類。これはワイヤー上（送信フレーム）の `fromMode` の語彙であり、
 * 上の 1 つの述語が比較の両側を決めるので、同じモードの 2 セッションは常に同じ分類になる。
 */
export type ModeClass = 'prompting' | 'bypass';

// 【補足】承認モードをレビュー分類に変換する（送信側は peer-send.ts などで fromMode に設定する【推測】）。
export function modeClass(mode: ApprovalMode): ModeClass {
  return receiverReviewsActions(mode) ? 'prompting' : 'bypass';
}

/**
 * Which settings scope produced the explicit policy. Only used to word the
 * hold cause: "your setting" is wrong when the repository or the machine
 * set it, and a user who never touched the key should be told where to
 * look.
 *
 * 日本語
 * 明示的なポリシーをどの設定スコープが与えたか。保留理由の文言にだけ使う: リポジトリやマシンが設定した場合に
 * 「あなたの設定」と言うのは誤りであり、そのキーに触れたことのないユーザーにはどこを見ればよいかを伝えるべきだ。
 */
export type PolicyScope = 'user' | 'workspace' | 'system';

/** Narrow an untyped setting value; anything else is unreadable. （型の無い設定値を絞り込む型ガード。それ以外の値は「読めない」扱い） */
function isInboundPolicy(value: unknown): value is InboundPolicy {
  return value === 'accept' || value === 'hold' || value === 'refuse';
}

/**
 * A hold always has a reason; an accept or a refuse has none to give.
 *
 * Modelled as a union rather than an optional field because the previous
 * shape let every branch carry `cause: 'explicit-setting'`, which the UI
 * rendered as "your crossSessionInbound setting is 'hold'" even for
 * messages that sailed straight through on mode parity.
 *
 * 日本語
 * hold には必ず理由があり、accept や refuse には示すべき理由が無い。
 *
 * 省略可能フィールドではなくユニオン型で表現しているのは、以前の形だとすべての分岐が
 * `cause: 'explicit-setting'` を持ててしまい、UI がモード parity で素通りしたメッセージに対してまで
 * 「あなたの crossSessionInbound 設定は 'hold' です」と表示していたからだ。
 * 【補足】判別共用体にすることで「hold のときだけ cause が必須」をコンパイル時に保証できる。
 */
export type PolicyDecision =
  | { policy: 'hold'; cause: HoldCause; scope?: PolicyScope }
  | { policy: 'accept' | 'refuse' };

/**
 * What the transport could establish about a frame's sender. Kept apart
 * from the frame because it is not on the wire: a peer writes the frame,
 * the inbox determines this.
 *
 * 日本語
 * フレームの送信者についてトランスポートが確定できた事実。ワイヤー上に無いのでフレームとは分けて持つ:
 * フレームはピアが書き、これは受信箱が決める。
 */
export interface PeerOrigin {
  /**
   * The connection authenticated with the child token, so the frame came
   * from a process this session started.
   *
   * 日本語
   * 接続が子プロセス用トークンで認証された。つまりフレームはこのセッションが起動したプロセスから来た。
   */
  selfSent: boolean;
  /**
   * The connection presented a controller grant the user minted, and this
   * names it.
   *
   * Mutually exclusive with `selfSent` in practice — one connection
   * presents one token — but not modelled as a union, because every
   * existing caller constructs a `PeerOrigin` from `selfSent` alone and a
   * union would churn all of them to say the same thing.
   *
   * 日本語
   * 接続がユーザーの発行したコントローラー権限を提示した。これはその権限を示す。
   *
   * 実際には `selfSent` と排他的（1 接続は 1 トークンを提示する）だが、ユニオン型にはしていない。
   * 既存の呼び出し側はすべて `selfSent` だけから `PeerOrigin` を作っており、ユニオン型にすると
   * 同じことを言うためだけに全員を書き換えることになるからだ。
   */
  controller?: PeerControllerIdentity;
}

/**
 * Longest self-asserted address the metering key keeps.
 *
 * `from` is peer-chosen and only type-checked on arrival, inside a frame
 * that may be a megabyte, while the key it becomes is retained per sender
 * in three tables at once. No address that can actually be dialled comes
 * near this: `sun_path` holds 108 bytes on Linux and 104 on macOS, and a
 * Windows named pipe is shorter still. So the cap costs nothing a real
 * sender could use, and bounds what an unreal one can make this session
 * hold.
 *
 * 日本語
 * 計量用キーに残す、自己申告アドレスの最大長。
 *
 * `from` はピアが選ぶ値で、到着時には型しかチェックされず、最大 1 MB のフレームの中にある。一方それから
 * 作られるキーは送信者ごとに 3 つのテーブルに同時に保持される。実際に接続できるアドレスはこの長さに遠く
 * 及ばない: `sun_path`（UNIX ドメインソケットのパス）は Linux で 108 バイト、macOS で 104 バイト、Windows の
 * 名前付きパイプはさらに短い。したがってこの上限は本物の送信者が使えるものを何も奪わず、偽物の送信者が
 * このセッションに保持させられる量を制限する。
 */
export const MAX_SENDER_KEY_CHARS = 256;

/**
 * The identity rate limiting and drop reporting meter a sender by.
 *
 * The branch is chosen by what the *transport* established, never by what
 * the frame claims, and the self-asserted address is namespaced inside
 * it. Otherwise a peer could simply write `from: "own-process"` and share
 * a bucket — and a drop-notice line — with the scripts this session
 * itself started: it would spend their allowance, its flood would be
 * announced to the user as coming from their own process, and the
 * receipts would be addressed to a socket path that does not exist.
 *
 * A sender with no address is still distinguished by what the transport
 * knows, so a script and a controller do not fall into one anonymous
 * bucket with every stranger. Two anonymous strangers do share `unknown`,
 * which is the one collision nothing here can separate — the transport
 * established nothing about either of them.
 *
 * 日本語
 * レート制限と破棄報告が送信者を計量する際の識別子。
 *
 * どの分岐になるかは、フレームの主張ではなく *トランスポート* が確定したことで決まり、自己申告のアドレスは
 * その名前空間の内側に入れられる。そうしなければ、ピアは `from: "own-process"` と書くだけで、このセッション自身が
 * 起動したスクリプトとバケット（と破棄通知の行）を共有できてしまう: その割り当てを消費し、その洪水が
 * ユーザーには自分のプロセスからのものとして告知され、受領通知は存在しないソケットパス宛てになる。
 *
 * アドレスの無い送信者もトランスポートが知っていることで区別されるので、スクリプトやコントローラーが
 * 見知らぬ者全員と 1 つの匿名バケットに入ることはない。匿名の見知らぬ者 2 人は `unknown` を共有するが、
 * これはここでは分離できない唯一の衝突だ — トランスポートはどちらについても何も確定していない。
 * 【補足】キーの形: `controller:<id>` / `own:<from>` / `peer:<from>` / `unknown`。
 * peer-drop-reports.ts と InboundGate（PeerAdmission の senderKey）で使われる。
 */
export function peerSenderKey(
  frame: Pick<PeerUserFrame, 'from'>,
  origin: PeerOrigin,
): string {
  if (origin.controller) return `controller:${origin.controller.id}`;
  const address = (frame.from ?? '').slice(0, MAX_SENDER_KEY_CHARS);
  if (origin.selfSent) return `own:${address}`;
  return address ? `peer:${address}` : 'unknown';
}

/**
 * setTimeout's 32-bit ceiling. Above it Node clamps the delay to 1 ms and
 * warns, so an unclamped re-arm becomes a busy loop.
 *
 * 日本語
 * setTimeout の 32 ビット上限（約 24.8 日）。これを超えると Node は遅延を 1 ms に切り詰めて警告するので、
 * 上限で丸めずに再設定するとビジーループになる。
 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// 【補足】保留中のメッセージ 1 件分。/peers の UI（onHeldChange 経由）にも渡される。
export interface HeldMessage {
  frame: PeerUserFrame;
  cause: HoldCause;
  /** For the setting-driven causes: which scope set the policy, if known. （設定が原因の場合: 分かればポリシーを設定したスコープ） */
  policyScope?: PolicyScope;
  heldAt: number;
  /**
   * Monotonic counterpart of `heldAt`, from `performance.now()`.
   *
   * `heldAt` is wall-clock because the UI renders a countdown from it,
   * but expiry must not move when the system clock steps. A backward NTP
   * correction would otherwise stretch a 5-minute hold to over an hour
   * with no receipt, and a step past ~24.8 days would push the delay
   * beyond setTimeout's 32-bit range, where Node clamps it to 1 ms and
   * the re-arm spins at ~1 kHz.
   *
   * Optional so entries built by hand (tests, older callers) still work;
   * those fall back to the wall clock.
   *
   * 日本語
   * `heldAt` の単調時計版。`performance.now()` から取る。
   *
   * `heldAt` は UI がカウントダウンを表示するため壁時計だが、期限切れはシステム時計が飛んでも動いては
   * ならない。そうしないと、NTP による時刻の巻き戻しで 5 分の保留が受領通知なしに 1 時間以上に延び、
   * 約 24.8 日を超える飛びは遅延を setTimeout の 32 ビット範囲外に押しやり、Node がそれを 1 ms に切り詰めて
   * 再設定が約 1 kHz で空回りする。
   *
   * 手で作ったエントリ（テストや古い呼び出し側）でも動くよう省略可能にしてあり、その場合は壁時計に戻る。
   */
  monotonicAt?: number;
  /** Set when the message came from one of this session's own processes. （このセッション自身のプロセスから来たメッセージのとき設定される。型が `true` リテラルなので値は true か未設定のみ） */
  selfSent?: true;
  /**
   * The controller grant that admitted the message, when one did.
   *
   * Kept on the entry because a controller's message is still parked by
   * an explicit `hold`, and releasing it has to rebuild the same envelope
   * it would have had on arrival. The in-session revoke path removes this
   * identity before the message can be released or re-evaluated.
   *
   * 日本語
   * メッセージの受け入れを許可したコントローラー権限（あれば）。
   *
   * エントリ上に保持するのは、コントローラーのメッセージでも明示的な `hold` 設定では保留され、解放時には
   * 到着時に持つはずだったのと同じエンベロープを再構築する必要があるからだ。セッション内の失効処理は、
   * メッセージが解放・再評価される前にこの識別情報を取り除く。
   */
  controller?: PeerControllerIdentity;
}

/**
 * What the gate asks its host.
 *
 * Every settings reader takes the session the frame in hand is addressed
 * to — its `toSessionId`, or undefined for a frame that names none. A
 * host holding one session has one set of settings and ignores the
 * argument. A host of several (see `ownsSessionId`) can hold sessions
 * from different workspaces, each with its own review policy, hold
 * lifetime and approval mode, and a message is judged by the rules of
 * the session it is for. Such a host only ever sees pinned frames here:
 * an unpinned one is answered as misaddressed before it reaches the
 * gate. A host that answers to more than one spelling of one session
 * sees each spelling as its own session; resolving them to one name is
 * the host's, and is added with the host that needs it.
 *
 * 日本語
 * ゲートがホスト（ゲートを使う側）に問い合わせる内容。
 *
 * 設定を読む関数はすべて、手元のフレームの宛先セッション — その `toSessionId`、宛先を指定しないフレームなら
 * undefined — を引数に取る。1 セッションだけを持つホストは設定が 1 組しかないので引数を無視する。複数を持つ
 * ホスト（`ownsSessionId` 参照）は、異なるワークスペースのセッションを、それぞれ独自のレビューポリシー・保留期間・
 * 承認モードとともに保持し得るので、メッセージはその宛先セッションのルールで判定される。そうしたホストがここで
 * 目にするのは宛先指定（pin）済みのフレームだけだ: 宛先なしのフレームはゲートに届く前に misaddressed として
 * 応答される。1 つのセッションの複数の綴りに応答するホストは、綴りごとに別セッションとして扱う。それらを 1 つの
 * 名前に解決するのはホストの責任であり、それが必要なホストと一緒に追加される。
 * 【補足】依存性注入（DI）のための関数群。Java でいえばコールバック用インターフェースを渡すのに近い。
 * 実際の値は packages/cli/src/peerMessaging/peer-messaging.ts で組み立てられる。
 */
export interface InboundGateOptions {
  /**
   * Current approval mode, or null when it cannot be determined — which
   * is treated as unknown, not as permissive.
   *
   * 日本語
   * 現在の承認モード。判定できなければ null — それは「寛容」ではなく「不明」として扱われる。
   */
  getApprovalMode: (sessionId?: string) => ApprovalMode | null;
  /** Explicit user setting, if any. （明示的なユーザー設定〔crossSessionInbound〕。あれば） */
  getPolicySetting: (sessionId?: string) => InboundPolicy | undefined;
  /**
   * Which scope the explicit setting came from, when the host can tell.
   * Read only to word a hold cause; absent or throwing means the cause is
   * worded without a scope.
   *
   * 日本語
   * 明示設定がどのスコープから来たか（ホストが分かる場合）。保留理由の文言にだけ使い、
   * 未指定や例外のときはスコープ抜きの文言になる。
   */
  getPolicyScope?: (sessionId?: string) => PolicyScope | undefined;
  /** Whether a controller grant still exists. Absent means valid. （コントローラー権限がまだ存在するか。未指定なら有効とみなす） */
  isControllerValid?: (id: string) => boolean;
  /**
   * Rate and duplicate control, applied before policy. A gate without one
   * meters with the default limits; sharing one across gates would make
   * two sessions in one process compete for the same allowance.
   *
   * 日本語
   * ポリシー判定前に適用するレート制御と重複制御。未指定のゲートは既定の上限で計量する。複数のゲートで
   * 共有すると、1 プロセス内の 2 セッションが同じ割り当てを奪い合うことになる。
   */
  admission?: PeerAdmission;
  /**
   * Tell the sender its message was dropped. Best-effort, like
   * `reportStatus`, and expected to fold a burst into few receipts rather
   * than answering each drop.
   *
   * 日本語
   * メッセージが破棄されたことを送信者に伝える。`reportStatus` と同じくベストエフォートで、
   * 破棄ごとに答えるのではなくバーストを少数の受領通知にまとめることが期待される
   * （実装は peer-drop-reports.ts の DropReceiptCoalescer）。
   */
  reportDropped?: (
    frame: PeerUserFrame,
    reason: PeerDropReason,
    origin?: PeerOrigin,
  ) => void;
  /** Tell this session's user. Absent means nobody is told. （このセッションのユーザーに伝える。未指定なら誰にも伝えない） */
  onDropped?: (
    frame: PeerUserFrame,
    origin: PeerOrigin,
    reason: PeerDropReason,
  ) => void;
  /** Deliver an accepted message into the session's input queue. （受け入れたメッセージをセッションの入力キューへ配送する） */
  deliver: (frame: PeerUserFrame, origin: PeerOrigin) => void;
  /** Report a terminal outcome back to the sender. Best-effort. （最終結果を送信者に報告する。ベストエフォート） */
  reportStatus?: (
    frame: PeerUserFrame,
    status:
      | 'held'
      | 'denied'
      | 'refused'
      | 'expired'
      | 'delivered'
      | 'misaddressed',
  ) => void;
  /**
   * The session id this process holds now, when pinning is wired. A
   * parked frame pinned to another id was addressed to whoever held the
   * socket before an in-process session swap (/clear, /resume), and a
   * release path must drop it as misaddressed rather than deliver it
   * into the session that replaced its addressee.
   *
   * 日本語
   * 宛先指定（pinning）が結線されている場合に、このプロセスが現在保持しているセッション ID。別の ID に
   * pin された保留フレームは、プロセス内でのセッション切り替え（/clear、/resume）の前にソケットを持っていた
   * 相手宛てのものであり、解放処理はそれを宛先を置き換えたセッションに配送せず、misaddressed として破棄しなければならない。
   */
  getSessionId?: () => string | undefined;
  /**
   * For a process hosting several sessions: whether `id` is one of them.
   *
   * Wired instead of `getSessionId`, which asks "what is the one session
   * here" — a question such a process has no single answer to. A frame
   * that names no session at all is not for any of them: with one session
   * an unpinned frame can only have meant that one, and with several
   * there is nothing to guess from.
   *
   * 日本語
   * 複数セッションをホストするプロセス用: `id` がそのいずれかであるか。
   *
   * `getSessionId` の代わりに結線する。`getSessionId` は「ここにある唯一のセッションは何か」を問うが、
   * そうしたプロセスにはその問いへの単一の答えが無い。どのセッションも指定しないフレームは、どのセッション
   * 宛てでもない: 1 セッションなら宛先なしのフレームはそれを意味するしかないが、複数あれば推測の手がかりが無い。
   */
  ownsSessionId?: (id: string) => boolean;
  /**
   * How long a message may sit parked before it expires, in
   * milliseconds, or null to keep it until the session ends. Read on
   * every reschedule rather than captured once, so changing the setting
   * takes effect on messages already waiting — and read per message, for
   * the session each is addressed to.
   *
   * 日本語
   * メッセージが期限切れになるまで保留できる時間（ミリ秒）。null ならセッション終了まで保持する。一度だけ
   * 取得するのではなく再スケジュールのたびに読むので、設定変更はすでに待機中のメッセージにも反映される —
   * しかもメッセージごとに、それぞれの宛先セッションについて読む。
   */
  getHeldExpiryMs?: (sessionId?: string) => number | null;
  /**
   * False for a host with nowhere to show a held message, such as a
   * `qwen --acp` process. A message it would hold is refused instead:
   * a `held` receipt promises a review nobody can give. Only hold
   * decisions are converted. Defaults to true.
   *
   * 日本語
   * `qwen --acp` プロセスのように保留メッセージを表示する場所が無いホストでは false。保留されるはずの
   * メッセージは代わりに拒否（refuse）される: `held` の受領通知は誰も行えない確認を約束してしまうからだ。
   * 変換されるのは hold 判定だけ。既定値は true。
   */
  presentsHolds?: boolean;
  /** Called whenever the held set changes, for UI. （保留メッセージの集合が変わるたびに呼ばれる。UI 用） */
  onHeldChange?: (held: readonly HeldMessage[]) => void;
}

/**
 * How long a held message waits for a decision by default.
 *
 * A hold is a question put to a person who may not be at the keyboard,
 * and the sender is blocked on the answer. Five minutes is long enough
 * for someone who is there to notice `/peers` and short enough that a
 * sender is not left indefinitely unable to tell "still waiting" from
 * "never coming".
 *
 * 日本語
 * 保留メッセージが判断を待つ既定の時間。
 *
 * 保留はキーボードの前にいないかもしれない人への問いであり、送信者はその答えを待って止まっている。
 * 5 分は、その場にいる人が `/peers` に気づくのに十分長く、送信者が「まだ待機中」と「決して来ない」を
 * 区別できないまま無期限に放置されない程度に短い。
 */
export const DEFAULT_HELD_EXPIRY_MS = 5 * 60 * 1000;

/** The hold lifetimes `agents.crossSessionHeldExpiry` accepts. （`agents.crossSessionHeldExpiry` が受け付ける保留期間。null は無期限） */
const HELD_EXPIRY_VALUES: Record<string, number | null> = {
  '1m': 60 * 1000,
  '5m': DEFAULT_HELD_EXPIRY_MS,
  '10m': 10 * 60 * 1000,
  never: null,
};

/**
 * The accepted `crossSessionHeldExpiry` values, in schema order.
 *
 * Exported so the settings schema's option list can be asserted against
 * this table rather than kept in step by hand. An option added there
 * without an entry here does not fail anywhere: `parseHeldExpiry` takes
 * its unrecognized branch, logs at debug level, and silently returns the
 * five-minute default -- so a user who asked for thirty minutes gets a
 * review window six times shorter, with no error and a green suite.
 *
 * 日本語
 * 受け付ける `crossSessionHeldExpiry` の値（スキーマの順）。
 *
 * 設定スキーマの選択肢一覧を、手作業で同期させるのではなくこの表に対してテストで検証できるよう export している。
 * スキーマ側に追加した選択肢がここに無くても、どこも失敗しない: `parseHeldExpiry` は未知の値の分岐に入り、
 * デバッグレベルでログを出して黙って 5 分の既定値を返す — 30 分を求めたユーザーは、エラーもテストの失敗も無いまま
 * 6 倍短い確認時間を得ることになる。
 */
export const HELD_EXPIRY_OPTIONS: readonly string[] =
  Object.keys(HELD_EXPIRY_VALUES);

/**
 * Turn the configured hold lifetime into milliseconds, or null for
 * "never".
 *
 * An unset or unrecognized value is the default rather than "never":
 * this setting decides how long a *sender* waits without an answer, and
 * failing closed here means bounding that wait, not extending it
 * indefinitely on a typo.
 *
 * 日本語
 * 設定された保留期間をミリ秒に変換する。「never」なら null。
 *
 * 未設定や未知の値は「never」ではなく既定値になる: この設定は *送信者* が答えなしにどれだけ待つかを決める
 * ものであり、ここで安全側に倒すとは、タイプミスで待ち時間を無期限に延ばすことではなく、待ち時間に上限を
 * 設けることを意味する。
 * 【補足】`Object.hasOwn` で自身のキーかを確認し、`toString` などプロトタイプ由来のキーを弾いている。
 */
export function parseHeldExpiry(value: unknown): number | null {
  if (value === undefined) return DEFAULT_HELD_EXPIRY_MS;
  if (typeof value !== 'string' || !Object.hasOwn(HELD_EXPIRY_VALUES, value)) {
    debugLogger.debug(
      `unrecognized crossSessionHeldExpiry value (using the default): ${String(
        value,
      )}`,
    );
    return DEFAULT_HELD_EXPIRY_MS;
  }
  return HELD_EXPIRY_VALUES[value] ?? null;
}

/**
 * Per-session gate. Holds parked messages in memory only: a message the
 * user never reviewed should not outlive the session that received it.
 *
 * 日本語
 * セッション単位のゲート。保留メッセージはメモリ上にのみ保持する: ユーザーが確認しなかったメッセージが、
 * それを受け取ったセッションより長生きすべきではない。
 * 【補足】主な公開メソッド: admit()（受信時の判定）、decide()（/peers からの承認・拒否）、
 * reevaluate()（設定・モード変更時の保留の再評価）、forgetController()（権限失効時）、shutdown()（終了時）。
 * 状態は held（保留中）・settled（決着済み ID の墓標）・expiryTimer（期限切れ用の単一タイマー）・
 * admission（受け入れ計量）。
 */
export class InboundGate {
  private readonly held: HeldMessage[] = [];
  /**
   * Canonicalized ids this gate already settled, with their verdict.
   * A re-sent id repeats its verdict instead of re-entering the gate:
   * the duplicate guard over `held` alone would let a peer slip a
   * different body behind an id the user already decided — or saw
   * evicted — and have it decided again.
   *
   * 日本語
   * このゲートが既に決着させた、正規化済みの ID とその判定。再送された ID はゲートに再投入されず、同じ判定を
   * 繰り返す: `held` に対する重複ガードだけだと、ユーザーが既に判断した（あるいは追い出されたのを見た）ID の
   * 裏にピアが別の本文を滑り込ませ、もう一度判断させることができてしまう。
   */
  private readonly settled = new Map<
    string,
    'delivered' | 'denied' | 'refused' | 'expired' | 'misaddressed'
  >();
  private shuttingDown = false;
  /**
   * One timer for the whole buffer, armed for the message that expires
   * first. A timer per message would be up to `MAX_HELD_MESSAGES` of
   * them, all firing to do the same sweep.
   *
   * 日本語
   * バッファ全体で 1 つのタイマーを持ち、最初に期限切れになるメッセージに合わせて設定する。メッセージごとの
   * タイマーだと最大 `MAX_HELD_MESSAGES` 個になり、全部が同じ掃除をするために発火してしまう。
   */
  private expiryTimer: NodeJS.Timeout | null = null;
  /** How fast senders may arrive. See `peer-admission.ts`. （送信者がどれだけ速く到着してよいか。`peer-admission.ts` 参照） */
  private readonly admission: PeerAdmission;
  // 【補足】直前の admit() で観測したセッション ID。変わったら（/clear や resume）受け入れ計量をリセットする。
  private admissionSessionObserved = false;
  private admissionSessionId: string | undefined;

  /**
   * Whether this gate answers for more than one session — a host that
   * tests ids against a set rather than naming its one session. It
   * decides what a message is judged by, which hold allowance it counts
   * against, and whether a re-judge settles messages for sessions that
   * have left.
   *
   * 日本語
   * このゲートが複数のセッションを担当するか — 唯一のセッションを名指すのではなく、ID を集合に対して
   * 検査するホスト。メッセージを何で判定するか、どの保留枠に数えるか、再判定時に去ったセッション宛ての
   * メッセージを決着させるかを左右する。
   */
  private readonly answersForSeveralSessions: boolean;

  constructor(private readonly options: InboundGateOptions) {
    this.admission = options.admission ?? new PeerAdmission();
    this.answersForSeveralSessions = options.ownsSessionId !== undefined;
  }

  /** Messages currently parked, oldest first. （現在保留中のメッセージ。古い順） */
  // 【補足】返す前に、失効したコントローラー権限を保留エントリから取り除く（失効が即座に反映されるように）。
  getHeld(): readonly HeldMessage[] {
    this.forgetInvalidControllers();
    return this.held;
  }

  /** Remove a revoked grant's authority from messages already waiting. （失効した権限の効力を、すでに待機中のメッセージから取り除く） */
  // 【補足】戻り値は権限を外したエントリ数。外したエントリはポリシーを再計算して cause を更新する
  // （まだ保留のまま。配送・拒否はしない）。
  forgetController(id: string): number {
    const isControllerValid = this.options.isControllerValid;
    return this.forgetControllersWhere(
      (controller) =>
        controller.id === id ||
        (isControllerValid !== undefined && !isControllerValid(controller.id)),
    );
  }

  private forgetInvalidControllers(): number {
    const isControllerValid = this.options.isControllerValid;
    if (!isControllerValid) return 0;
    return this.forgetControllersWhere(
      (controller) => !isControllerValid(controller.id),
    );
  }

  private forgetControllersWhere(
    shouldForget: (controller: PeerControllerIdentity) => boolean,
  ): number {
    let forgotten = 0;
    for (let index = 0; index < this.held.length; index += 1) {
      const entry = this.held[index];
      if (!entry?.controller || !shouldForget(entry.controller)) continue;

      const next = { ...entry };
      delete next.controller;
      this.held[index] = withCause(
        next,
        this.resolvePolicy(next.frame, originOf(next)),
      );
      forgotten += 1;
    }
    if (forgotten > 0) this.notifyHeldChange();
    return forgotten;
  }

  /**
   * The current hold lifetime in milliseconds, or null when holds do not
   * expire. Exposed so `/peers` can tell the user how long a message has
   * left rather than making them guess.
   *
   * 日本語
   * 現在の保留期間（ミリ秒）。保留が期限切れにならない設定なら null。`/peers` がユーザーに推測させずに
   * メッセージの残り時間を伝えられるよう公開している。getter が例外を投げたら既定値に戻す。
   */
  getHeldExpiryMs(sessionId?: string): number | null {
    if (this.options.getHeldExpiryMs === undefined) {
      return DEFAULT_HELD_EXPIRY_MS;
    }
    try {
      return this.options.getHeldExpiryMs(sessionId);
    } catch (error) {
      debugLogger.debug(
        `held-expiry getter threw; falling back to the default: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return DEFAULT_HELD_EXPIRY_MS;
    }
  }

  /**
   * Resolve the policy for a frame, and explain it.
   *
   * Exposed for tests and for the UI, which shows the cause next to a
   * held message.
   *
   * 日本語
   * フレームに対するポリシーを決定し、その理由も示す。
   *
   * テストと UI（保留メッセージの横に理由を表示する）のために公開している。
   * 【補足】判定順はファイル冒頭の表のとおり: 明示設定 → selfSent → controller → 受信側モード不明 →
   * 送信者の分類なし → 分類の一致／不一致。
   */
  resolvePolicy(
    frame?: Pick<PeerUserFrame, 'fromMode' | 'toSessionId'>,
    origin?: PeerOrigin,
  ): PolicyDecision {
    // The setting is read from user configuration, so it can be missing,
    // misspelled, or backed by a getter that throws mid-teardown. None of
    // those are "the user asked for accept".
    //
    // 日本語
    // 設定はユーザー設定から読むので、欠けていたり、綴りが誤っていたり、終了処理中に例外を投げる getter に
    // 支えられていたりし得る。そのどれも「ユーザーが accept を求めた」ことにはならない。
    let explicit: InboundPolicy | undefined;
    try {
      const configured = this.options.getPolicySetting(frame?.toSessionId);
      if (configured !== undefined && !isInboundPolicy(configured)) {
        debugLogger.debug(
          `unrecognized crossSessionInbound value (failing closed): ${String(
            configured,
          )}`,
        );
        return this.hold(
          'policy-unreadable',
          this.policyScope(frame?.toSessionId),
        );
      }
      explicit = configured;
    } catch (error) {
      debugLogger.debug(
        `policy-setting getter threw (failing closed): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { policy: 'hold', cause: 'policy-unreadable' };
    }
    if (explicit === 'hold') {
      return this.hold(
        'explicit-setting',
        this.policyScope(frame?.toSessionId),
      );
    }
    if (explicit !== undefined) {
      return { policy: explicit };
    }

    // Known sender: parity compares what two sessions may do, and a
    // process this session ran is not another session.
    //
    // 日本語
    // 素性の分かる送信者: parity は 2 つのセッションに何が許されるかを比べるものであり、
    // このセッションが実行したプロセスは別のセッションではない。
    if (origin?.selfSent) {
      return { policy: 'accept' };
    }

    // Nor is a program the user minted a controller grant for. It has no
    // review class to compare and needs none: the user granted it the
    // right to speak into their sessions, out of band, by hand. Below the
    // explicit setting above, for the same reason self-sent is.
    //
    // 日本語
    // ユーザーがコントローラー権限を発行したプログラムも同様に別セッションではない。比べるレビュー分類を
    // 持たず、その必要もない: ユーザーが帯域外（out of band）で手作業により、自分のセッションに話しかける
    // 権利を与えたのだから。self-sent と同じ理由で、上の明示設定より後で判定する。
    if (origin?.controller) {
      return { policy: 'accept' };
    }

    let mode: ApprovalMode | null;
    try {
      mode = this.options.getApprovalMode(frame?.toSessionId);
    } catch (error) {
      debugLogger.debug(
        `approval-mode getter threw (failing closed): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      mode = null;
    }
    // A mode this build does not know about is unknown, not permissive:
    // the parity rule can say nothing about a mode whose gating behaviour
    // it has never seen.
    //
    // 日本語
    // このビルドが知らないモードは「寛容」ではなく「不明」: parity ルールは、確認の挙動を見たことのない
    // モードについて何も言えない。
    if (mode === null || !APPROVAL_MODES.includes(mode)) {
      return { policy: 'hold', cause: 'mode-unknown' };
    }

    // Same class, either class, auto-delivers; anything else waits for
    // the user. A sender that says nothing gives the receiver nothing to
    // compare, so it waits too.
    //
    // 日本語
    // 同じ分類なら（どちらの分類でも）自動配送し、それ以外はユーザーを待つ。何も言わない送信者は
    // 受信側に比べる材料を与えないので、それも待つ。
    const sender = frame?.fromMode;
    if (sender === undefined) {
      return { policy: 'hold', cause: 'no-mode-asserted' };
    }
    return sender === modeClass(mode)
      ? { policy: 'accept' }
      : { policy: 'hold', cause: 'mode-mismatch' };
  }

  // 【補足】hold 判定を作る。scope が分からないときは scope キー自体を含めない。
  private hold(
    cause: HoldCause,
    scope: PolicyScope | undefined,
  ): PolicyDecision {
    return scope === undefined
      ? { policy: 'hold', cause }
      : { policy: 'hold', cause, scope };
  }

  /** The scope is decoration on a cause; a broken getter must not change the verdict. （スコープは理由の飾りにすぎず、壊れた getter が判定を変えてはならない） */
  private policyScope(sessionId?: string): PolicyScope | undefined {
    try {
      return this.options.getPolicyScope?.(sessionId);
    } catch (error) {
      debugLogger.debug(
        `policy-scope getter threw (ignored): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  /**
   * Run a freshly-arrived message through the gate. `origin` defaults to
   * an ordinary peer — the transport asserts self-sent, never the frame.
   */
  admit(
    frame: PeerUserFrame,
    origin: PeerOrigin = { selfSent: false },
  ): GateDecision {
    // Only a process holding one session can "change session" — that is
    // what a `/clear` or a resume does, and the meter starts over because
    // the conversation it was pacing is gone. A process hosting several
    // wires `ownsSessionId` instead, has no single id to compare, and
    // meters across all of them: its sessions come and go constantly, and
    // resetting on each would hand a flooding peer a fresh allowance.
    const sessionId = this.options.getSessionId?.();
    if (
      this.admissionSessionObserved &&
      this.admissionSessionId !== sessionId
    ) {
      this.admission.reset();
    }
    this.admissionSessionObserved = true;
    this.admissionSessionId = sessionId;
    // Timers can be starved or slept through (a suspended laptop), so
    // every entry point sweeps before it reads the buffer rather than
    // trusting the timer to have fired.
    this.expireOverdue();

    // Metered before the id lookups below, not after: those two answer a
    // re-sent id with a receipt each, so a peer looping on one id would
    // draw one outbound connection per message — and receipts share a
    // ceiling with everything else this session sends, so the messages
    // that lose their receipt first would be the legitimate ones. A drop
    // is reported through a path that folds a burst instead.
    const verdict = this.admission.admit({
      senderKey: peerSenderKey(frame, origin),
      body: frame.message.content,
      messageId: frame.msgId,
      // A hook reporting the same line twice, or a user repeating
      // themselves to a controller, is not the model-driven repetition
      // the duplicate check exists to stop. Both are still rate limited.
      exemptFromDedup: origin.selfSent || origin.controller !== undefined,
    });
    if (!verdict.admitted) {
      return this.drop(frame, origin, verdict.reason);
    }

    // An id that is already settled has a final answer: repeat its
    // receipt and stop. This is what keeps a re-send from re-parking a
    // swapped body under a handle the user already reviewed.
    const settled = this.settled.get(canonicalizeMsgId(frame.msgId));
    if (settled !== undefined) {
      debugLogger.debug(
        `re-sent msgId ${frame.msgId}; repeating earlier verdict ${settled}`,
      );
      this.forgetAdmittedBody(frame, origin);
      void this.report(frame, settled);
      return 'refused';
    }

    // An id that is already parked has an answer. A second frame under
    // the same id is the sender retrying, or a peer slipping a different
    // body behind an id the user has already been shown — and two entries
    // sharing an id can never be decided individually, because `/peers`
    // rejects an id that matches more than one message. Repeat the
    // verdict and keep exactly one entry per id. Compared in the same
    // canonical form `/peers` prints and resolves — dashes stripped, case
    // folded — so a case- or dash-variant clone is the same handle.
    if (
      this.held.some(
        (entry) =>
          canonicalizeMsgId(entry.frame.msgId) ===
          canonicalizeMsgId(frame.msgId),
      )
    ) {
      debugLogger.debug(`duplicate msgId ${frame.msgId}; already held`);
      this.forgetAdmittedBody(frame, origin);
      void this.report(frame, 'held');
      return 'held';
    }

    const decision = this.resolvePolicy(frame, origin);
    const policy =
      decision.policy === 'hold' && this.options.presentsHolds === false
        ? 'refuse'
        : decision.policy;

    if (policy === 'refuse') {
      debugLogger.debug(`refused peer message ${frame.msgId}`);
      // Not 'denied': nobody looked at it. A sender told its message was
      // declined waits for a person to change their mind; one told the
      // session refuses peer messages knows to stop — and it must keep
      // hearing that, so its repeat record is rolled back rather than
      // turning the next verbatim attempt into a `duplicate`, which would
      // replace "stop" with "fold it into a later message".
      this.forgetAdmittedBody(frame, origin);
      this.recordSettled(frame.msgId, 'refused');
      void this.report(frame, 'refused');
      return 'refused';
    }

    if (this.shuttingDown) {
      // Nothing will act on a message accepted now — the input queue goes
      // away with the session — and nothing will ever release one parked
      // now. Either way the honest receipt is 'expired'; 'delivered'
      // would leave the sender believing the peer has the message.
      debugLogger.debug(
        `not admitting peer message ${frame.msgId} during shutdown; expiring it`,
      );
      this.forgetAdmittedBody(frame, origin);
      void this.report(frame, 'expired');
      return 'refused';
    }

    if (policy === 'accept') {
      if (!this.tryDeliver(frame, origin)) {
        // The only way delivery throws in production is the accepted
        // backlog being full, so this is a queue-full drop rather than an
        // expiry: 'expired' would tell the sender a decision ran out when
        // no decision was ever pending. The id is deliberately not
        // settled, so an honest retry once the queue drains can land.
        this.forgetAdmittedBody(frame, origin);
        return this.drop(frame, origin, 'queue-full');
      }
      this.recordSettled(frame.msgId, 'delivered');
      void this.report(frame, 'delivered');
      return 'accept';
    }

    const heldKey = this.heldSessionKey(frame);
    let heldForSession = 0;
    for (const entry of this.held) {
      if (this.heldSessionKey(entry.frame) === heldKey) heldForSession += 1;
    }
    if (heldForSession >= MAX_HELD_MESSAGES) {
      // The newcomer is turned away rather than a parked message evicted.
      // Evicting made an arrival destroy someone else's message: a flood
      // walked the user's real backlog out one entry at a time, and each
      // eviction told an uninvolved sender its message had `expired` when
      // what actually happened was that a stranger arrived. Refusing the
      // newcomer costs only the sender that could not fit, tells it the
      // truth, and lets it retry — the same shape the accept path above
      // already had.
      this.forgetAdmittedBody(frame, origin);
      return this.drop(frame, origin, 'queue-full');
    }

    const cause = decision.policy === 'hold' ? decision.cause : 'mode-unknown';
    const scope = decision.policy === 'hold' ? decision.scope : undefined;
    this.held.push({
      frame,
      cause,
      ...(scope === undefined ? {} : { policyScope: scope }),
      heldAt: Date.now(),
      monotonicAt: performance.now(),
      ...(origin.selfSent ? { selfSent: true } : {}),
      ...(origin.controller ? { controller: origin.controller } : {}),
    });
    debugLogger.debug(
      `held peer message ${frame.msgId} (cause=${cause}, ${this.held.length} held)`,
    );
    void this.report(frame, 'held');
    this.notifyHeldChange();
    this.rescheduleExpiry();
    return 'held';
  }

  /**
   * Release or drop one parked message.
   *
   * Returns 'gone' when the id is unknown — it may have been evicted,
   * expired at shutdown, or already decided. Callers surface that rather
   * than treating it as an error, because a stale UI action is normal.
   *
   * Returns 'failed' when an approved message could not be delivered
   * (the input queue is full or tearing down). The message is parked
   * again exactly where it was, so it stays reviewable and the user can
   * retry; claiming 'done' would report a release that never happened.
   */
  decide(
    msgId: string,
    decision: 'approve' | 'deny',
  ): 'done' | 'failed' | 'gone' {
    // Before the lookup: an expired message must read as 'gone' rather
    // than be released by a user acting on a listing that has gone stale.
    this.expireOverdue();
    this.forgetInvalidControllers();
    const index = this.held.findIndex((entry) => entry.frame.msgId === msgId);
    if (index === -1) return 'gone';
    const [entry] = this.held.splice(index, 1);
    if (!entry) return 'gone';

    if (decision === 'approve') {
      const pin = this.pinStatus(entry.frame);
      if (pin === 'unknown') {
        // Parked again, exactly as a delivery that could not land: the
        // release did not happen, and the user can try it again. The one
        // thing not to do is deliver to an address nobody confirmed.
        this.held.splice(index, 0, entry);
        void this.report(entry.frame, 'held');
        this.notifyHeldChange();
        this.rescheduleExpiry();
        return 'failed';
      }
      if (pin === 'gone') {
        // Dropped, not released: the id is tombstoned like every other
        // terminal outcome, and the caller is told the message is gone
        // rather than that it will appear on the next turn.
        this.settleMisaddressed(entry);
        this.notifyHeldChange();
        this.rescheduleExpiry();
        return 'gone';
      }
      if (!this.tryDeliver(entry.frame, originOf(entry))) {
        // Parked again at its old position, keeping its original
        // `heldAt`: a failed release does not restart the clock, or a
        // full input queue could keep a message alive indefinitely.
        this.held.splice(index, 0, entry);
        void this.report(entry.frame, 'held');
        this.notifyHeldChange();
        this.rescheduleExpiry();
        return 'failed';
      }
      this.recordSettled(entry.frame.msgId, 'delivered');
      void this.report(entry.frame, 'delivered');
    } else {
      // A person saw this one, so the far *model* still did not: a
      // verbatim retry deserves the same review rather than a `duplicate`
      // asserting the content is already over there.
      this.forgetAdmittedBody(entry.frame, originOf(entry));
      this.recordSettled(entry.frame.msgId, 'denied');
      void this.report(entry.frame, 'denied');
    }
    this.notifyHeldChange();
    this.rescheduleExpiry();
    return 'done';
  }

  /**
   * Re-run every parked message through the gate.
   *
   * Called when the approval mode or the setting changes: a message held
   * only because the modes disagreed should be delivered once they agree,
   * without the user having to approve it by hand. The reverse also
   * holds — switching to `refuse` drops the backlog.
   *
   * Returns the number of messages released.
   */
  reevaluate(reason: string): number {
    // Runs on every settings change, which is also how a changed hold
    // lifetime reaches the buffer: sweep against the new one, then re-arm
    // the timer for whatever survives.
    this.expireOverdue();
    this.forgetInvalidControllers();
    this.rescheduleExpiry();
    if (this.held.length === 0) return 0;

    const stillHeld: HeldMessage[] = [];
    const release: HeldMessage[] = [];
    let dropped = 0;

    let misaddressed = 0;
    // Only for a gate that answers for several sessions: a message for a
    // session that is no longer one of them has nobody left to decide it,
    // and judging it by the policy of a session that does not exist would
    // report a refusal nobody made. A gate that answers for one session
    // is left exactly as it was — a message pinned to the id it had
    // before `/clear` keeps waiting in `/peers`, as it always did.
    const dropMessagesForSessionsThatLeft = this.answersForSeveralSessions;
    for (const entry of this.held) {
      if (
        dropMessagesForSessionsThatLeft &&
        this.pinStatus(entry.frame) === 'gone'
      ) {
        misaddressed += 1;
        this.settleMisaddressed(entry);
        continue;
      }
      const decision = this.resolvePolicy(entry.frame, originOf(entry));
      const { policy } = decision;
      if (policy === 'accept') {
        release.push(entry);
      } else if (policy === 'refuse') {
        dropped += 1;
        // 'denied', not 'refused': this message was admitted and parked,
        // and what settles it now is the user switching the setting —
        // a decision, made after the fact, by a person.
        this.forgetAdmittedBody(entry.frame, originOf(entry));
        this.recordSettled(entry.frame.msgId, 'denied');
        void this.report(entry.frame, 'denied');
      } else {
        stillHeld.push(withCause(entry, decision));
      }
    }

    let released = 0;
    for (const entry of release) {
      const pin = this.pinStatus(entry.frame);
      if (pin === 'gone') {
        misaddressed += 1;
        this.settleMisaddressed(entry);
        continue;
      }
      if (pin === 'unknown') {
        // Nobody confirmed the address, so nothing is delivered on it.
        stillHeld.push(entry);
        void this.report(entry.frame, 'held');
        continue;
      }
      if (this.tryDeliver(entry.frame, originOf(entry))) {
        released += 1;
        this.recordSettled(entry.frame.msgId, 'delivered');
        void this.report(entry.frame, 'delivered');
      } else {
        // A failed delivery must not drop a message the user can still
        // review: park it again and tell the sender it is still waiting.
        stillHeld.push(entry);
        void this.report(entry.frame, 'held');
      }
    }

    this.held.length = 0;
    // Sorted, not appended in loop order: a failed release keeps its
    // original (older) timestamp, and pushing it behind newer entries
    // would leave `held.shift()` evicting the newest message at
    // MAX_HELD_MESSAGES -- the opposite of "evict the oldest".
    //
    // Ordered by `ageOf`, not by `heldAt`: expiry judges age on the same
    // function, and sorting on the wall clock alone reintroduces the
    // inversion this sort exists to prevent. After a backward wall-clock
    // step, entries admitted since the step carry a smaller `heldAt` and
    // would sort ahead of genuinely older ones -- so `held.shift()` would
    // evict a newer message and receipt its sender `expired` early.
    // Descending age is oldest-first.
    stillHeld.sort((a, b) => this.ageOf(b) - this.ageOf(a));
    this.held.push(...stillHeld);
    this.rescheduleExpiry();

    if (release.length > 0 || dropped > 0 || misaddressed > 0) {
      debugLogger.debug(
        `reevaluate (${reason}): released ${released}, dropped ${dropped}, misaddressed ${misaddressed}, ${this.held.length} still held`,
      );
      this.notifyHeldChange();
    }
    return released;
  }

  /**
   * Settle every parked message as expired and refuse new holds.
   *
   * A sender blocked on a decision has to learn that no decision is
   * coming; silence would look identical to "delivered and ignored".
   */
  shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (this.held.length === 0) return Promise.resolve();
    const settling = this.held.splice(0, this.held.length);
    debugLogger.debug(
      `shutdown: expiring ${settling.length} held peer message(s)`,
    );
    const receipts = settling.map((entry) => {
      this.forgetAdmittedBody(entry.frame, originOf(entry));
      return this.report(entry.frame, 'expired');
    });
    this.notifyHeldChange();
    // The caller tears the socket down next and the process exits right
    // after: a receipt still in flight when close resolves is a receipt
    // the sender never receives.
    return Promise.allSettled(receipts).then(() => undefined);
  }

  /** Remember a settled id, pruning the oldest beyond the cap. */
  private recordSettled(
    msgId: string,
    verdict: 'delivered' | 'denied' | 'refused' | 'expired' | 'misaddressed',
  ): void {
    const key = canonicalizeMsgId(msgId);
    // Delete-then-set refreshes recency: Map iterates in insertion
    // order, and the prune below drops the oldest.
    this.settled.delete(key);
    this.settled.set(key, verdict);
    while (this.settled.size > MAX_SETTLED_IDS) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
  }

  /**
   * The session a held message counts against for the hold cap.
   *
   * One bucket unless this gate answers for several sessions: a session
   * receives frames both pinned to it and unpinned, and counting those
   * apart would hand one session two allowances. Ids are compared
   * case-insensitively. A host that answers to two *different* ids for
   * one session still gets a bucket for each; resolving those to one
   * name is the host's, and is not wired yet.
   */
  private heldSessionKey(frame: PeerUserFrame): string {
    if (!this.answersForSeveralSessions) return '';
    return frame.toSessionId?.toLowerCase() ?? '';
  }

  /**
   * End a parked message whose addressee this gate no longer answers
   * for: tombstoned like every other terminal outcome, its body released
   * from the duplicate window, and its sender told.
   */
  private settleMisaddressed(entry: HeldMessage): void {
    this.forgetAdmittedBody(entry.frame, originOf(entry));
    this.recordSettled(entry.frame.msgId, 'misaddressed');
    void this.report(entry.frame, 'misaddressed');
  }

  /**
   * A frame's pin is judged at arrival, but a session swap can happen
   * while it sits parked; the release paths re-judge against the id the
   * session holds now, not the one the frame saw on arrival.
   *
   * `'unknown'` is for a host that could not answer. It is not `'gone'`:
   * a release must not deliver to an address nobody confirmed, and a
   * sweep must not settle a message on a question that went unanswered.
   * Either way the message stays parked, which is the one outcome that
   * cannot be wrong.
   */
  private pinStatus(frame: PeerUserFrame): 'here' | 'gone' | 'unknown' {
    try {
      return this.pinValidNow(frame) ? 'here' : 'gone';
    } catch (error) {
      // Either reader can be the one that threw, depending on the shape
      // this gate was wired in.
      debugLogger.debug(
        `the pin check threw (leaving the message parked): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 'unknown';
    }
  }

  private pinValidNow(frame: PeerUserFrame): boolean {
    const ownsSessionId = this.options.ownsSessionId;
    if (ownsSessionId) {
      // A process hosting several sessions cannot act on an unpinned
      // frame: there is no one session it could have meant.
      return (
        frame.toSessionId !== undefined && ownsSessionId(frame.toSessionId)
      );
    }
    if (frame.toSessionId === undefined) return true;
    const ownSessionId = this.options.getSessionId?.();
    return ownSessionId === undefined || frame.toSessionId === ownSessionId;
  }

  /**
   * Receipt a terminal outcome without letting the transport take the
   * gate down with it.
   *
   * These run inside loops that have already removed entries from the
   * held set: a throw partway through would strand every message after it
   * with no receipt and no way for the user to reach it — the exact
   * silent loss the receipts exist to prevent.
   */
  private report(
    frame: PeerUserFrame,
    status:
      | 'held'
      | 'denied'
      | 'refused'
      | 'expired'
      | 'delivered'
      | 'misaddressed',
  ): Promise<void> {
    try {
      return Promise.resolve(this.options.reportStatus?.(frame, status));
    } catch (error) {
      debugLogger.debug(
        `reportStatus(${status}) threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return Promise.resolve();
    }
  }

  /**
   * Undo the repeat record an admitted message left, when the gate went on
   * to settle it as something the far model never saw.
   *
   * Admission records a body before the gate decides what to do with it,
   * so every terminal that is not a delivery or a hold leaves a record for
   * content that never arrived — and the sender's honest retry then comes
   * back `duplicate`, a verdict whose whole premise is that the far side
   * already has it. Keyed exactly as admission keyed it, or it is a
   * silent no-op.
   */
  private forgetAdmittedBody(frame: PeerUserFrame, origin: PeerOrigin): void {
    this.admission.forgetBody(
      peerSenderKey(frame, origin),
      frame.message.content,
      frame.msgId,
    );
  }

  /** Undo an admitted queued message that was invalidated outside the gate. */
  forgetAdmittedMessage(senderKey: string, messageId: string): void {
    this.admission.forgetMessage(senderKey, messageId);
  }

  /**
   * Turn a message away without the model or the user ever seeing it, and
   * say so to both audiences.
   *
   * Two of the three reasons are decided above policy; `queue-full` is
   * decided below it, when a buffer the message was already accepted into
   * had no room. What they share is that nothing was *decided about the
   * message*, which is why none of them leaves a tombstone: a sender that
   * waits and retries should find the same gate it would have found if it
   * had waited in the first place.
   *
   * Both reporters are best-effort and neither may take the gate down,
   * for the same reason `report` is wrapped: this runs on the arrival
   * path of every message.
   */
  private drop(
    frame: PeerUserFrame,
    origin: PeerOrigin,
    reason: PeerDropReason,
  ): GateDecision {
    debugLogger.debug(`dropped peer message ${frame.msgId} (${reason})`);
    try {
      this.options.reportDropped?.(frame, reason, origin);
    } catch (error) {
      debugLogger.debug(`reportDropped(${reason}) threw: ${describe(error)}`);
    }
    try {
      this.options.onDropped?.(frame, origin, reason);
    } catch (error) {
      debugLogger.debug(`onDropped(${reason}) threw: ${describe(error)}`);
    }
    return 'dropped';
  }

  /** Hand a message to the session, reporting whether it landed. */
  private tryDeliver(frame: PeerUserFrame, origin: PeerOrigin): boolean {
    try {
      this.options.deliver(frame, origin);
      return true;
    } catch (error) {
      debugLogger.error(
        `deliver threw for ${frame.msgId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  /**
   * How long `entry` has been parked: the larger of the wall-clock and
   * monotonic elapsed times.
   *
   * Neither clock alone is right. The wall clock is what a suspended
   * machine advances -- CLOCK_MONOTONIC does not tick across suspend, so
   * a monotonic-only age would keep a message parked through a two-hour
   * sleep. But the wall clock also moves when nothing elapsed: a
   * backward NTP correction of an hour would stretch a five-minute hold
   * past sixty, and a step over ~24.8 days pushes the re-armed delay
   * beyond setTimeout's range.
   *
   * Taking the larger keeps the suspend case working and makes a
   * backward step a no-op, at the cost of treating a forward step as
   * elapsed time -- which is the conservative direction, and in any case
   * a forward step is indistinguishable from a suspend from in here.
   */
  private ageOf(entry: HeldMessage): number {
    const wall = Date.now() - entry.heldAt;
    if (entry.monotonicAt === undefined) return wall;
    return Math.max(wall, performance.now() - entry.monotonicAt);
  }

  /**
   * Settle every message whose hold has run out.
   *
   * Expiry is judged against the lifetime configured *now*, not the one
   * in force when each message arrived: shortening the setting expires a
   * backlog that is already too old, and lengthening it gives the
   * backlog the longer window. Either reading is defensible; this one
   * has the property that what `/peers` shows as remaining is what
   * actually happens.
   */
  private expireOverdue(): void {
    if (this.held.length === 0) return;
    const survivors: HeldMessage[] = [];
    const expired: HeldMessage[] = [];
    for (const entry of this.held) {
      const expiryMs = this.getHeldExpiryMs(entry.frame.toSessionId);
      (expiryMs !== null && this.ageOf(entry) >= expiryMs
        ? expired
        : survivors
      ).push(entry);
    }
    if (expired.length === 0) return;

    this.held.length = 0;
    this.held.push(...survivors);
    for (const entry of expired) {
      debugLogger.debug(
        `held peer message ${entry.frame.msgId} expired after ` +
          `${this.ageOf(entry)} ms (session ${
            entry.frame.toSessionId ?? 'unpinned'
          } holds for ${this.getHeldExpiryMs(entry.frame.toSessionId)} ms)`,
      );
      this.forgetAdmittedBody(entry.frame, originOf(entry));
      this.recordSettled(entry.frame.msgId, 'expired');
      void this.report(entry.frame, 'expired');
    }
    this.notifyHeldChange();
    // Every entry point sweeps, and several of them return without
    // touching the buffer afterwards (`decide` answering 'gone',
    // `admit`'s non-hold paths). Without this a survivor's own deadline
    // would wait on the next unrelated frame, or on a stale timer.
    this.rescheduleExpiry();
  }

  /**
   * Arm the timer for whichever message expires first, or clear it when
   * nothing is waiting and when holds do not expire.
   *
   * Called after every change to the buffer. Unref'd: a session with a
   * message parked should still be able to exit, and shutdown settles
   * the backlog anyway.
   */
  private rescheduleExpiry(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (this.shuttingDown) return;
    // The soonest deadline across entries, each against its own session's
    // lifetime: in a process hosting several sessions, the oldest message
    // is not necessarily the next to expire.
    let remaining: number | null = null;
    for (const entry of this.held) {
      const expiryMs = this.getHeldExpiryMs(entry.frame.toSessionId);
      if (expiryMs === null) continue;
      const left = expiryMs - this.ageOf(entry);
      if (remaining === null || left < remaining) remaining = left;
    }
    if (remaining === null) return;

    // Scanned rather than read from `held[0]`: a failed release re-parks
    // an entry keeping its original timestamp, so the buffer is not
    // reliably oldest-first and the head can carry a later deadline.
    //
    // Never negative, and never zero: a zero-delay timer that fires
    // inside the same tick as the change that armed it would recurse.
    // Never above setTimeout's 32-bit ceiling either, where Node clamps
    // to 1 ms and the callback re-arms the same oversized delay.
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, remaining));
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.expireOverdue();
      this.rescheduleExpiry();
    }, delay);
    this.expiryTimer.unref?.();
  }

  private notifyHeldChange(): void {
    try {
      this.options.onHeldChange?.(this.held);
    } catch (error) {
      debugLogger.debug(
        `onHeldChange threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function originOf(entry: HeldMessage): PeerOrigin {
  return {
    selfSent: entry.selfSent === true,
    ...(entry.controller ? { controller: entry.controller } : {}),
  };
}

/**
 * The same entry with the cause a fresh evaluation gave it, keeping the
 * object identity when nothing changed so observers can compare by
 * reference.
 */
function withCause(entry: HeldMessage, decision: PolicyDecision): HeldMessage {
  if (decision.policy !== 'hold') return entry;
  const { cause, scope } = decision;
  if (cause === entry.cause && scope === entry.policyScope) return entry;
  const { policyScope: _dropped, ...rest } = entry;
  return scope === undefined
    ? { ...rest, cause }
    : { ...rest, cause, policyScope: scope };
}

/**
 * One-line explanation of why a message is parked, for the UI.
 *
 * The scope, when known, names who set the policy: a user who never
 * touched the key should not read "your setting".
 */
export function describeHoldCause(
  cause: HoldCause,
  scope?: PolicyScope,
): string {
  switch (cause) {
    case 'explicit-setting':
      switch (scope) {
        case 'workspace':
          return 'this repository\'s settings hold messages from other sessions (agents.crossSessionInbound is "hold" in workspace settings)';
        case 'system':
          return 'a system setting holds messages from other sessions (agents.crossSessionInbound is "hold" in system settings)';
        default:
          return 'your crossSessionInbound setting is "hold"';
      }
    case 'mode-mismatch':
      return 'the sender and this session are in different review modes: one reviews each action and the other can apply some without per-action review';
    case 'no-mode-asserted':
      return 'the sender did not say whether it reviews each action';
    case 'mode-unknown':
      return "this session's approval mode could not be determined";
    case 'policy-unreadable':
      switch (scope) {
        case 'workspace':
          return "the agents.crossSessionInbound value in this repository's workspace settings could not be read";
        case 'system':
          return 'the agents.crossSessionInbound value in system settings could not be read';
        default:
          return 'your crossSessionInbound setting could not be read';
      }
    default: {
      const exhaustive: never = cause;
      return exhaustive;
    }
  }
}
