/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Server side of same-machine peer messaging: one UNIX domain socket per
 * session, accepting NDJSON frames.
 *
 * Access control is filesystem permissions plus a connection token. The
 * socket directory is 0700 and the socket itself is 0600, so only this
 * uid can connect; when `requiredToken` is set, a connection must also
 * present it on its first line before any frame is read, which narrows
 * "can reach the socket path" to "can read this session's 0600 registry
 * record" and is what a permissionless transport (a named pipe) will rely
 * on entirely. A second token, `childToken`, goes only to processes this
 * session spawns, and is the one fact about a sender the inbox can vouch
 * for: a connection that presents it was opened by something this session
 * itself started. A third kind, a controller grant, is minted by the user
 * outside any session and handed to one program; it vouches for something
 * different — not that this session started the process, but that the
 * user chose to let it drive their sessions (see `peer-controllers.ts`).
 * Beyond those, a token authenticates the connection, not
 * the sender: Node cannot read `SO_PEERCRED` without a native addon, so a
 * frame's claimed `from` is still unauthenticated and kept only for reply
 * routing — any process holding a token can write any `from` it likes.
 * Everything downstream is built on that assumption: the inbound gate
 * decides whether a message may act, and the envelope identifies the
 * transport-authenticated origin and its exact authority.
 *
 * 日本語
 * 同一マシン上のピアメッセージングのサーバー側: セッションごとに 1 つの UNIX ドメインソケットを
 * 持ち、NDJSON フレームを受け付ける。
 *
 * アクセス制御はファイルシステムのパーミッションと接続トークンの 2 つ。ソケットのディレクトリは
 * 0700、ソケット自体は 0600 なので、接続できるのは同じ uid だけ。`requiredToken` が設定されて
 * いれば、接続はフレームを読まれる前に 1 行目でそれを提示しなければならない。これにより
 * 「ソケットパスに到達できる」が「このセッションの 0600 のレジストリレコードを読める」に絞られ、
 * パーミッションの無いトランスポート（名前付きパイプ）はこれに全面的に頼ることになる。
 * 2 つ目のトークン `childToken` はこのセッションが起動したプロセスにだけ渡され、受信箱が送信者に
 * ついて保証できる唯一の事実になる（それを提示した接続は、このセッション自身が起動した何かが
 * 開いたもの）。3 つ目の種類であるコントローラー許可（controller grant）は、ユーザーがセッションの
 * 外で発行し 1 つのプログラムに渡すもので、保証する内容が異なる。このセッションがそのプロセスを
 * 起動したことではなく、ユーザーがそれに自分のセッションを操作させると選んだことを保証する
 * （`peer-controllers.ts` 参照）。
 * それら以外では、トークンが認証するのは接続であって送信者ではない。Node はネイティブアドオン
 * なしでは `SO_PEERCRED`（接続相手の資格情報）を読めないので、フレームが主張する `from` は
 * 依然として未認証で、返信ルーティングのためだけに保持される。トークンを持つプロセスなら
 * どんな `from` でも書ける。下流はすべてこの前提で作られている: 受信ゲートはメッセージに
 * 行動させてよいかを決め、エンベロープはトランスポートで認証された発信元とその正確な権限を示す。
 */

// 【補足】このファイルの役割: ピアメッセージングの受信箱（inbox）= UNIX ソケットサーバー。
// - startPeerInbox(): 候補パスを順に試してソケットをバインドし、接続ごとに
//   「認証行チェック → 行分割 → parsePeerFrame → onFrame コールバック」を行う。
//   呼び出し元: packages/cli/src/peerMessaging/peer-messaging.ts。onFrame の先で
//   inbound-gate.ts（受信ゲート）が受理・保留・拒否を判断する。
// - バインド失敗の分類（PeerInboxFailureCause）と、UI 表示用の説明文（describePeerInboxFailure）。
//   packages/cli/src/ui/commands/peers-command.ts や AppContainer.tsx が表示する。
// - 孤児ソケットの掃除（sweepOrphanSockets / sweepOrphanSocketDirs）: クラッシュしたセッションが
//   残したソケットファイルやディレクトリを、確実に死んでいる場合だけ削除する。
// 防御的な設計（接続数上限・行長上限・行期限・トークンの定数時間比較）が多いのは、
// 同一ユーザーの別プロセスでも信頼しない前提だから。

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isPidAlive } from '../utils/process-liveness.js';
import type { PeerControllerIdentity } from './peer-controllers.js';
import {
  MAX_FRAME_BYTES,
  parsePeerAuthLine,
  parsePeerFrame,
  type PeerFrame,
} from './peer-frames.js';
import {
  isLocalIpcPath,
  MAX_SOCKET_PATH_BYTES,
  resolvePeerSocketCandidates,
  SOCKET_DIR_NAME,
} from './socket-path.js';
import { probePeerSocketVerdict } from './uds-client.js';

const debugLogger = createDebugLogger('PEER_IPC');

const SOCKET_DIR_MODE = 0o700;
const SOCKET_MODE = 0o600;

// An empty fallback directory may be between mkdir and listen in another
// session. A normal bind takes milliseconds; a minute keeps that window safe
// while still letting later sessions collect directories left by a crash.
// 空のフォールバックディレクトリは、別セッションが mkdir と listen の間にいる最中かもしれない。
// 通常のバインドは数ミリ秒で終わる。1 分あればその隙間を安全に保ちつつ、クラッシュで
// 残されたディレクトリを後続セッションが回収できる。
const EMPTY_FALLBACK_DIR_GRACE_MS = 60_000;

/**
 * How many sweep probes run at once. Each one holds a file descriptor
 * until it connects or times out, so this is an fd-pressure knob, not a
 * correctness bound: every batch runs, however many there are. Exported
 * so tests can size their fixtures to span more than one batch whatever
 * this is tuned to.
 *
 * 日本語
 * 掃除（sweep）時に同時実行するプローブの数。各プローブは接続かタイムアウトまで fd を
 * 保持するので、これは fd 圧迫の調整つまみであって正しさの境界ではない（バッチがいくつあっても
 * すべて実行される）。どんな値に調整されてもテストのフィクスチャが複数バッチにまたがる
 * サイズにできるよう export している。
 */
export const SWEEP_BATCH_SIZE = 16;

/**
 * Most peers connected at once.
 *
 * A sender opens one connection per message and hangs up, so anything past
 * a handful is a bug or a flood. Without a ceiling, a same-uid process can
 * hold open as many connections as it likes and take this session's file
 * descriptors with it.
 *
 * 日本語
 * 同時に接続できるピアの最大数。
 *
 * 送信者はメッセージ 1 通ごとに接続を開いて切るので、数本を超えるのはバグか洪水攻撃。
 * 上限がないと、同じ uid のプロセスが好きなだけ接続を開いたままにし、このセッションの
 * ファイルディスクリプタを奪えてしまう。
 */
export const MAX_PEER_CONNECTIONS = 64;

/**
 * How long a connection may go without completing a line before it is
 * dropped.
 *
 * Measured from connect to the auth line, and from there to each
 * successfully parsed frame — never reset by a lone byte, and never by a
 * line that failed to parse. An idle timer that any byte resets can be
 * held open forever by a peer dribbling one byte at a time under the
 * 1 MiB cap; so can a line deadline, by a peer writing one junk line per
 * deadline. Only progress re-arms this one. A sender writes its frame
 * and hangs up, so a legitimate connection never comes near it.
 *
 * 日本語
 * 1 行を完成させないまま接続を維持できる時間。超えると切断する。
 *
 * 接続から認証行まで、そしてそこから正常に解析できた各フレームまでを測る。単発のバイトや、
 * 解析に失敗した行ではリセットしない。任意のバイトでリセットされる無通信タイマーは、1 MiB の
 * 上限内で 1 バイトずつ小出しにするピアに永遠に保持されうる。行ごとの期限も、期限ごとにゴミ行を
 * 1 行書くピアに同じことをされうる。この期限を再設定するのは「進捗」だけ。送信者はフレームを
 * 書いて切断するので、正当な接続がこれに近づくことはない。
 */
export const LINE_DEADLINE_MS = 30_000;

/**
 * Why the inbox could not bind, in terms a user can act on.
 *
 * - `non_local`: the configured path is not an absolute local path.
 * - `unsupported_platform`: automatic inbox paths are unavailable here.
 * - `not_directory`: something that is not a directory (a file, a
 *   symlink) sits where the socket directory should be.
 * - `foreign_owner`: the socket directory belongs to another uid.
 * - `permission`: this user cannot create, enter or lock down the socket
 *   directory.
 * - `missing_ancestor`: a parent of the socket directory does not exist.
 * - `path_too_long`: the path exceeds what `sun_path` can hold.
 * - `sibling_too_long`: the path is in use or could not be verified free,
 *   and the `<pid>-<8hex>.sock` alternative does not fit `sun_path`. The
 *   requested path itself is within the limit.
 * - `bind_failed`: `listen()` failed for another reason (the errno is in
 *   `detail`).
 * - `chmod_failed`: the socket could not be restricted to 0600.
 * - `unknown`: anything else; `detail` carries the error.
 *
 * 日本語
 * 受信箱がバインドできなかった理由（ユーザーが対処できる言葉で）。
 *
 * - `non_local`: 設定されたパスが絶対ローカルパスではない。
 * - `unsupported_platform`: この環境では自動の受信箱パスが使えない。
 * - `not_directory`: ソケットディレクトリがあるべき場所に、ディレクトリ以外のもの
 *   （ファイルやシンボリックリンク）がある。
 * - `foreign_owner`: ソケットディレクトリが別の uid の所有。
 * - `permission`: このユーザーではソケットディレクトリの作成・進入・権限の絞り込みができない。
 * - `missing_ancestor`: ソケットディレクトリの親が存在しない。
 * - `path_too_long`: パスが `sun_path` に収まる長さを超えている。
 * - `sibling_too_long`: パスが使用中か空きを確認できず、代替の `<pid>-<8hex>.sock` が
 *   `sun_path` に収まらない。要求されたパス自体は上限内。
 * - `bind_failed`: `listen()` が別の理由で失敗した（errno は `detail` に入る）。
 * - `chmod_failed`: ソケットを 0600 に制限できなかった。
 * - `unknown`: それ以外。`detail` にエラーが入る。
 */
export type PeerInboxFailureCause =
  | 'non_local'
  | 'unsupported_platform'
  | 'not_directory'
  | 'foreign_owner'
  | 'permission'
  | 'missing_ancestor'
  | 'path_too_long'
  | 'sibling_too_long'
  | 'bind_failed'
  | 'chmod_failed'
  | 'unknown';

// 【補足】バインド失敗の記録。lastStartFailure に保存され、UI（起動時の警告や /peers）に表示される。
export interface PeerInboxStartFailure {
  cause: PeerInboxFailureCause;
  /**
   * The first candidate tried: exactly the requested path when one is
   * explicit; otherwise derived from `XDG_RUNTIME_DIR` when set, or from a
   * tmpdir nonce this process minted. Later fallbacks and sibling names are
   * never reported. The name actually attempted stays in `detail`, which
   * carries Node's errno message verbatim.
   *
   * 日本語
   * 最初に試した候補。明示指定があればそのパスそのもの。なければ `XDG_RUNTIME_DIR` が
   * 設定されていればそこから、そうでなければこのプロセスが生成した tmpdir のノンスから導いたもの。
   * 後続のフォールバックや兄弟名は報告しない。実際に試した名前は `detail` に残り、そこには
   * Node の errno メッセージがそのまま入る。
   */
  socketPath: string;
  /** The underlying error, for logs. （ログ用の元のエラー。） */
  detail: string;
  /** What the user can do about it. （ユーザーが取れる対処。） */
  hint: string;
  /** How many candidate paths were tried before giving up. （諦めるまでに試した候補パスの数。） */
  attempts: number;
}

/**
 * The failure that turned messaging off for this session, if any.
 *
 * A session that cannot bind its inbox is not broken — it carries on —
 * but it is unreachable, and the only symptom of that is peers reporting
 * it absent. So the failure is kept where the UI can show it at startup
 * and where `/peers` can repeat it, instead of living only in a debug
 * log nobody has on. Cleared by a successful bind.
 *
 * 日本語
 * このセッションのメッセージングを無効にした失敗（あれば）。
 *
 * 受信箱をバインドできないセッションは壊れているわけではなく動き続けるが、到達不能になる。
 * その唯一の症状は、ピアから「いない」と報告されることだけ。そこで失敗を、誰も有効にしていない
 * デバッグログだけに残すのではなく、起動時に UI が表示でき `/peers` が繰り返し示せる場所に
 * 保持する。バインドに成功するとクリアされる。
 */
// 【補足】モジュールスコープの変数（プロセス内で 1 つ）。getLastPeerInboxFailure() で読まれる。
// 呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx、peers-command.ts、acpAgent.ts。
let lastStartFailure: PeerInboxStartFailure | null = null;

export function getLastPeerInboxFailure(): PeerInboxStartFailure | null {
  return lastStartFailure;
}

/** One line for a human: what failed, where, and what to do. （人間向けの 1 行: 何がどこで失敗し、どうすればよいか。） */
export function describePeerInboxFailure(
  failure: PeerInboxStartFailure,
): string {
  const where = path.dirname(failure.socketPath);
  const attempts =
    failure.attempts > 1 ? ` Tried ${failure.attempts} candidate paths.` : '';
  switch (failure.cause) {
    case 'non_local':
      return `the socket path "${failure.socketPath}" is not an absolute local path. ${failure.hint}${attempts}`;
    case 'unsupported_platform':
      return `cross-session messaging is not available on this platform. ${failure.hint}${attempts}`;
    case 'not_directory':
      return `"${where}" could not be created or is not a plain directory (${failure.detail}). ${failure.hint}${attempts}`;
    case 'foreign_owner':
      return `"${where}" belongs to another user. ${failure.hint}${attempts}`;
    case 'permission':
      return `this user cannot create or lock down "${where}" (${failure.detail}). ${failure.hint}${attempts}`;
    case 'missing_ancestor':
      return `a parent of "${where}" does not exist. ${failure.hint}${attempts}`;
    case 'path_too_long':
      return `"${failure.socketPath}" is longer than the ${MAX_SOCKET_PATH_BYTES}-byte socket path limit. ${failure.hint}${attempts}`;
    case 'sibling_too_long':
      // Deliberately not the path_too_long sentence: this path fits, and
      // telling the user it is over a limit they can measure it against
      // is a claim they can disprove. What does not fit is the name we
      // would move aside to.
      // あえて path_too_long の文は使わない。このパスは収まっており、ユーザーが自分で測れる上限を
      // 超えていると伝えれば、反証可能な主張になってしまう。収まらないのは、退避先として使う名前の方。
      return `the socket path "${failure.socketPath}" is in use or could not be verified free, and the alternative name needed to work around it would exceed the ${MAX_SOCKET_PATH_BYTES}-byte socket path limit. ${failure.hint}${attempts}`;
    case 'bind_failed':
      return `the socket could not be bound at "${failure.socketPath}" (${failure.detail}). ${failure.hint}${attempts}`;
    case 'chmod_failed':
      return `the socket at "${failure.socketPath}" could not be restricted to this user (${failure.detail}). ${failure.hint}${attempts}`;
    default:
      return `${failure.detail} (at "${failure.socketPath}"). ${failure.hint}${attempts}`;
  }
}

const HINT_RUNTIME_DIR =
  'Set XDG_RUNTIME_DIR (or TMPDIR) to a directory you own, then restart.';

// 【補足】セットアップ中に自前で検出した失敗（errno 由来でないもの）を、原因区分とヒント付きで
// 投げるための内部例外。classify() が PeerInboxStartFailure に変換する。
class InboxSetupError extends Error {
  constructor(
    readonly failureCause: PeerInboxFailureCause,
    message: string,
    readonly hint: string = HINT_RUNTIME_DIR,
  ) {
    super(message);
    this.name = 'InboxSetupError';
  }
}

/** Map an errno from mkdir/lstat/chmod/listen onto a cause and a hint. （mkdir/lstat/chmod/listen の errno を原因区分とヒントに対応付ける。） */
function classify(error: unknown, socketPath: string): PeerInboxStartFailure {
  if (error instanceof InboxSetupError) {
    return {
      cause: error.failureCause,
      socketPath,
      detail: error.message,
      hint: error.hint,
      attempts: 1,
    };
  }
  const code = (error as NodeJS.ErrnoException)?.code;
  const detail = describe(error);
  const base = { socketPath, detail, attempts: 1 };
  switch (code) {
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return { ...base, cause: 'permission', hint: HINT_RUNTIME_DIR };
    case 'ENOENT':
      return { ...base, cause: 'missing_ancestor', hint: HINT_RUNTIME_DIR };
    // mkdir(recursive) reports a file in the way as EEXIST, not ENOTDIR.
    // mkdir（recursive）は、途中にファイルがある場合を ENOTDIR ではなく EEXIST で報告する。
    case 'EEXIST':
    case 'ENOTDIR':
    case 'ELOOP':
      return {
        ...base,
        cause: 'not_directory',
        hint: 'Remove it, or set XDG_RUNTIME_DIR to a directory you own, then restart.',
      };
    case 'ENAMETOOLONG':
      return {
        ...base,
        cause: 'path_too_long',
        hint: 'Set XDG_RUNTIME_DIR or TMPDIR to a shorter directory, then restart.',
      };
    default:
      return { ...base, cause: 'unknown', hint: HINT_RUNTIME_DIR };
  }
}

// 【補足】mkdir の ENOENT は「親が無い」とは限らない。親が lstat できるなら、実際は権限などで
// 作れなかったと判断して 'permission' に読み替える。
async function classifyMkdirFailure(
  error: unknown,
  socketPath: string,
  socketDir: string,
): Promise<PeerInboxStartFailure> {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
    try {
      await fs.lstat(path.dirname(socketDir));
      return classify(
        new InboxSetupError('permission', describe(error)),
        socketPath,
      );
    } catch {
      // The parent really is absent, so the original ENOENT is accurate.
      // 親が本当に存在しないので、元の ENOENT が正確。
    }
  }
  return classify(error, socketPath);
}

/**
 * Only `<digits>.sock`, or the `<digits>-<8 hex>.sock` sibling a PID
 * collision forces, is a socket this code created.
 *
 * Same strictness as the session registry's filename guard, for the same
 * reason: a lenient match would let the sweep delete a file it never
 * wrote. The optional suffix is matched exactly so the sweep reaps a
 * sibling left by a crash the same way it reaps a plain one.
 *
 * 日本語
 * このコードが作ったソケットとみなすのは `<数字>.sock` か、PID 衝突で使う
 * `<数字>-<8桁16進>.sock` の兄弟名だけ。
 *
 * セッションレジストリのファイル名ガードと同じ厳しさで、理由も同じ: 緩い照合だと、掃除処理が
 * 自分で書いていないファイルを削除しかねない。オプションの接尾辞を正確に照合するので、
 * クラッシュで残った兄弟名も通常名と同じように回収できる。
 */
const SOCKET_FILENAME = /^\d+(-[0-9a-f]{8})?\.sock$/;

/** The PID a socket filename is keyed by, or null if it is not ours. （ソケットファイル名のキーとなる PID。自分たちのものでなければ null。） */
function pidOfSocketFilename(name: string): number | null {
  if (!SOCKET_FILENAME.test(name)) return null;
  const pid = Number.parseInt(name.split(/[-.]/)[0]!, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * The one classification for "the path is in use or could not be verified
 * free, and the sibling name does not fit `sun_path`".
 *
 * Both producers -- the pre-bind probe and the raced `EADDRINUSE` retry --
 * go through here, so the two orderings cannot report the same condition
 * differently.
 *
 * 日本語
 * 「パスが使用中か空きを確認できず、兄弟名が `sun_path` に収まらない」の唯一の分類。
 *
 * 生成元の 2 つ（バインド前のプローブと、競合した `EADDRINUSE` の再試行）はどちらもここを
 * 通るので、処理順が違っても同じ状況を異なる形で報告することはない。
 */
function siblingOverflowFailure(socketPath: string): PeerInboxStartFailure {
  return classify(
    new InboxSetupError(
      'sibling_too_long',
      `${socketPath} is in use or could not be verified free and a sibling name would exceed sun_path`,
      'Set XDG_RUNTIME_DIR or TMPDIR to a shorter directory, then restart.',
    ),
    socketPath,
  );
}

/**
 * A sibling path for `socketPath`, keyed by the same PID but distinct.
 *
 * Used when the PID-keyed path is in use or cannot be verified free. A
 * live listener can arise when two PID namespaces share a runtime
 * directory and both sessions get the same PID. Returns null when the
 * sibling would not fit in `sun_path`, so the caller falls through to the
 * next candidate rather than binding something that cannot work.
 *
 * 日本語
 * `socketPath` の兄弟パス。同じ PID をキーにしつつ別名にしたもの。
 *
 * PID をキーにしたパスが使用中か、空きを確認できないときに使う。生きたリスナーが既にいる
 * 状況は、2 つの PID 名前空間（コンテナ等）がランタイムディレクトリを共有し、両セッションが
 * 同じ PID を得たときに起こりうる。兄弟名が `sun_path` に収まらなければ null を返し、
 * 呼び出し側は動かないものをバインドする代わりに次の候補へ進む。
 */
function siblingSocketPath(socketPath: string): string | null {
  const dir = path.dirname(socketPath);
  const base = path.basename(socketPath, '.sock').split('-')[0]!;
  const sibling = path.join(
    dir,
    `${base}-${randomBytes(4).toString('hex')}.sock`,
  );
  return Buffer.byteLength(sibling) <= MAX_SOCKET_PATH_BYTES ? sibling : null;
}

/** The fallback directories `resolvePeerSocketCandidates` mints. （`resolvePeerSocketCandidates` が生成するフォールバックディレクトリ名のパターン。） */
const NONCE_DIRNAME = new RegExp(`^${SOCKET_DIR_NAME}-[0-9a-f]{16}$`);

// 【補足】startPeerInbox() の設定。CLI の peer-messaging.ts が組み立てて渡す。
export interface PeerInboxOptions {
  /**
   * Bind exactly here instead of trying this process's candidate paths
   * in order. Tests use it; production leaves it unset so an unusable
   * runtime directory falls back instead of turning messaging off.
   *
   * 日本語
   * このプロセスの候補パスを順に試す代わりに、正確にここへバインドする。テストが使う。
   * 本番では未設定にし、使えないランタイムディレクトリがあってもメッセージングを無効に
   * せずフォールバックさせる。
   */
  socketPath?: string;
  /**
   * When set, a connection's first line must be an auth line presenting
   * exactly this token; anything else drops the connection unread. Unset
   * admits every connection, which only tests use.
   *
   * 日本語
   * 設定時は、接続の 1 行目がこのトークンそのものを提示する認証行でなければならず、それ以外は
   * 読まずに接続を切る。未設定ならすべての接続を受け入れる（テストでのみ使用）。
   */
  requiredToken?: string;
  /**
   * A second token the auth line may present instead of `requiredToken`.
   * Never published: it reaches only the processes this session spawns,
   * so a connection that authenticates with it is known to come from one
   * of them, and `onFrame` is told so. Ignored unless `requiredToken` is
   * set — without an admission requirement there is nothing to tell apart.
   *
   * 日本語
   * 認証行が `requiredToken` の代わりに提示してよい 2 つ目のトークン。公開されることはなく、
   * このセッションが起動したプロセスにだけ届く。よってこれで認証した接続はそのいずれかから来た
   * と分かり、`onFrame` にもそう伝えられる。`requiredToken` が設定されていなければ無視する
   * （入場要件がなければ区別すべきものもない）。
   */
  childToken?: string;
  /**
   * Resolve a presented token to a controller grant the user minted, or
   * undefined when it is not one.
   *
   * A function rather than a list of tokens because the answer must be
   * current: grants live in a file the user edits with
   * `qwen sessions controllers`, and reading it at authentication and at
   * bounded intervals while a controller connection remains open is what
   * makes both adding and revoking one take effect without a restart. It
   * must be cheap on a token that is plainly not a grant. It should not
   * throw; one that does is treated as "not a controller".
   *
   * Ignored unless `requiredToken` is set, like `childToken`: without an
   * admission requirement there is nothing to tell apart.
   *
   * 日本語
   * 提示されたトークンを、ユーザーが発行したコントローラー許可に解決する。該当しなければ undefined。
   *
   * トークンの一覧ではなく関数にしているのは、答えが常に最新でなければならないから。許可は
   * ユーザーが `qwen sessions controllers` で編集するファイルに保存されており、認証時と、
   * コントローラー接続が開いている間の一定間隔でそれを読むことで、追加も取り消しも再起動なしで
   * 反映される。明らかに許可でないトークンに対しては安価でなければならない。例外を投げては
   * ならず、投げた場合は「コントローラーではない」として扱う。
   *
   * `childToken` と同様、`requiredToken` が設定されていなければ無視する。
   */
  resolveController?: (presented: string) => PeerControllerIdentity | undefined;
  /**
   * Called for each well-formed frame. Must not throw. `auth` says which
   * token admitted the connection, and is absent when the inbox requires
   * none. `controller` is set only for `auth === 'controller'`, and names
   * the grant that admitted it.
   *
   * 日本語
   * 整形式のフレームごとに呼ばれる。例外を投げてはならない。`auth` は接続を受け入れたトークンの
   * 種類で、受信箱がトークンを要求しない場合は省略される。`controller` は `auth === 'controller'`
   * のときだけ設定され、受け入れた許可を示す。
   */
  onFrame: (
    frame: PeerFrame,
    auth?: PeerConnectionAuth,
    controller?: PeerControllerIdentity,
  ) => void;
  /** Override for tests; production uses {@link LINE_DEADLINE_MS}. （テスト用の上書き。本番は {@link LINE_DEADLINE_MS} を使う。） */
  lineDeadlineMs?: number;
}

/**
 * Which token a connection presented: the published one any peer holds,
 * the child token only this session's own processes were given, or a
 * controller grant the user minted for a program outside any session.
 *
 * 日本語
 * 接続が提示したトークンの種類: 任意のピアが持つ公開トークン（peer）、このセッション自身の
 * プロセスだけに渡した子トークン（child）、セッション外のプログラム向けにユーザーが発行した
 * コントローラー許可（controller）。
 */
export type PeerConnectionAuth = 'peer' | 'child' | 'controller';

/** What {@link authKindOf} concluded about a connection. （{@link authKindOf} が接続について下した結論。） */
interface PeerConnectionCredential {
  kind: PeerConnectionAuth;
  /** Present only for `kind === 'controller'`. （`kind === 'controller'` のときだけ存在する。） */
  controller?: PeerControllerIdentity;
}

// 【補足】startPeerInbox() の戻り値。バインドした実際のパスと、終了処理 close() を持つ。
export interface PeerInbox {
  readonly socketPath: string;
  /** Close the listener, drop live connections, and unlink the socket. （リスナーを閉じ、接続中の接続を切り、ソケットファイルを削除する。） */
  close(): Promise<void>;
}

/**
 * Split an incoming byte stream into frames.
 *
 * Returned as a closure per connection because framing state (the partial
 * line) is per-connection: two peers writing concurrently must not splice
 * their halves together.
 *
 * 日本語
 * 受信したバイトストリームをフレーム（行）に分割する。
 *
 * 接続ごとにクロージャとして返すのは、フレーミング状態（途中までの行）が接続ごとのものだから。
 * 同時に書き込む 2 つのピアの断片をつなぎ合わせてはならない。
 */
// 【補足】クロージャ（closure）: 返された関数が外側の変数 buffer を保持し続ける。Java でいえば
// 状態を持つ小さなクラスのインスタンスを 1 つ作るのに相当する。
// 改行が来るたびに onLine を呼び、改行の無い残りが MAX_FRAME_BYTES を超えたら onOverflow（切断）を呼ぶ。
function createLineReader(
  onLine: (line: string) => void,
  onOverflow: () => void,
): (chunk: string) => void {
  let buffer = '';
  return (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) onLine(line);
      newline = buffer.indexOf('\n');
    }
    // Check what is left *after* draining, so the cap bounds one line and
    // not the arrival pattern: a peer that lands a megabyte of perfectly
    // good frames in a single chunk has not done anything wrong.
    // 行を取り出した「後」の残りを検査する。そうすれば上限が制限するのは 1 行の長さであって
    // 到着パターンではない。正しいフレームを 1 MB 分まとめて 1 チャンクで届けたピアは何も悪くない。
    if (buffer.length > MAX_FRAME_BYTES) {
      buffer = '';
      onOverflow();
    }
  };
}

/**
 * Delete `<pid>.sock` files in `dir` left behind by sessions that are gone.
 *
 * A session that exits cleanly unlinks its own socket; one that is killed
 * cannot, and nothing else removes them, so without this the shared
 * runtime directory grows by one dead file per crash. Sweeping happens at
 * bind time rather than on a timer: the directory only accumulates when a
 * session dies, and a new session starting is the natural moment to
 * notice.
 *
 * Conservative by construction: a file goes only when its PID is
 * *provably* dead. A live PID is left alone even though it may have been
 * recycled onto some unrelated process — a leftover file costs a few
 * bytes, and deleting a live session's socket would make it silently
 * unreachable.
 *
 * "Provably" is meant literally, because `isPidAlive` proves nothing about
 * a PID from another namespace: the probe must come back `dead`, not merely
 * "not alive", and liveness is re-read on the turn of the unlink so the
 * verdict and the deletion cannot straddle a probe's round trip.
 *
 * 日本語
 * `dir` 内に残された、すでにいないセッションの `<pid>.sock` ファイルを削除する。
 *
 * 正常終了したセッションは自分のソケットを削除するが、強制終了されたセッションはできず、他に
 * 削除するものもない。これが無いと共有のランタイムディレクトリはクラッシュのたびに死んだ
 * ファイルが 1 つずつ増えていく。掃除はタイマーではなくバインド時に行う。ディレクトリにゴミが
 * 溜まるのはセッションが死んだときだけで、新しいセッションの起動がそれに気づく自然な機会だから。
 *
 * 構造的に保守的: ファイルを消すのはその PID が「証明可能に」死んでいるときだけ。生きている PID は、
 * 無関係なプロセスに再利用されている可能性があっても残す。残ったファイルのコストは数バイトだが、
 * 生きたセッションのソケットを消すとそのセッションは黙って到達不能になる。
 *
 * 「証明可能に」は文字通りの意味。`isPidAlive` は別の名前空間の PID については何も証明しないので、
 * プローブ結果は単に「生きていない」ではなく `dead` でなければならない。さらに削除の直前に生存を
 * 読み直し、判定と削除がプローブの往復時間をまたがないようにする。
 */
// 【補足】entries を SWEEP_BATCH_SIZE 件ずつに区切り、各バッチ内は Promise.all で並行に処理する
// （バッチ間は順次）。swept は削除できたファイル数で、戻り値になる。
export async function sweepOrphanSockets(
  dir: string,
  selfSocketPath: string,
): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  let swept = 0;
  for (let offset = 0; offset < entries.length; offset += SWEEP_BATCH_SIZE) {
    await Promise.all(
      entries.slice(offset, offset + SWEEP_BATCH_SIZE).map(async (name) => {
        const pid = pidOfSocketFilename(name);
        if (pid === null) return;
        const fullPath = path.join(dir, name);
        if (fullPath === selfSocketPath) return;
        if (isPidAlive(pid)) return;
        // Only a definitive `dead` licenses the unlink. A timed-out or
        // unpermitted probe establishes nothing, and this path deletes a
        // file another namespace's live session may be listening on --
        // where `isPidAlive` is meaningless, the probe is the only guard.
        // 削除を許可するのは確定的な `dead` だけ。タイムアウトや権限不足のプローブは何も確定せず、
        // ここで消すファイルは別の名前空間の生きたセッションが待ち受けているかもしれない。
        // `isPidAlive` が意味を持たない場面では、プローブだけが防御になる。
        if ((await probePeerSocketVerdict(fullPath)) !== 'dead') return;
        // The probe yielded a full round trip, so re-read liveness on the
        // same turn as the delete: the verdict above is about the state
        // before that await, not the state now.
        // プローブは往復 1 回分（await）の間に処理を譲ったので、削除と同じターンで生存を読み直す。
        // 上の判定は await 前の状態についてのもので、今の状態ではない。
        if (isPidAlive(pid)) return;
        try {
          await fs.unlink(fullPath);
          swept += 1;
        } catch {
          // Raced with another session's sweep, or not ours to remove.
          // 別セッションの掃除と競合したか、自分が消すべきものではなかった。
        }
      }),
    );
  }
  if (swept > 0) {
    debugLogger.debug(`swept ${swept} orphaned peer socket(s) from ${dir}`);
  }
  return swept;
}

/**
 * Remove whole fallback directories (`qwen-socks-<nonce>/`) in `parent`
 * whose every socket belongs to a dead process.
 *
 * Each session that falls back to a shared temp directory mints its own
 * nonce-named directory, so a killed session leaves a directory behind,
 * not just a file. Only directories this uid owns, matching the exact
 * name shape, and holding nothing but provably dead sockets are removed;
 * anything else is not ours to reason about.
 *
 * 日本語
 * `parent` 内のフォールバックディレクトリ（`qwen-socks-<nonce>/`）のうち、中のソケットが
 * すべて死んだプロセスのものであるディレクトリを丸ごと削除する。
 *
 * 共有の一時ディレクトリにフォールバックしたセッションは、それぞれノンス名のディレクトリを
 * 作るので、強制終了されたセッションはファイルだけでなくディレクトリも残す。削除するのは、
 * この uid の所有で、名前の形が正確に一致し、証明可能に死んだソケットしか含まないディレクトリ
 * だけ。それ以外は判断する立場にない。
 */
// 【補足】作成直後で空のディレクトリ（別セッションが mkdir〜listen の途中かもしれない）は
// EMPTY_FALLBACK_DIR_GRACE_MS（1 分）の猶予期間内なら残す。
export async function sweepOrphanSocketDirs(
  parent: string,
  selfDir: string,
): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(parent);
  } catch {
    return 0;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let swept = 0;
  for (let offset = 0; offset < entries.length; offset += SWEEP_BATCH_SIZE) {
    await Promise.all(
      entries.slice(offset, offset + SWEEP_BATCH_SIZE).map(async (name) => {
        if (!NONCE_DIRNAME.test(name)) return;
        const dir = path.join(parent, name);
        if (dir === selfDir) return;
        try {
          const stat = await fs.lstat(dir);
          if (!stat.isDirectory()) return;
          if (uid !== null && stat.uid !== uid) return;
          const files = await fs.readdir(dir);
          if (
            files.length === 0 &&
            Date.now() - stat.mtimeMs < EMPTY_FALLBACK_DIR_GRACE_MS
          ) {
            return;
          }
          for (const file of files) {
            const pid = pidOfSocketFilename(file);
            if (pid === null || isPidAlive(pid)) return;
            // Same rule as the file sweep: anything short of a definitive
            // `dead` leaves the whole directory alone.
            // ファイル単位の掃除と同じ規則: 確定的な `dead` 以外が 1 つでもあればディレクトリごと残す。
            if ((await probePeerSocketVerdict(path.join(dir, file))) !== 'dead')
              return;
          }
          // Re-read every PID on the turn of the delete, after the probes
          // above have yielded; one revived socket vetoes the directory.
          // 上のプローブで処理を譲った後なので、削除と同じターンで全 PID を読み直す。
          // 1 つでも生き返ったソケットがあればディレクトリ削除を取りやめる。
          for (const file of files) {
            const pid = pidOfSocketFilename(file);
            if (pid === null || isPidAlive(pid)) return;
          }
          for (const file of files) await fs.unlink(path.join(dir, file));
          await fs.rmdir(dir);
          swept += 1;
        } catch {
          // Raced, or not ours.
          // 競合したか、自分のものではない。
        }
      }),
    );
  }
  if (swept > 0) {
    debugLogger.debug(
      `swept ${swept} orphaned peer socket director${swept === 1 ? 'y' : 'ies'} from ${parent}`,
    );
  }
  return swept;
}

// 【補足】候補パスの種類に応じて掃除方法を選ぶ: 'qwen-socks' ディレクトリ（XDG_RUNTIME_DIR 配下）
// ならファイル単位、'qwen-socks-<nonce>' ならその親ディレクトリでディレクトリ単位の掃除を行う。
function sweepAround(socketPath: string): Promise<number> {
  const dir = path.dirname(socketPath);
  const base = path.basename(dir);
  if (base === SOCKET_DIR_NAME) return sweepOrphanSockets(dir, socketPath);
  if (NONCE_DIRNAME.test(base)) {
    return sweepOrphanSocketDirs(path.dirname(dir), dir);
  }
  return Promise.resolve(0);
}

/**
 * Bind this session's inbox.
 *
 * Tries each candidate path in order (see `resolvePeerSocketCandidates`)
 * and returns null only when every one failed. The failure is then kept
 * for {@link getLastPeerInboxFailure}: a session that cannot be messaged
 * is a degraded session, not a broken one, but its user has to be told
 * why or they will never know it is unreachable.
 *
 * 日本語
 * このセッションの受信箱をバインドする。
 *
 * 各候補パスを順に試し（`resolvePeerSocketCandidates` 参照）、すべて失敗したときだけ null を返す。
 * そのとき失敗は {@link getLastPeerInboxFailure} 用に保持される。メッセージを受け取れない
 * セッションは機能が縮退しているだけで壊れてはいないが、ユーザーに理由を伝えなければ、
 * 到達不能であることに気づく機会がない。
 */
// 【補足】呼び出し元: packages/cli/src/peerMessaging/peer-messaging.ts。
// 成功時は掃除（sweepAround）を投げっぱなし（fire-and-forget）で起動し、PeerInbox を返す。
// `void promise.catch(() => {})` は「結果を待たず、未処理の reject も出さない」ための書き方。
export async function startPeerInbox(
  options: PeerInboxOptions,
): Promise<PeerInbox | null> {
  const candidates =
    options.socketPath !== undefined
      ? [options.socketPath]
      : resolvePeerSocketCandidates();

  let failure: PeerInboxStartFailure | null = null;
  for (const [index, candidate] of candidates.entries()) {
    const result = await bindAt(
      candidate,
      options,
      options.socketPath === undefined,
    );
    if ('inbox' in result) {
      lastStartFailure = null;
      if (index > 0) {
        debugLogger.warn(
          `peer inbox bound at fallback path ${candidate} after ${index} unusable candidate(s)`,
        );
      }
      // Fire-and-forget: a sweep is housekeeping, and nothing about this
      // session's own inbox depends on it. Every candidate matters because
      // a successful earlier path would otherwise leave stale fallback
      // directories untouched.
      // 投げっぱなし: 掃除は後片付けであり、このセッション自身の受信箱は何もそれに依存しない。
      // 全候補を対象にするのは、前の方のパスで成功すると、そうしなければ古いフォールバック
      // ディレクトリが手つかずのまま残るから。
      for (const sweepCandidate of candidates) {
        void sweepAround(sweepCandidate).catch(() => {});
      }
      return result.inbox;
    }
    const attempt = { ...result.failure, attempts: index + 1 };
    debugLogger.warn(
      `peer inbox could not bind at ${candidate} (${attempt.cause}): ${attempt.detail}`,
    );
    // A machine-level refusal is decided before any filesystem call and
    // holds for every candidate alike. Counting the rest would tell a
    // user for whom no path can ever work to go looking for a better
    // one, and would make the count vary with an unrelated environment
    // variable.
    // マシン単位の拒否は、ファイルシステム呼び出しより前に決まり、どの候補にも等しく当てはまる。
    // 残りを数えると、どのパスでも決して動かないユーザーに「もっと良いパスを探せ」と伝えることになり、
    // 件数も無関係な環境変数によって変わってしまう。
    if (attempt.cause === 'unsupported_platform') {
      failure = { ...attempt, attempts: 1 };
      break;
    }
    // Report the FIRST candidate's diagnosis, not the last. It is either
    // the explicit requested path or the preferred environment-derived
    // path; every later candidate is a fallback this process selected or
    // minted, which appears nowhere in configuration and which the user
    // cannot act on. `attempts` keeps counting all of them, so the "Tried N
    // candidate paths." sentence stays true.
    //
    // 日本語
    // 最後ではなく「最初の」候補の診断を報告する。それは明示的に要求されたパスか、環境変数由来の
    // 優先パスのどちらか。後続の候補はこのプロセスが選んだり生成したりしたフォールバックで、設定の
    // どこにも現れず、ユーザーは対処できない。`attempts` は全候補を数え続けるので、
    // 「Tried N candidate paths.」の文は正しいままになる。
    if (failure === null) {
      failure = attempt;
    } else {
      failure.attempts = index + 1;
    }
    // A non-local or over-long path is a property of that candidate, not
    // of the machine; the next candidate is worth trying. A bind that
    // failed for another reason usually is too. Only an explicit path
    // has no next.
    // 非ローカルや長すぎるパスはその候補の性質であってマシンの性質ではないので、次の候補を
    // 試す価値がある。他の理由で失敗したバインドもたいていそう。次が無いのは明示パスの場合だけ。
  }

  if (failure) {
    lastStartFailure = failure;
    debugLogger.error(
      `cross-session messaging is OFF for this session: ${describePeerInboxFailure(failure)}`,
    );
  }
  return null;
}

// 【補足】1 つの候補パスへのバインドを試みる。戻り値は成功（{ inbox }）か失敗（{ failure }）の
// ユニオン型で、呼び出し側は `'inbox' in result` で判別する。処理手順:
//   1. 非ローカルパス・長すぎるパスを拒否
//   2. ディレクトリを 0700 で作成し、実ディレクトリかつ自分の所有であることを lstat で確認、chmod で 0700 を強制
//   3. 既存ソケットをプローブし、確実に dead でなければ兄弟名に切り替え、古いファイルを unlink
//   4. net.createServer で接続ハンドラ（認証 → 行分割 → parsePeerFrame → onFrame）を設定
//   5. listen。EADDRINUSE の競合なら兄弟名で 1 回だけ再試行
//   6. ソケットファイルを chmod 0600。失敗したらソケットごと破棄
//   7. server.unref() してイベントループを引き止めないようにし、close() 付きの PeerInbox を返す
// automaticPath は「明示指定ではなく自動候補か」（Windows で自動パスを unsupported_platform 扱いにするため）。
async function bindAt(
  requestedPath: string,
  options: PeerInboxOptions,
  automaticPath: boolean,
): Promise<{ inbox: PeerInbox } | { failure: PeerInboxStartFailure }> {
  // Moves to a sibling name when the PID-keyed path is not definitively
  // dead. `socketPath` is what gets bound and what a successful inbox
  // reports; `requestedPath` is what a *failure* reports, because the
  // sibling is a name this process minted (see
  // `PeerInboxStartFailure.socketPath`).
  // PID をキーにしたパスが確定的に dead でないときは兄弟名へ移る。`socketPath` は実際に
  // バインドし、成功した受信箱が報告するパス。`requestedPath` は「失敗時」に報告するパス
  // （兄弟名はこのプロセスが生成した名前なので。`PeerInboxStartFailure.socketPath` 参照）。
  let socketPath = requestedPath;
  if (!isLocalIpcPath(socketPath)) {
    const unsupportedPlatform = automaticPath && process.platform === 'win32';
    return {
      failure: classify(
        new InboxSetupError(
          unsupportedPlatform ? 'unsupported_platform' : 'non_local',
          unsupportedPlatform
            ? 'automatic peer inbox paths are not supported on Windows'
            : `refusing to bind a non-local IPC path: ${socketPath}`,
          unsupportedPlatform
            ? 'Disable cross-session messaging for this session.'
            : 'Use an absolute local path.',
        ),
        requestedPath,
      ),
    };
  }
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    return {
      failure: classify(
        Object.assign(new Error(`${socketPath} exceeds sun_path`), {
          code: 'ENAMETOOLONG',
        }),
        requestedPath,
      ),
    };
  }

  const socketDir = path.dirname(socketPath);
  // If every candidate fails after creating its directory, the success-path
  // sweep never runs. Remove it immediately when empty; a directory holding
  // someone's live socket is never touched, and losing the race to another
  // session's sweep is not an error worth reporting.
  // 全候補がディレクトリ作成後に失敗すると、成功時の掃除は実行されない。そこで空なら即座に削除する。
  // 誰かの生きたソケットを含むディレクトリには触れず（rmdir は空でないと失敗する）、別セッションの
  // 掃除との競合に負けても報告すべきエラーではない。
  const dropDirIfEmpty = async () => {
    await fs.rmdir(socketDir).catch(() => {});
  };
  const dir = socketDir;
  try {
    await fs.mkdir(dir, { recursive: true, mode: SOCKET_DIR_MODE });
  } catch (error) {
    await dropDirIfEmpty();
    return {
      failure: await classifyMkdirFailure(error, requestedPath, socketDir),
    };
  }
  try {
    // Both mkdir(recursive) and chmod succeed straight through a symlink,
    // and a shared temp directory is a place where another user can
    // create our directory first. If they point it at a directory of
    // ours, the chmod below silently retargets that directory and the
    // socket lands inside it. Insist on a real directory we own; anything
    // else means someone got there first.
    //
    // 日本語
    // mkdir（recursive）も chmod もシンボリックリンクをそのまま辿って成功してしまい、共有の
    // 一時ディレクトリは他ユーザーがこちらのディレクトリを先に作れる場所である。それが自分の
    // 別ディレクトリを指すリンクだと、下の chmod が黙ってそのディレクトリを対象にし、ソケットも
    // その中に置かれてしまう。自分が所有する本物のディレクトリであることを要求し、そうでなければ
    // 誰かが先回りしたとみなす（シンボリックリンク攻撃への対策）。
    const dirStat = await fs.lstat(dir);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (!dirStat.isDirectory()) {
      throw new InboxSetupError(
        'not_directory',
        `${dir} is not a directory`,
        'Remove it, or set XDG_RUNTIME_DIR to a directory you own, then restart.',
      );
    }
    if (uid !== null && dirStat.uid !== uid) {
      throw new InboxSetupError(
        'foreign_owner',
        `${dir} belongs to uid ${dirStat.uid}, not ${uid}`,
      );
    }
    // mkdir's mode is masked by the umask and ignored outright when the
    // directory already exists, so chmod is what actually enforces 0700.
    // mkdir の mode は umask でマスクされ、ディレクトリが既に存在すれば完全に無視されるので、
    // 実際に 0700 を強制するのは chmod の方。
    await fs.chmod(dir, SOCKET_DIR_MODE);
  } catch (error) {
    await dropDirIfEmpty();
    return { failure: classify(error, requestedPath) };
  }

  // A socket file left behind by a crashed session would make bind() fail
  // with EADDRINUSE forever, so the path has to be cleared first — but
  // only when nothing is listening on it. The path is keyed by PID, and a
  // PID is unique only within its namespace: where two namespaces share a
  // runtime directory (a container bind-mounting the host's is the usual
  // way), two live sessions can resolve the same path. Unlinking there
  // would leave the other session listening on an inode no peer can reach
  // — silently unreachable, which is the failure this whole path exists
  // to prevent. So a live or inconclusive socket is left alone and we take
  // a sibling name instead; only a definitively dead one is removed.
  // Not `=== 'alive'`: an inconclusive probe must take the sibling name
  // too. Unlinking on "could not tell" is the same mistake the sweep
  // guards against, and the sibling costs only a filename.
  //
  // 日本語
  // クラッシュしたセッションが残したソケットファイルがあると bind() は永遠に EADDRINUSE で失敗する
  // ので、先にパスを空ける必要がある。ただし誰も待ち受けていない場合に限る。パスは PID をキーに
  // しており、PID は名前空間内でしか一意でない。2 つの名前空間がランタイムディレクトリを共有する
  // 場合（ホストのものをバインドマウントしたコンテナが典型）、生きた 2 つのセッションが同じパスに
  // 解決しうる。そこで unlink すると、もう一方のセッションはどのピアも到達できない inode で
  // 待ち受け続けることになり、黙って到達不能になる。これこそこの処理全体が防ごうとしている失敗。
  // そこで生きている、または判定不能なソケットには手を付けず兄弟名を使い、確定的に死んでいる
  // ものだけを削除する。
  // `=== 'alive'` ではない点に注意: 判定不能なプローブも兄弟名を使わねばならない。「分からなかった」
  // で unlink するのは掃除処理が防いでいるのと同じ誤りで、兄弟名のコストはファイル名 1 つだけ。
  if ((await probePeerSocketVerdict(socketPath)) !== 'dead') {
    const sibling = siblingSocketPath(socketPath);
    if (sibling === null) {
      await dropDirIfEmpty();
      return { failure: siblingOverflowFailure(requestedPath) };
    }
    debugLogger.debug(
      `${socketPath} is in use or could not be verified free; binding at ${sibling}`,
    );
    socketPath = sibling;
  }
  try {
    await fs.unlink(socketPath);
  } catch {
    // Nothing to clean up.
    // 片付けるものは無かった。
  }

  // 【補足】接続中のソケットの集合。close() 時にまとめて破棄するために保持する。
  const connections = new Set<net.Socket>();
  const lineDeadlineMs = options.lineDeadlineMs ?? LINE_DEADLINE_MS;

  // 【補足】ここから接続ごとのハンドラ。新しい接続が来るたびにこのコールバックが呼ばれ、
  // 接続固有の状態（期限タイマー・認証状態・行バッファ）をクロージャ内に持つ。
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket);
    socket.setEncoding('utf8');
    // An accepted connection is ref'd even when its server is not, so
    // without this one idle peer would pin the process open — exactly what
    // the server.unref() below is meant to prevent.
    // 受け付けた接続は、サーバーが unref されていても ref された状態になる。これが無いと
    // アイドルなピア 1 つがプロセスの終了を妨げてしまう。まさに下の server.unref() が防ごうとしていること。
    socket.unref();

    // A deadline, not an idle timer: it is satisfied only by a complete
    // line, and re-armed from that line, so a peer that keeps the
    // connection alive with lone bytes still loses it on time.
    // 無通信タイマーではなく期限。完全な行によってのみ満たされ、その行から再設定されるので、
    // 単発のバイトで接続を延命しようとするピアも期限どおりに切断される。
    let deadline: NodeJS.Timeout | null = null;
    const arm = () => {
      if (deadline) clearTimeout(deadline);
      deadline = setTimeout(() => {
        deadline = null;
        debugLogger.debug(
          `closing a peer connection that sent no complete line within ${lineDeadlineMs} ms`,
        );
        socket.destroy();
      }, lineDeadlineMs);
      deadline.unref();
    };
    arm();

    // 【補足】接続ごとの認証状態。requiredToken 未設定（テスト）なら最初から認証済み扱い。
    // コントローラー接続は lineDeadlineMs ごとに resolveController で許可を再確認し（armControllerRevalidation）、
    // 取り消されていれば切断する。これにより許可の取り消しが接続中でも反映される。
    let authed = options.requiredToken === undefined;
    let credential: PeerConnectionCredential | undefined;
    let controllerToken: string | undefined;
    let controllerDeadline: NodeJS.Timeout | null = null;
    const armControllerRevalidation = () => {
      if (controllerDeadline) clearTimeout(controllerDeadline);
      controllerDeadline = setTimeout(() => {
        controllerDeadline = null;
        if (
          refused ||
          credential?.kind !== 'controller' ||
          controllerToken === undefined
        ) {
          return;
        }
        const controller = resolveController(options, controllerToken);
        if (!controller) {
          debugLogger.debug(
            'dropping a controller connection whose grant was revoked',
          );
          refused = true;
          socket.destroy();
          return;
        }
        credential = { kind: 'controller', controller };
        armControllerRevalidation();
      }, lineDeadlineMs);
      controllerDeadline.unref();
    };
    // destroy() does not stop lines already buffered from this chunk, and
    // a failed line followed by a *valid* auth line must not resurrect
    // the connection — the refusal is terminal.
    // destroy() しても、このチャンクで既にバッファされた行の処理は止まらない。失敗した行の後に
    // 「正しい」認証行が来ても接続を復活させてはならない（拒否は最終的なもの）。
    let refused = false;
    const read = createLineReader(
      (line) => {
        if (refused) return;
        if (!authed) {
          // The auth line re-arms: presenting credentials is progress,
          // and the sender still has its frame to write. Nothing else
          // re-arms before a frame parses — see below.
          // 認証行は期限を再設定する。資格情報の提示は進捗であり、送信者にはまだ書くべきフレームが
          // 残っている。フレームの解析が成功するまで、他に再設定するものはない（下記参照）。
          arm();
          const presented = parsePeerAuthLine(line);
          if (presented !== null) {
            credential = authKindOf(options, presented);
          }
          if (credential !== undefined) {
            authed = true;
            if (credential.kind === 'controller') {
              controllerToken = presented ?? undefined;
              armControllerRevalidation();
            }
            return;
          }
          debugLogger.debug(
            'dropping a connection whose first line did not authenticate: no valid auth line, or token mismatch',
          );
          refused = true;
          socket.destroy();
          return;
        }
        const frame = parsePeerFrame(line);
        if (frame === null) {
          debugLogger.debug(
            `dropping unparseable frame: ${line.slice(0, 200)}`,
          );
          // Deliberately no arm(): a peer that keeps writing junk lines
          // would otherwise hold this connection, and one of the 64
          // maxConnections slots, for the whole session at two bytes per
          // deadline. Only progress re-arms, and an unparseable line is
          // not progress.
          //
          // 日本語
          // 意図的に arm() しない。ゴミ行を書き続けるピアが、期限ごとに 2 バイトで、この接続と
          // 64 個ある maxConnections 枠の 1 つをセッション中ずっと占有できてしまうから。
          // 期限を再設定するのは進捗だけで、解析できない行は進捗ではない。
          return;
        }
        arm();
        try {
          options.onFrame(frame, credential?.kind, credential?.controller);
        } catch (error) {
          debugLogger.error(`onFrame threw: ${describe(error)}`);
        }
      },
      () => {
        debugLogger.error(
          'peer sent more than 1 MiB without a newline; dropping the connection',
        );
        socket.destroy();
      },
    );

    // 【補足】setEncoding('utf8') 済みなので data イベントは文字列で届く（マルチバイト文字の
    // 途中で切れたチャンクも Node が正しく繋いでくれる）。
    socket.on('data', read);
    socket.on('end', () => {
      // allowHalfOpen keeps our side open after the peer's FIN, which is
      // what lets a sender `end()` immediately after writing. Close our
      // half explicitly or the connection lingers until process exit.
      // allowHalfOpen はピアの FIN 後もこちら側を開いたままにする。これにより送信側は書き込み直後に
      // `end()` できる。こちら側を明示的に閉じないと、接続がプロセス終了まで残ってしまう。
      socket.end();
    });
    socket.on('error', (error) => {
      debugLogger.debug(`peer connection error: ${error.message}`);
    });
    socket.on('close', () => {
      if (deadline) clearTimeout(deadline);
      deadline = null;
      if (controllerDeadline) clearTimeout(controllerDeadline);
      controllerDeadline = null;
      connections.delete(socket);
    });
  });

  // 【補足】Node.js の net.Server 組み込みの同時接続数上限。超えた接続は即座に閉じられる。
  server.maxConnections = MAX_PEER_CONNECTIONS;

  server.on('error', (error) => {
    debugLogger.error(`peer inbox server error: ${describe(error)}`);
  });

  // 【補足】server.listen はコールバック形式なので Promise に包む。listen 中の error イベントだけを
  // reject に繋ぎ、成功したらそのリスナーを外す。
  const listenAt = (target: string) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(target, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

  try {
    await listenAt(socketPath);
  } catch (error) {
    // EADDRINUSE here means the path was taken between the probe above
    // and this listen — the same cross-namespace PID collision, just
    // raced. One retry at a sibling name settles it; a second failure is
    // a real bind failure and is reported as one.
    // ここでの EADDRINUSE は、上のプローブとこの listen の間にパスが取られたことを意味する
    // （同じ名前空間またぎの PID 衝突が競合して起きたもの）。兄弟名で 1 回再試行すれば解決し、
    // 2 回目の失敗は本物のバインド失敗として報告する。
    const sibling =
      (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE'
        ? siblingSocketPath(socketPath)
        : null;
    if (
      (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE' &&
      sibling === null
    ) {
      // Identical condition to the probe branch above, reached by the
      // raced ordering instead. Without this it fell through `classify`
      // -- which has no EADDRINUSE case -- to `bind_failed`, telling the
      // user to wait for a long-lived twin that will never exit and to
      // take ownership of a directory that is already theirs, when the
      // real blocker is a name length.
      // 上のプローブ分岐と同じ状況に、競合した順序で到達したもの。これが無いと `classify`
      // （EADDRINUSE の case を持たない）を素通りして `bind_failed` になり、本当の障害は名前の長さ
      // なのに、決して終了しない長寿命の分身の終了を待てとか、既に自分のものであるディレクトリの
      // 所有権を取れとユーザーに伝えてしまう。
      await dropDirIfEmpty();
      return { failure: siblingOverflowFailure(requestedPath) };
    }
    let raced = error;
    if (sibling !== null) {
      try {
        await listenAt(sibling);
        socketPath = sibling;
        raced = null;
      } catch (retryError) {
        raced = retryError;
      }
    }
    if (raced !== null) {
      await dropDirIfEmpty();
      const classified = classify(raced, requestedPath);
      return {
        failure:
          classified.cause === 'unknown'
            ? {
                ...classified,
                cause: 'bind_failed',
                hint: 'If another process holds the path, restart after it exits; otherwise set XDG_RUNTIME_DIR to a directory you own.',
              }
            : classified,
      };
    }
  }

  try {
    await fs.chmod(socketPath, SOCKET_MODE);
  } catch (error) {
    // A socket we cannot lock down is worse than no socket at all: the
    // permission bits are the entire access-control story here.
    // 権限を絞れないソケットは、ソケットが無いより悪い。ここではパーミッションビットが
    // アクセス制御のすべてだから。
    server.close();
    try {
      fsSync.unlinkSync(socketPath);
    } catch {
      // Best effort.
      // ベストエフォート。
    }
    await dropDirIfEmpty();
    return {
      failure: {
        ...classify(error, requestedPath),
        cause: 'chmod_failed',
      },
    };
  }

  // Never hold the event loop open on the inbox alone — a session waiting
  // only for a peer message should still be able to exit. Accepted
  // connections are unref'd in the connection handler for the same reason;
  // unref'ing the server by itself would not be enough.
  // 受信箱だけでイベントループを引き止めてはならない。ピアのメッセージを待っているだけの
  // セッションも終了できるべき。受け付けた接続も同じ理由で接続ハンドラ内で unref している
  // （サーバーだけを unref しても不十分）。
  server.unref();

  debugLogger.debug(`peer inbox listening: ${socketPath}`);

  let closed = false;
  return {
    inbox: {
      socketPath,
      async close() {
        if (closed) return;
        closed = true;
        for (const socket of connections) socket.destroy();
        connections.clear();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        try {
          await fs.unlink(socketPath);
        } catch {
          // Already gone.
          // すでに消えている。
        }
        debugLogger.debug(`peer inbox closed: ${socketPath}`);
      },
    },
  };
}

/**
 * Constant-time comparison. A same-uid peer has better channels than a
 * byte-by-byte timing oracle, but a permissionless transport (the named
 * pipe this token exists for) may not share that property.
 *
 * 日本語
 * 定数時間比較。同じ uid のピアには 1 バイトずつのタイミング攻撃（timing oracle）より良い手段が
 * あるが、パーミッションの無いトランスポート（このトークンが想定する名前付きパイプ）はその性質を
 * 共有しないかもしれない。
 */
// 【補足】timingSafeEqual は長さが違うと例外を投げるので、先に長さを比較している
// （長さの違いは漏れるが、本物のトークンは固定長なので問題にならない【推測】）。
function tokenMatches(expected: string, presented: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Which of the inbox's credentials a presented token is, or undefined for
 * none.
 *
 * All three checks always run so a wrong token costs the same whichever
 * one it was aiming at. The two session tokens are ranked above a
 * controller grant, which only matters if a grant somehow held the same
 * value as one of them: this session's own tokens describe the
 * connection more precisely than a grant does.
 *
 * 日本語
 * 提示されたトークンが受信箱のどの資格情報に当たるか。どれでもなければ undefined。
 *
 * 3 つの検査は常にすべて実行し、間違ったトークンがどれを狙ったものでも同じコストになるように
 * する（タイミングから種類を推測させない）。2 つのセッショントークンはコントローラー許可より
 * 優先されるが、これが意味を持つのは許可がたまたまそれらと同じ値を持つ場合だけ。このセッション
 * 自身のトークンの方が、許可よりも接続を正確に表すから。
 */
function authKindOf(
  options: Pick<
    PeerInboxOptions,
    'requiredToken' | 'childToken' | 'resolveController'
  >,
  presented: string,
): PeerConnectionCredential | undefined {
  const peer =
    options.requiredToken !== undefined &&
    tokenMatches(options.requiredToken, presented);
  const child =
    options.childToken !== undefined &&
    tokenMatches(options.childToken, presented);
  // The resolver reads a file the user can edit at any moment, so it is
  // the one check here that can fail for reasons unrelated to the token.
  // A failure is "not a controller", never an admission and never a
  // crash in the connection handler.
  // リゾルバーはユーザーがいつでも編集できるファイルを読むので、ここでトークンと無関係な理由で
  // 失敗しうる唯一の検査。失敗は「コントローラーではない」であり、入場許可にも、接続ハンドラの
  // クラッシュにも決してならない。
  const controller = resolveController(options, presented);
  if (peer) return { kind: 'peer' };
  if (child) return { kind: 'child' };
  if (controller) return { kind: 'controller', controller };
  return undefined;
}

// 【補足】options.resolveController を例外安全に呼ぶラッパー。例外は undefined（非コントローラー）として扱う。
function resolveController(
  options: Pick<PeerInboxOptions, 'resolveController'>,
  presented: string,
): PeerControllerIdentity | undefined {
  try {
    return options.resolveController?.(presented);
  } catch (error) {
    debugLogger.debug(
      `controller resolver threw (treating the token as unknown): ${describe(
        error,
      )}`,
    );
    return undefined;
  }
}

function describe(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
}
