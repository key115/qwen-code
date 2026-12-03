/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A program's place among the Qwen Code sessions running as this user.
 *
 * Starting an endpoint binds an inbox and publishes a session record, so
 * the program shows up in `qwen sessions ps`, and in the `list_agents` of
 * every session that takes part in cross-session messaging — its
 * `agents.crossSessionMessaging` setting is on, and it was not started with
 * `--bare` or `--safe-mode` — which is also what lets those sessions
 * address it by name from `send_message`. It can address sessions the same
 * way. It keeps a small ledger of what it sent, so the receipts that come
 * back read as state changes rather than as a stream of unrelated notices.
 *
 * What the endpoint is trusted to do is not decided here. A message it
 * sends is held for the receiving session's user to review unless the send
 * presents a controller token the user minted (`controller: true`), or its
 * `fromMode` claims the receiver's own review class — and the receiver's
 * `agents.crossSessionInbound` setting outranks both. Nothing in the record,
 * its `kind` or its `name`, changes that.
 *
 * 日本語
 * このユーザーとして動いている Qwen Code セッション群の中に、プログラムの「居場所」を作る。
 *
 * エンドポイントを起動すると受信箱（inbox）を bind し、セッションレコードを公開する。これにより
 * プログラムは `qwen sessions ps` に表示され、セッション間メッセージング（cross-session messaging）に
 * 参加しているすべてのセッション — `agents.crossSessionMessaging` 設定が on で、`--bare` や `--safe-mode`
 * で起動されていないもの — の `list_agents` にも表示される。そのおかげでそれらのセッションは
 * `send_message` で名前を使ってこのプログラムに宛てて送れる。こちらからも同じ方法でセッションに送れる。
 * 送ったものの小さな台帳（ledger）を持つので、返ってくる受領通知（receipt）は無関係な通知の羅列ではなく
 * 「状態の変化」として読める。
 *
 * このエンドポイントに何が許されるかは、ここでは決まらない。送ったメッセージは受信側セッションの
 * ユーザーによるレビューのために保留（held）される。例外は、ユーザーが発行したコントローラートークンを
 * 提示した送信（`controller: true`）、または `fromMode` が受信側自身のレビュー区分と同じだと主張する送信。
 * さらに受信側の `agents.crossSessionInbound` 設定はその両方より優先される。レコードの内容、
 * その `kind` や `name` は、これに一切影響しない。
 *
 * 【補足】このファイルの役割: peer モジュールの高水準 API（PeerEndpoint クラス）。
 * 主な流れ:
 *   1. start(): 入力検証 → 受信箱起動（inbox.ts）→ レコード書き込み（registry.ts）→ 終了時フック登録
 *   2. list(): 生きているセッション一覧（directory.ts で到達性確認・宛先算出）
 *   3. send(): 宛先解決 → user フレーム作成（frames.ts）→ 送信（client.ts）→ 台帳に記録
 *   4. 受信: inbox から handleFrame() → user なら onMessage を呼び受領通知を返信、control なら台帳を更新
 *   5. awaitReceipt(): 台帳の状態変化を待つ
 * 利用者は SDK 利用者（index.ts のコード例参照）。受け手側の Qwen Code 本体は packages/harness/core/src/messaging/。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { PeerSendError, sendPeerFrame } from './client.js';
import {
  advertisablePeerAddress,
  reachableEntries,
  resolvePeerTarget,
  suggestPeerNames,
  type PeerDirectoryEntry,
} from './directory.js';
import { describeError, PeerEndpointError } from './errors.js';
import {
  buildDeliveryStatusFrame,
  buildUserFrame,
  canonicalizeMsgId,
  type PeerControlFrame,
  type PeerDeliveryStatus,
  type PeerDropReason,
  type PeerFrame,
  type PeerMessagePriority,
  type PeerModeClass,
  type PeerUserFrame,
} from './frames.js';
import { readPidNamespaceId, readProcStartToken } from './identity.js';
import { startPeerInbox, type PeerInbox } from './inbox.js';
import { boundSessionName, flattenPeerLabel, peerRef } from './label.js';
import {
  isValidSessionKind,
  readLiveSessionRecords,
  removeOwnRecord,
  removeOwnRecordSync,
  resolveQwenHome,
  SESSION_REGISTRY_SCHEMA_VERSION,
  sessionRegistryDir,
  writeOwnRecord,
} from './registry.js';

/**
 * Sends remembered for their receipts. The oldest is forgotten first, so an
 * unanswered send stops being tracked after this many later ones.
 *
 * 日本語
 * 受領通知を待つために記憶しておく送信の数。古いものから忘れるので、返事のない送信は
 * この数だけ後続の送信があると追跡されなくなる。
 */
export const MAX_TRACKED_SENDS = 200;

/**
 * Received message ids remembered with the answer they got, so a sender
 * that retries an id is told the same thing again rather than having the
 * message handled twice.
 *
 * 日本語
 * 受信したメッセージ ID を、返した回答と一緒に記憶しておく数。送信者が同じ ID で再送してきたら、
 * メッセージを 2 回処理するのではなく、同じ回答をもう一度返す（冪等性の確保）。
 */
export const MAX_REMEMBERED_MESSAGES = 200;

/** Every controller token a user mints starts with this. （ユーザーが発行するコントローラートークンは必ずこの接頭辞で始まる） */
const CONTROLLER_TOKEN_PREFIX = 'qpc_';

/** Longer than any token a receiving session will even consider. （受信側セッションが検討対象にするトークン長の上限。これより長いものは考慮されない） */
const MAX_CONTROLLER_TOKEN_CHARS = 256;

// 【補足】PeerEndpoint.start() に渡す設定。必須は name だけ。
export interface PeerEndpointOptions {
  /**
   * What sessions call this program. Flattened to one line and cut to 40
   * characters; it need not be unique.
   *
   * 日本語
   * セッション側から見たこのプログラムの名前。1 行に平坦化され 40 文字に切り詰められる。一意である必要はない。
   */
  name: string;
  /** What registered, for listings. Default `external`. （一覧表示用の登録主体の種類。既定 `external`） */
  kind?: string;
  /** The working directory to record. Default `process.cwd()`. （レコードに記録する作業ディレクトリ。既定 `process.cwd()`） */
  cwd?: string;
  /** A stable id for this endpoint. Default: a fresh UUID. （このエンドポイントの固定 ID。既定: 新しい UUID） */
  sessionId?: string;
  /** Free text recorded as the writer's version. （書き手のバージョンとして記録する自由文字列） */
  version?: string;
  /** The Qwen home to join. Default `QWEN_HOME`, else `~/.qwen`. （参加する Qwen ホーム。既定は `QWEN_HOME`、無ければ `~/.qwen`） */
  qwenHome?: string;
  /**
   * Bind the inbox here instead of choosing a path. If something live
   * already answers there, a sibling `<name>-<8 hex>.sock` is bound instead;
   * {@link PeerEndpoint.ipcPath} is the address actually published.
   *
   * 日本語
   * パスを自動選択せず、ここに受信箱を bind する。既に何かが生きて応答していれば隣の
   * `<name>-<16進8桁>.sock` に bind する。実際に公開されたアドレスは {@link PeerEndpoint.ipcPath}。
   */
  socketPath?: string;
  /**
   * A controller token minted with `qwen sessions controllers add`.
   *
   * Presented only on sends marked `controller: true`. The token works
   * against every session in the Qwen home, and addresses are resolved from
   * records any program running as this user can write, so a send presents
   * it to whichever process's record answers to the address. Mark only the
   * sends meant to direct a session.
   *
   * A controller send is delivered without review unless the receiving
   * session's own `agents.crossSessionInbound` setting says `hold` or
   * `refuse` — that outranks the grant. It is for Qwen Code sessions:
   * another peer endpoint's inbox accepts only its own token, so a
   * controller send to one is dropped unread.
   *
   * 日本語
   * `qwen sessions controllers add` で発行したコントローラートークン。
   *
   * `controller: true` を付けた送信でだけ提示される。このトークンは Qwen ホーム内のすべてのセッションに
   * 対して有効で、宛先はこのユーザーとして動くどのプログラムでも書けるレコードから解決されるため、
   * 送信時にはその宛先に応答したプロセスのレコードの持ち主にトークンが渡る。
   * セッションを指示（direct）する意図の送信にだけ印を付けること。
   *
   * コントローラー送信はレビューなしで配達される。ただし受信側セッション自身の
   * `agents.crossSessionInbound` 設定が `hold` か `refuse` なら、そちらが優先される。
   * これは Qwen Code セッション向け。他のピアエンドポイントの受信箱は自分のトークンしか受け付けないので、
   * そこへのコントローラー送信は読まれずに捨てられる。
   */
  controllerToken?: string;
  /**
   * Called for each message a session sends here. Without it, the endpoint
   * answers every message `refused`.
   *
   * 日本語
   * セッションからここへ送られたメッセージごとに呼ばれる。指定しなければ、エンドポイントは
   * すべてのメッセージに `refused` と回答する。
   */
  onMessage?: (message: PeerInboundMessage) => void | Promise<void>;
  /** Called when a receipt moves one of this endpoint's sends. （受領通知によって自分の送信の状態が変化したときに呼ばれる） */
  onReceipt?: (receipt: PeerReceipt) => void;
  /** Called when `onMessage` or `onReceipt` throws or rejects. （`onMessage` / `onReceipt` が例外を投げた・reject したときに呼ばれる） */
  onError?: (error: Error) => void;
  /** Keep the process running while the endpoint is open. Default true. （エンドポイントが開いている間 Node プロセスを終了させない。既定 true） */
  keepAlive?: boolean;
  /**
   * Remove the record and the socket when the process exits through
   * `process.exit` or an empty event loop. Default true. A process killed
   * by a signal it does not handle leaves both behind; the next Qwen Code
   * session that lists the directory clears the record once the start
   * token proves this process is gone.
   *
   * 日本語
   * `process.exit` またはイベントループが空になってプロセスが終了するときに、レコードとソケットを削除する。
   * 既定 true。処理していないシグナルで kill されたプロセスはどちらも残してしまうが、次にディレクトリを
   * 一覧する Qwen Code セッションが、開始トークンでこのプロセスの消滅を確認した時点でレコードを掃除する。
   */
  closeOnExit?: boolean;
}

// 【補足】onMessage に渡される受信メッセージ。from/fromName/fromMode は相手の自己申告（主張）にすぎない。
export interface PeerInboundMessage {
  msgId: string;
  content: string;
  priority: PeerMessagePriority;
  /** The sender's inbox path. （送信者の受信箱のパス） */
  from?: string;
  /** The name the sender gave. A claim. （送信者が名乗った名前。自己申告） */
  fromName?: string;
  /** The review class the sender asserted. A claim. （送信者が主張したレビュー区分。自己申告） */
  fromMode?: PeerModeClass;
}

// 【補足】onReceipt / awaitReceipt() に渡される受領通知。previous → status の状態遷移を表す。
export interface PeerReceipt {
  msgId: string;
  /** The address the message was sent to, as {@link PeerEndpoint.send} took it. （送信先アドレス。{@link PeerEndpoint.send} が受け取った形のまま） */
  address: string;
  status: PeerDeliveryStatus;
  previous: PeerDeliveryStatus | 'pending';
  /**
   * Text the recipient wrote for a person, flattened to one line and
   * bounded like every other label. Never parse it.
   *
   * 日本語
   * 受信者が人向けに書いたテキスト。他のラベルと同様に 1 行に平坦化し長さ制限している。プログラムで解析しないこと。
   */
  reason?: string;
  dropReason?: PeerDropReason;
}

/** A running session this endpoint can send to. （このエンドポイントから送信できる、動作中のセッション） */
export interface PeerSessionSummary {
  sessionId: string;
  name: string;
  ref: string;
  /** The shortest address that selects exactly this session. （このセッションだけを選び出す最短のアドレス） */
  address: string;
  cwd: string;
  pid: number;
  kind: string;
  startedAt: number;
}

export interface PeerSendOptions {
  /** `name`, `name [ref]`, `[ref]` or a bare ref. （宛先。`name`、`name [ref]`、`[ref]`、ref 単体のいずれか） */
  to: string;
  content: string;
  priority?: PeerMessagePriority;
  /**
   * Present this endpoint's controller token instead of the recipient's own
   * token; see {@link PeerEndpointOptions.controllerToken}. While marked, an
   * address that two records answer to — one session id and name published
   * twice — is ambiguous rather than resolved to the newer record, so a
   * copied record cannot quietly take the send.
   *
   * 日本語
   * 受信者自身のトークンの代わりに、このエンドポイントのコントローラートークンを提示する。
   * {@link PeerEndpointOptions.controllerToken} 参照。これを付けた場合、2 つのレコードが応答するアドレス
   * （同じセッション ID と名前が 2 回公開されている）は、新しい方に解決せず曖昧（ambiguous）として扱う。
   * そうすれば、コピーされたレコードが黙って送信（とトークン）を横取りすることはできない。
   */
  controller?: boolean;
  /**
   * The review class to assert. The recipient compares it with its own and
   * delivers without review when they match, and nothing authenticates the
   * claim. A program that is not a coding session has no honest value to
   * give; leave it out.
   *
   * 日本語
   * 主張するレビュー区分。受信者は自分の区分と比較し、一致すればレビューなしで配達する。
   * この主張を認証するものは何もない。コーディングセッションでないプログラムには正直に答えられる値がないので、省略すること。
   */
  fromMode?: PeerModeClass;
}

// 【補足】send() の結果。例外ではなく判別共用体で返すことで、呼び出し側に全ケースの処理を促す。
//   sent: 書き込み成功 / self: 宛先が自分自身 / not-found: 該当なし（候補名付き）
//   ambiguous: 複数該当 / failed: 宛先は決まったが送信失敗
export type PeerSendResult =
  | { kind: 'sent'; msgId: string; peer: PeerSessionSummary }
  /** The address names this endpoint. （宛先がこのエンドポイント自身を指している） */
  | { kind: 'self' }
  | { kind: 'not-found'; suggestions: string[] }
  /**
   * The address could mean several sessions; retry with one of these. A
   * session no address can select on its own is left out, so the list is
   * empty when nothing tells the candidates apart.
   *
   * 日本語
   * アドレスが複数のセッションを指し得る。これらのどれかで再試行すること。どのアドレスでも単独で選べない
   * セッションは除外されるので、候補を区別する手段がなければリストは空になる。
   */
  | { kind: 'ambiguous'; matches: string[] }
  | {
      kind: 'failed';
      peer: PeerSessionSummary;
      /** The errno behind the failure, when there is one. （失敗の原因となった errno。あれば） */
      code?: string;
      reason: string;
      /**
       * Present when the frame may still be read (the recipient accepted the
       * connection and stopped reading), so a receipt can still arrive.
       *
       * 日本語
       * フレームがまだ読まれる可能性がある（受信者が接続を受け付けた後に読むのをやめた）場合に存在する。
       * その場合は受領通知がまだ届き得る。
       */
      msgId?: string;
    };

export interface AwaitReceiptOptions {
  /** Default 30 seconds. （待機する時間。既定は 30 秒） */
  timeoutMs?: number;
  /**
   * Wait past `held` for a decision. Without it, the first receipt of any
   * kind resolves the wait.
   *
   * 日本語
   * `held`（保留中）を越えて最終決定まで待つ。指定しなければ、種類を問わず最初の受領通知で待機が終わる。
   */
  final?: boolean;
}

/** Receipt transitions a sent message can make; anything else is a repeat. （送信済みメッセージが受領通知によって取り得る状態遷移。それ以外は重複として無視する） */
// 【補足】状態遷移表（状態機械）。キー = 現在の状態、値 = 遷移してよい次の状態の集合。
// 例: pending → held → delivered → expired は可能だが、denied/refused/expired/misaddressed/dropped は終端状態。
// これにより、偽の受領通知や順序の入れ替わった通知で状態が巻き戻ることを防ぐ。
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
  held: new Set(['delivered', 'denied', 'expired', 'misaddressed']),
  delivered: new Set(['expired', 'misaddressed']),
  denied: new Set(),
  refused: new Set(),
  expired: new Set(),
  misaddressed: new Set(),
  dropped: new Set(),
};

/**
 * Errnos that prove a frame never reached the recipient, so the ledger
 * forgets it. A timeout is not one: the bytes may sit in the recipient's
 * buffer and be read, and receipted, later.
 *
 * 日本語
 * フレームが受信者に届かなかったことを証明する errno の集合。これらなら台帳から忘れてよい。
 * タイムアウトは含まない: バイト列は受信者のバッファに残っていて、後で読まれ受領通知が来るかもしれないから。
 * 【補足】undefined は「接続前に拒否した（ローカルパスでない等）」ケース。
 */
const NEVER_WRITTEN_CODES = new Set<string | undefined>([
  undefined,
  'ENOENT',
  'ECONNREFUSED',
  'EMSGSIZE',
  'EAGAIN',
  'EBUSY',
]);

// 【補足】台帳（sends マップ）の 1 エントリ。state が現在の配達状態、last が最後の受領通知、
// waiters は awaitReceipt() で待っている呼び出しを起こすためのコールバック集合。
interface TrackedSend {
  msgId: string;
  address: string;
  state: PeerDeliveryStatus | 'pending';
  last?: PeerReceipt;
  forgotten?: boolean;
  waiters: Set<() => void>;
}

/** Turn a send failure into something a caller can act on. （送信失敗を、呼び出し側が次の行動を判断できる説明文に変換する） */
export function describeSendFailure(error: unknown): string {
  if (error instanceof PeerSendError) {
    // This process's own ceiling, reached before anything was dialed: it
    // says nothing about the session the send was for.
    // 何かに接続する前に達した、このプロセス自身の上限。送信先セッションについては何も示していない。
    if (error.local) {
      return 'this program already has too many sends in flight, so nothing was written to that session; retry once some settle';
    }
    switch (error.code) {
      case 'ENOENT':
      case 'ECONNREFUSED':
        return 'that session has exited and its address is stale; list the sessions again';
      case 'EAGAIN':
      case 'EBUSY':
        return 'that session is alive but momentarily busy; retry shortly';
      case 'ETIMEDOUT':
        return 'that session accepted the connection but had not read the message after 5 seconds; it may still read it, so wait for a receipt rather than re-sending';
      default:
        return error.message;
    }
  }
  return describeError(error);
}

/**
 * The shape a receiving session will consider as a controller token. An
 * empty value — the usual result of an unset environment variable — or a
 * value without the prefix can never authenticate, and presenting it would
 * get the send dropped unread while it still reported `sent`.
 *
 * 日本語
 * 受信側セッションがコントローラートークンとして検討する形式か。空の値（環境変数が未設定のときによくある結果）や
 * 接頭辞のない値は決して認証を通らない。それを提示すると、`sent` と報告されたまま読まれずに捨てられてしまう。
 * そのため start() の時点で弾く。
 */
function isPresentableControllerToken(token: string): boolean {
  return (
    token.startsWith(CONTROLLER_TOKEN_PREFIX) &&
    token.length > CONTROLLER_TOKEN_PREFIX.length &&
    token.length <= MAX_CONTROLLER_TOKEN_CHARS &&
    !/\s/.test(token)
  );
}

// 【補足】コンストラクタは private で、インスタンスは非同期ファクトリ PeerEndpoint.start() でのみ作る
// （コンストラクタは async にできないため、Java の static factory method と同じ発想）。
export class PeerEndpoint {
  readonly sessionId: string;
  readonly name: string;
  readonly ref: string;
  readonly kind: string;
  readonly cwd: string;
  /**
   * The token this endpoint's inbox requires. Anyone who can read the
   * registry can read it; never print it where a model or a log sees it.
   *
   * 日本語
   * このエンドポイントの受信箱が要求するトークン。登録簿を読める人なら誰でも読めるが、
   * モデル（LLM）やログの目に触れる場所には決して出力しないこと。
   */
  readonly ipcToken: string;
  /** Where this endpoint reads and writes session records. （このエンドポイントがセッションレコードを読み書きするディレクトリ） */
  readonly registryDir: string;
  readonly startedAt: number;

  private readonly options: PeerEndpointOptions;
  // 【補足】`!`（確定代入アサーション）は「コンストラクタ外（start() 内）で必ず代入する」とコンパイラに伝える記法。
  // sends: 自分が送ったメッセージの台帳（キーは正規化済み msgId）。Map は挿入順を保つので最古の削除に使える。
  // answered: 受信済みメッセージ ID → 返した回答（再送時に同じ回答を返すため）。
  private inbox!: PeerInbox;
  private recordFile!: string;
  private exitHook: (() => void) | undefined;
  private closed = false;
  private readonly sends = new Map<string, TrackedSend>();
  private readonly answered = new Map<string, PeerDeliveryStatus>();

  private constructor(
    options: PeerEndpointOptions,
    name: string,
    kind: string,
    sessionId: string,
  ) {
    this.options = options;
    this.name = name;
    this.kind = kind;
    this.sessionId = sessionId;
    this.ref = peerRef(sessionId);
    this.cwd = options.cwd ?? process.cwd();
    this.ipcToken = randomBytes(32).toString('hex');
    this.registryDir = sessionRegistryDir(resolveQwenHome(options.qwenHome));
    this.startedAt = Date.now();
  }

  /**
   * Bind an inbox and publish this endpoint's record.
   *
   * The inbox is bound first: a record is listed the moment it lands, and
   * one that named no inbox yet would be a session nobody can reach. If the
   * record cannot be written, the inbox is closed again and nothing is left
   * behind.
   *
   * 日本語
   * 受信箱を bind し、このエンドポイントのレコードを公開する。
   *
   * 受信箱を先に bind する。レコードは置かれた瞬間に一覧に載るので、まだ受信箱を示していないレコードは
   * 誰も到達できないセッションになってしまうから。レコードを書けなければ受信箱を閉じ直し、何も残さない。
   *
   * 【補足】手順: 1) 名前・kind・セッション ID・コントローラートークンを検証
   * 2) Linux なら開始トークンと PID 名前空間を取得（必須） 3) 受信箱起動 4) レコード書き込み
   * 5) closeOnExit なら process の 'exit' イベントで closeSync() を呼ぶフックを登録
   */
  static async start(options: PeerEndpointOptions): Promise<PeerEndpoint> {
    const name = boundSessionName(options.name ?? '');
    if (name.length === 0) {
      throw new PeerEndpointError(
        'invalid-name',
        'a peer endpoint needs a name that is not blank once flattened to one line',
      );
    }
    const kind = options.kind ?? 'external';
    if (!isValidSessionKind(kind)) {
      throw new PeerEndpointError(
        'invalid-kind',
        `"${kind}" is not a kind: use lowercase letters, digits and dashes, starting with a letter, at most 16 characters`,
      );
    }
    const sessionId = options.sessionId ?? randomUUID();
    if (sessionId.trim().length === 0) {
      throw new PeerEndpointError(
        'invalid-session-id',
        'a peer endpoint needs a session id that is not blank',
      );
    }
    if (
      options.controllerToken !== undefined &&
      !isPresentableControllerToken(options.controllerToken)
    ) {
      throw new PeerEndpointError(
        'invalid-controller-token',
        'controllerToken must be a token minted with `qwen sessions controllers add`, which starts with qpc_; an empty value usually means the variable holding it is unset',
      );
    }

    // On Linux a record without both of these is worse than none: without
    // the namespace readers never list it or clear it away, and without the
    // start token they cannot tell this process from a later one that
    // inherits its PID. Re-read once, because the first read can land on a
    // moment of descriptor pressure.
    // Linux では、この 2 つのどちらかが欠けたレコードは無い方がまし。名前空間が無ければ読み手は一覧に出さず
    // 掃除もしないし、開始トークンが無ければこのプロセスと、PID を引き継いだ後のプロセスを区別できない。
    // 最初の読み込みはディスクリプタが逼迫した瞬間に当たり得るので、1 回だけ読み直す。
    let procStart = readProcStartToken(process.pid);
    let pidNs = readPidNamespaceId();
    if (
      process.platform === 'linux' &&
      (procStart === null || pidNs === null)
    ) {
      procStart = readProcStartToken(process.pid);
      pidNs = readPidNamespaceId();
      if (procStart === null || pidNs === null) {
        throw new PeerEndpointError(
          'registry-unwritable',
          'could not read this process start token or PID namespace, and a record without them could not be told apart from another process',
        );
      }
    }

    const endpoint = new PeerEndpoint(options, name, kind, sessionId);
    endpoint.inbox = await startPeerInbox({
      ...(options.socketPath !== undefined
        ? { socketPath: options.socketPath }
        : {}),
      requiredToken: endpoint.ipcToken,
      onFrame: (frame) => endpoint.handleFrame(frame),
      keepAlive: options.keepAlive ?? true,
    });
    try {
      endpoint.recordFile = await writeOwnRecord(endpoint.registryDir, {
        schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION,
        pid: process.pid,
        procStart,
        pidNs,
        sessionId,
        cwd: endpoint.cwd,
        name,
        startedAt: endpoint.startedAt,
        qwenVersion: options.version ?? null,
        kind,
        ipcPath: endpoint.inbox.socketPath,
        ipcToken: endpoint.ipcToken,
      });
    } catch (error) {
      await endpoint.inbox.close();
      throw new PeerEndpointError(
        'registry-unwritable',
        `could not write the session record in ${endpoint.registryDir}: ${describeError(error)}`,
      );
    }

    if (options.closeOnExit ?? true) {
      const hook = () => endpoint.closeSync();
      endpoint.exitHook = hook;
      process.once('exit', hook);
    }
    return endpoint;
  }

  /** The socket this endpoint listens on. （このエンドポイントが待ち受けているソケット） */
  get ipcPath(): string {
    return this.inbox.socketPath;
  }

  /** The record file this endpoint published. （このエンドポイントが公開したレコードファイル） */
  get recordPath(): string {
    return this.recordFile;
  }

  /**
   * The sessions this endpoint can send to right now: live, answering a
   * dial, and not this endpoint. A session whose `agents.crossSessionMessaging`
   * is off has no inbox and is not listed.
   *
   * 日本語
   * 今このエンドポイントから送信できるセッション: 生きていて、接続に応答し、自分自身ではないもの。
   * `agents.crossSessionMessaging` が off のセッションは受信箱を持たないので一覧に出ない。
   * 【補足】一意に選べるアドレスが無いセッションは flatMap で除外される（[] を返すと要素が消える）。
   */
  async list(): Promise<PeerSessionSummary[]> {
    this.assertOpen();
    const peers = this.othersIn(await this.directory(true));
    return peers.flatMap((peer) => {
      const address = advertisablePeerAddress(peer, peers);
      return address === undefined ? [] : [summarize(peer, address)];
    });
  }

  /**
   * Send `content` to the session `to` names.
   *
   * `sent` means the frame was written, not that anyone read it; the
   * receipts that follow say what became of it (see
   * {@link PeerEndpoint.awaitReceipt}).
   *
   * 日本語
   * `to` が示すセッションに `content` を送る。
   *
   * `sent` はフレームを書き込んだことを意味し、誰かが読んだことは意味しない。その後どうなったかは
   * 続いて届く受領通知が伝える（{@link PeerEndpoint.awaitReceipt} 参照）。
   *
   * 【補足】手順:
   *   1. コントローラー送信ならトークンの有無を確認
   *   2. ディレクトリ取得（コントローラー送信では双子レコードを集約しない＝曖昧扱い）
   *   3. 宛先解決。none なら自分宛てか確認して self / not-found、ambiguous なら候補を返す
   *   4. user フレームを作り、台帳に登録してから送信
   *   5. 失敗時、確実に届いていない errno なら台帳から削除し、failed を返す
   */
  async send(options: PeerSendOptions): Promise<PeerSendResult> {
    this.assertOpen();
    const controller = options.controller === true;
    const controllerToken = this.options.controllerToken;
    if (controller && controllerToken === undefined) {
      throw new PeerEndpointError(
        'invalid-controller-token',
        'a controller send needs an endpoint started with a controllerToken',
      );
    }
    const directory = await this.directory(!controller);
    // close() may have run while the directory was read. A send that went
    // out anyway would carry a reply address that no longer exists.
    // ディレクトリを読んでいる間に close() が実行されたかもしれない。それでも送信すると、
    // もう存在しない返信アドレスを運ぶことになる。
    this.assertOpen();
    const peers = this.othersIn(directory);
    const resolved = resolvePeerTarget(peers, options.to);

    if (resolved.kind === 'none') {
      const incarnations = [
        this.selfEntry(),
        ...directory.filter((peer) => peer.sessionId === this.sessionId),
      ];
      if (resolvePeerTarget(incarnations, options.to).kind !== 'none') {
        return { kind: 'self' };
      }
      return {
        kind: 'not-found',
        suggestions: suggestPeerNames(peers, options.to),
      };
    }
    if (resolved.kind === 'ambiguous') {
      // Only addresses that select one session are worth retrying with; a
      // session none can select is left out rather than advertised under a
      // string that resolves straight back here.
      // 再試行する価値があるのは、1 つのセッションを選び出せるアドレスだけ。どのアドレスでも選べないセッションは、
      // ここにそのまま戻ってくる文字列で案内するのではなく、除外する。
      return {
        kind: 'ambiguous',
        matches: resolved.matches.flatMap((peer) => {
          const address = advertisablePeerAddress(peer, peers);
          return address === undefined ? [] : [address];
        }),
      };
    }

    const peer = resolved.peer;
    const summary = summarize(
      peer,
      advertisablePeerAddress(peer, peers) ?? options.to.trim(),
    );
    if (options.content.length === 0) {
      return {
        kind: 'failed',
        peer: summary,
        reason: 'the message is empty; there is nothing to deliver',
      };
    }

    const frame = buildUserFrame({
      content: options.content,
      from: this.ipcPath,
      replyToken: this.ipcToken,
      fromName: this.name,
      // Pins the frame to the session the address resolved to. Addresses
      // are keyed by PID and PIDs are reused: a different session found at
      // that address later answers `misaddressed` instead of acting on a
      // message meant for its predecessor.
      // フレームを、アドレスが解決されたセッションに固定する。アドレスは PID をキーとし PID は再利用されるので、
      // 後でそのアドレスに居た別のセッションは、前任者宛てのメッセージに対処せず `misaddressed` と回答する。
      toSessionId: peer.sessionId,
      ...(options.priority !== undefined ? { priority: options.priority } : {}),
      ...(options.fromMode !== undefined ? { fromMode: options.fromMode } : {}),
    });
    const authToken = controller ? controllerToken : peer.ipcToken;
    // Tracked before the write: a recipient that is slow to read can still
    // receipt a frame whose send timed out here.
    // 書き込み前に台帳に登録する。読むのが遅い受信者は、こちらでタイムアウトした送信のフレームにも
    // 受領通知を返し得るから。
    this.track(frame.msgId, summary.address);
    try {
      await sendPeerFrame(
        peer.ipcPath,
        frame,
        authToken !== undefined ? { authToken } : {},
      );
      return { kind: 'sent', msgId: frame.msgId, peer: summary };
    } catch (error) {
      const code = error instanceof PeerSendError ? error.code : undefined;
      const unwritten = NEVER_WRITTEN_CODES.has(code);
      if (unwritten) this.forget(frame.msgId);
      return {
        kind: 'failed',
        peer: summary,
        ...(code !== undefined ? { code } : {}),
        reason: describeSendFailure(error),
        ...(unwritten ? {} : { msgId: frame.msgId }),
      };
    }
  }

  /**
   * The receipt for a message this endpoint sent.
   *
   * Resolves at once when one has already arrived. With `final`, waits past
   * `held` for the decision. Resolves `undefined` on timeout, when the id is
   * not one this endpoint is tracking, and when the endpoint closes.
   *
   * 日本語
   * このエンドポイントが送ったメッセージの受領通知を返す。
   *
   * 既に届いていれば即座に resolve する。`final` を付けると `held` を越えて決定まで待つ。
   * タイムアウト時、追跡していない ID の場合、エンドポイントが閉じたときは `undefined` で resolve する。
   * 【補足】仕組み: 台帳エントリの waiters に wake 関数を登録し、受領通知（settle）・忘却（forget）・close の
   * たびに wakeAll() で起こされて条件を再確認する。条件を満たすかタイマー満了で finish() し、登録を解除する。
   * reject はしない（常に resolve）。
   */
  awaitReceipt(
    msgId: string,
    options: AwaitReceiptOptions = {},
  ): Promise<PeerReceipt | undefined> {
    const entry = this.sends.get(canonicalizeMsgId(msgId));
    if (!entry) return Promise.resolve(undefined);
    const final = options.final ?? false;
    const satisfied = () =>
      entry.last !== undefined &&
      (!final || (entry.state !== 'pending' && entry.state !== 'held'));
    if (satisfied()) return Promise.resolve(entry.last);
    if (this.closed) return Promise.resolve(undefined);

    return new Promise((resolve) => {
      const finish = (receipt: PeerReceipt | undefined) => {
        clearTimeout(timer);
        entry.waiters.delete(wake);
        resolve(receipt);
      };
      const wake = () => {
        if (satisfied()) finish(entry.last);
        else if (this.closed || entry.forgotten) finish(undefined);
      };
      const timer = setTimeout(
        () => finish(undefined),
        options.timeoutMs ?? 30_000,
      );
      entry.waiters.add(wake);
    });
  }

  /**
   * Stop listening and remove this endpoint's record and socket. Pending
   * {@link PeerEndpoint.awaitReceipt} calls resolve `undefined`. Safe to
   * call more than once.
   *
   * 日本語
   * 待ち受けを止め、このエンドポイントのレコードとソケットを削除する。待機中の
   * {@link PeerEndpoint.awaitReceipt} は `undefined` で resolve する。複数回呼んでも安全。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.beginClose();
    await this.inbox.close();
    await removeOwnRecord(this.recordFile, this.sessionId);
  }

  // 【補足】process 'exit' ハンドラ用の同期版 close。'exit' イベント中は非同期処理が実行されないため。
  private closeSync(): void {
    if (this.closed) return;
    this.beginClose();
    this.inbox.closeSync();
    removeOwnRecordSync(this.recordFile, this.sessionId);
  }

  private beginClose(): void {
    this.closed = true;
    if (this.exitHook) {
      process.removeListener('exit', this.exitHook);
      this.exitHook = undefined;
    }
    for (const entry of this.sends.values()) wakeAll(entry);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PeerEndpointError('closed', 'this peer endpoint is closed');
    }
  }

  // 【補足】登録簿から生きているレコードを読み、到達可能なエントリに変換する（directory.ts）。
  private async directory(
    collapseTwins: boolean,
  ): Promise<PeerDirectoryEntry[]> {
    return reachableEntries(
      await readLiveSessionRecords(this.registryDir),
      undefined,
      { collapseTwins },
    );
  }

  /**
   * Everyone but this endpoint. Excluded by session id, so another process
   * running with the same id — which an endpoint given a stable
   * `sessionId` can be — is excluded too, rather than messaged as a peer.
   *
   * 日本語
   * このエンドポイント以外の全員。セッション ID で除外するので、同じ ID で動いている別プロセス
   * （固定の `sessionId` を与えたエンドポイントならあり得る）も、ピアとしてメッセージを送らずに除外する。
   */
  private othersIn(
    directory: readonly PeerDirectoryEntry[],
  ): PeerDirectoryEntry[] {
    return directory.filter((peer) => peer.sessionId !== this.sessionId);
  }

  // 【補足】自分自身をディレクトリエントリの形にしたもの。send() で宛先が自分かどうかの判定に使う。
  private selfEntry(): PeerDirectoryEntry {
    return {
      sessionId: this.sessionId,
      name: this.name,
      ref: this.ref,
      cwd: flattenPeerLabel(this.cwd),
      pid: process.pid,
      kind: this.kind,
      ipcPath: this.ipcPath,
      ipcToken: this.ipcToken,
      startedAt: this.startedAt,
    };
  }

  // 【補足】送信を台帳に登録し、上限を超えたら最も古いもの（Map の先頭キー）から忘れる。
  private track(msgId: string, address: string): void {
    this.sends.set(canonicalizeMsgId(msgId), {
      msgId,
      address,
      state: 'pending',
      waiters: new Set(),
    });
    while (this.sends.size > MAX_TRACKED_SENDS) {
      const oldest = this.sends.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
  }

  // 【補足】台帳から削除し、待機中の awaitReceipt を起こして undefined で終わらせる。
  private forget(msgId: string): void {
    const key = canonicalizeMsgId(msgId);
    const entry = this.sends.get(key);
    if (!entry) return;
    this.sends.delete(key);
    entry.forgotten = true;
    wakeAll(entry);
  }

  // 【補足】inbox.ts の onFrame から呼ばれる受信の入り口。control は受領通知、user はメッセージ。
  private handleFrame(frame: PeerFrame): void {
    if (this.closed) return;
    if (frame.type === 'control') {
      this.applyReceipt(frame);
    } else {
      this.receive(frame);
    }
  }

  private applyReceipt(frame: PeerControlFrame): void {
    this.settle(frame.origMsgId, frame);
    if (frame.status !== 'dropped') return;
    // One drop receipt can stand for a burst. The transition table only
    // lets a still-pending message become dropped, so an id in the list
    // that already moved on is left where it is.
    // 1 つの drop 受領通知は、まとまった送信（バースト）全体を表すことがある。遷移表は pending のメッセージだけを
    // dropped にできるので、リスト内の ID で既に先へ進んだものはそのまま残る。
    for (const msgId of frame.droppedMsgIds ?? []) this.settle(msgId, frame);
  }

  private settle(msgId: string, frame: PeerControlFrame): void {
    const entry = this.sends.get(canonicalizeMsgId(msgId));
    // A receipt names an id, and anything that can reach this inbox can
    // write one for any id. Only ids this endpoint sent are answered for,
    // and only a receipt that moves the message is reported.
    // 受領通知は ID を指定するだけで、この受信箱に到達できる者なら誰でも任意の ID の通知を書ける。
    // そのため、このエンドポイントが送った ID だけを扱い、メッセージの状態を進める通知だけを報告する。
    if (!entry || !RECEIPT_TRANSITIONS[entry.state].has(frame.status)) return;
    const receipt: PeerReceipt = {
      msgId: entry.msgId,
      address: entry.address,
      status: frame.status,
      previous: entry.state,
      // Written by whatever answered, and bound for a person: flattened
      // like every other label that crosses in, so it cannot carry escape
      // sequences or a megabyte of text into a terminal or a prompt.
      // 応答した何者かが書いたもので、人に見せるもの。外から入ってくる他のラベルと同様に平坦化するので、
      // エスケープシーケンスや 1MB のテキストを端末やプロンプトに持ち込むことはできない。
      ...(frame.reason !== undefined
        ? { reason: flattenPeerLabel(frame.reason) }
        : {}),
      ...(frame.dropReason !== undefined
        ? { dropReason: frame.dropReason }
        : {}),
    };
    entry.state = frame.status;
    entry.last = receipt;
    wakeAll(entry);
    const onReceipt = this.options.onReceipt;
    if (onReceipt) this.invoke(() => onReceipt(receipt));
  }

  // 【補足】user フレーム受信時の処理。手順:
  //   1. 既に回答済みの msgId なら同じ回答を再送（重複処理しない）
  //   2. 別セッション宛て（toSessionId 不一致）なら misaddressed
  //   3. onMessage があれば delivered、無ければ refused として記憶し、先に受領通知を返す
  //   4. onMessage を呼ぶ（例外は onError へ）
  private receive(frame: PeerUserFrame): void {
    const key = canonicalizeMsgId(frame.msgId);
    const answered = this.answered.get(key);
    if (answered !== undefined) {
      this.reply(frame, answered);
      return;
    }
    // A frame pinned to another session was written for whoever held this
    // address before. Not remembered: the id belongs to that session.
    // 別セッションに固定されたフレームは、以前このアドレスを持っていた者宛てに書かれたもの。
    // 記憶はしない: その ID はそのセッションのものだから。
    if (
      frame.toSessionId !== undefined &&
      frame.toSessionId !== this.sessionId
    ) {
      this.reply(frame, 'misaddressed');
      return;
    }
    const onMessage = this.options.onMessage;
    const status: PeerDeliveryStatus = onMessage ? 'delivered' : 'refused';
    this.answered.set(key, status);
    while (this.answered.size > MAX_REMEMBERED_MESSAGES) {
      const oldest = this.answered.keys().next().value;
      if (oldest === undefined) break;
      this.answered.delete(oldest);
    }
    // Answered before the handler runs, so the sender is not kept waiting
    // on whatever the handler does with the message.
    // ハンドラを実行する前に回答する。そうすれば送信者は、ハンドラがメッセージで何をするかを待たされない。
    this.reply(frame, status);
    if (!onMessage) return;
    const message: PeerInboundMessage = {
      msgId: frame.msgId,
      content: frame.message.content,
      priority: frame.priority,
      ...(frame.from !== undefined ? { from: frame.from } : {}),
      ...(frame.fromName !== undefined
        ? { fromName: flattenPeerLabel(frame.fromName) }
        : {}),
      ...(frame.fromMode !== undefined ? { fromMode: frame.fromMode } : {}),
    };
    this.invoke(() => onMessage(message));
  }

  /**
   * Best-effort: a sender that has exited, or that gave no address, simply
   * never hears back.
   *
   * 日本語
   * ベストエフォート: 既に終了した送信者や、アドレスを示さなかった送信者には、単に返事が届かない。
   * 【補足】受領通知を送信者の受信箱（frame.from）へ、送信者が渡した replyToken で認証して送る。
   * 失敗は無視する（.catch(() => {})）ので await しない（fire-and-forget）。
   */
  private reply(frame: PeerUserFrame, status: PeerDeliveryStatus): void {
    if (!frame.from) return;
    sendPeerFrame(
      frame.from,
      buildDeliveryStatusFrame({
        status,
        origMsgId: frame.msgId,
        from: this.ipcPath,
      }),
      frame.replyToken !== undefined ? { authToken: frame.replyToken } : {},
    ).catch(() => {});
  }

  // 【補足】利用者のコールバックを安全に呼ぶ。同期例外も、返された Promise の reject も onError に回す。
  // コールバックの失敗で受信処理全体が止まらないようにするため。
  private invoke(callback: () => void | Promise<void>): void {
    try {
      const result = callback();
      if (result instanceof Promise) {
        result.catch((error: unknown) => this.reportError(error));
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportError(error: unknown): void {
    const onError = this.options.onError;
    if (!onError) return;
    try {
      onError(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // Nowhere left to report it.
      // もう報告する先がない。
    }
  }
}

// 【補足】待機者全員を起こす。wake() 内で waiters から自分を削除するため、配列にコピーしてから回す。
function wakeAll(entry: TrackedSend): void {
  for (const wake of [...entry.waiters]) wake();
}

// 【補足】内部用のディレクトリエントリを、公開用の PeerSessionSummary に変換する（ipcPath/ipcToken は含めない）。
function summarize(
  peer: PeerDirectoryEntry,
  address: string,
): PeerSessionSummary {
  return {
    sessionId: peer.sessionId,
    name: peer.name,
    ref: peer.ref,
    address,
    cwd: peer.cwd,
    pid: peer.pid,
    kind: peer.kind,
    startedAt: peer.startedAt,
  };
}
