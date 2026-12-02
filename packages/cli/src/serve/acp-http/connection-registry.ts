/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP-over-HTTP（`/acp` エンドポイント）の「論理的な接続」と、
// 接続にぶら下がる「セッション単位のストリーム」の状態を管理する。
// - AcpConnection: `initialize` で発行される 1 接続（`Acp-Connection-Id`）。接続単位のストリーム
//   （SSE / WebSocket）、セッションごとの SessionBinding、エージェント→クライアントの保留リクエスト
//   （パーミッション確認など）、送信前のフレームバッファ、再接続の猶予（grace）タイマーを持つ。
// - ConnectionRegistry: 接続 ID → AcpConnection の対応表。同時接続数の上限とアイドル掃除（sweep）を行う。
// 主な利用箇所: packages/cli/src/serve/acp-http/index.ts（HTTP/WS ハンドラ。create/attach/detach を呼ぶ）、
// packages/cli/src/serve/acp-http/dispatch.ts（JSON-RPC ディスパッチャ。sendSessionReply や
// endReplayDeferral、pumpSessionEvents からのイベント送出）。
// 重要な設計: 再接続時の「リングバッファからの再送（ring replay）」と、帯域外の JSON-RPC 応答
// （session/prompt の結果など）の順序を保つための遅延（deferral）制御。§1.8 は設計ドキュメントの節番号。

import { randomUUID } from 'node:crypto';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { logSafe } from './json-rpc.js';
import {
  ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION,
  ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION,
  AcpPreAttachBudget,
  type AcpPreAttachLease,
} from './pre-attach-budget.js';
import type {
  DeliveryResult,
  TransportCloseReason,
  TransportStream,
} from './transport-stream.js';

/** Default cap on concurrent live connections (mirrors a bounded resource). （同時に生存できる接続数の既定上限。有限なリソースを模したもの） */
const DEFAULT_MAX_CONNECTIONS = 64;

/**
 * Invoked when a session/connection tears down while an agent→client
 * request (e.g. a permission prompt) is still outstanding, so the bridge
 * isn't left blocked awaiting a vote that will never arrive.
 *
 * 日本語
 * エージェント→クライアントのリクエスト（例: パーミッション確認）が未回答のままセッション／接続が
 * 破棄されたときに呼ばれる。これにより bridge が、決して届かない投票（vote）を待ってブロックされた
 * ままになるのを防ぐ。
 *
 * 【補足】戻り値 true はキャンセル成功。false の場合は abandonPendingForSession が「MEDIATOR STUCK」を
 * ログに出す。実体は index.ts で ConnectionRegistry に渡される。
 */
export type AbandonPendingFn = (
  req: PendingClientRequest,
  clientId: string | undefined,
) => boolean;

/**
 * Best-effort bridge detach for a session's bridge-stamped clientId on
 * teardown. Without it, `session/new`/`load`/`resume`-registered client ids
 * stay visible in `knownClientIds()`/`votersForSession()` after the ACP
 * connection is gone — skewing permission mediation + origin validation.
 * ACP clients can't clean this up themselves (the id isn't on the wire).
 *
 * 日本語
 * 破棄時に、セッションの bridge が付与した clientId をベストエフォートで bridge から切り離す（detach）。
 * これが無いと、`session/new`/`load`/`resume` で登録されたクライアント ID が ACP 接続の消滅後も
 * `knownClientIds()`/`votersForSession()` に見え続け、パーミッションの仲介（mediation）や
 * 送信元（origin）検証を歪めてしまう。ACP クライアントはその ID を通信上で知らないため、
 * 自分で後始末することはできない。
 */
export type DetachSessionFn = (
  sessionId: string,
  clientId: string | undefined,
) => void;

// 【補足】フレームの配送結果を通知してもらうためのコールバック集（受領証）。delivered（配送済み）、
// discarded（破棄された）、outcomeUnknown（配送されたか不明。任意実装。未実装なら delivered 扱い）
// のいずれか 1 回だけ呼ばれる（trackReceipt / settlePrepared で二重呼び出しを防止）。
export interface DeliveryReceipt {
  delivered(): void;
  discarded(): void;
  outcomeUnknown?(): void;
}

// 【補足】送信準備済み（JSON シリアライズ済み）のフレーム。ストリーム未接続時のバッファや、
// 配送中（pendingDeliveries）の追跡に使う内部型。
//   - payload: UTF-8 にエンコード済みの本体。sequence: 生成順の連番（再キュー時に順序を保つ）。
//   - id: バスのイベント ID（SSE の `id:` 再開カーソル）。JSON-RPC 応答では undefined。
//   - lease: 未接続時バッファ用の予算（AcpPreAttachBudget）の予約。配送／破棄で解放する。
//   - requeueOnStreamReplacement: ストリーム差し替え時に再送対象とするか（JSON-RPC 応答用）。
//   - deliveryAttempt / deliveryStream: 何回目の配送試行か・どのストリームで配送中か（古い結果を無視するため）。
//   - resolve: 呼び出し元へ返した Promise<DeliveryResult> を完了させる関数。
interface PreparedFrame {
  payload: Buffer;
  sequence: number;
  id?: number;
  /**
   * For DEFERRED out-of-band replies only (`sendSessionReply`, always id-less):
   * the bus head id at the moment the reply was produced. The reply must not be
   * released to the wire until the pump has delivered every content event up to
   * this id — otherwise a prompt result produced during a slow ring replay could
   * land ahead of tail content that is still queued behind `replay_complete`
   * (§1.8 W1). `undefined` ⇒ release at the next boundary unconditionally.
   *
   * 日本語
   * 遅延された帯域外応答（`sendSessionReply`、常に id 無し）専用: 応答が生成された瞬間のバスの
   * 先頭 ID。ポンプ（イベント送出ループ）がこの ID までのすべてのコンテンツイベントを配送し終えるまで、
   * 応答を通信路に出してはならない —— そうしないと、遅いリング再送中に生成されたプロンプト結果が、
   * `replay_complete` の後ろにまだ並んでいる末尾コンテンツより先に届いてしまう（§1.8 W1）。
   * `undefined` ⇒ 次の境界で無条件に解放する。
   */
  anchorId?: number;
  receipt?: DeliveryReceipt;
  receiptSettled?: boolean;
  lease?: AcpPreAttachLease;
  binding?: SessionBinding;
  requeueOnStreamReplacement?: boolean;
  deliveryAttempt?: number;
  deliveryStream?: TransportStream;
  resolve: (result: DeliveryResult) => void;
}

/**
 * Tracks one logical ACP-over-HTTP connection (RFD #721). A connection is
 * minted at `initialize`, keyed by `Acp-Connection-Id`, and may host many
 * sessions — each with its own session-scoped SSE stream.
 *
 * 日本語
 * 1 つの論理的な ACP-over-HTTP 接続を追跡する（RFD #721）。接続は `initialize` 時に発行され、
 * `Acp-Connection-Id` をキーとし、多数のセッションを持てる —— 各セッションは独自の
 * セッション単位 SSE ストリームを持つ。
 *
 * 【注意: 実装との差異】このコメントは「接続」の説明だが、実際に付いているのは SessionBinding
 * （接続内の 1 セッション分の状態）インターフェースである。接続そのものは下の AcpConnection クラス。
 * SessionBinding は、セッション ID、bridge 付与のクライアント ID、セッション用ストリーム、
 * 未接続時バッファ、購読の中断コントローラー、再接続猶予タイマー、再送遅延フラグなどをまとめたもの。
 */
export interface SessionBinding {
  sessionId: string;
  /**
   * The clientId the bridge STAMPED for this session at create/attach.
   * The bridge ignores caller-supplied ids it has never issued and mints
   * a fresh one (returned on `spawnOrAttach`/`loadSession`), so every
   * later per-session call (`sendPrompt`, permission votes, …) must echo
   * THIS id, not the connection's own — otherwise the bridge rejects it
   * with "client id is not registered for session".
   *
   * 日本語
   * 作成／アタッチ時に bridge がこのセッションに「付与した」clientId。bridge は自分が発行していない
   * 呼び出し側指定の ID を無視して新しい ID を発行する（`spawnOrAttach`/`loadSession` で返される）ため、
   * 以後のセッション単位の呼び出し（`sendPrompt`、パーミッション投票など）はすべて、接続自身の ID ではなく
   * 「この」ID を返さなければならない —— さもないと bridge は "client id is not registered for session"
   * で拒否する。
   */
  clientId?: string;
  /** Session-scoped SSE stream (the client's `GET /acp` with both headers). （セッション単位の SSE ストリーム。接続 ID とセッション ID の両ヘッダー付きの `GET /acp`） */
  stream?: TransportStream;
  /** Stable across a transport detach while `stream` is temporarily absent. （`stream` が一時的に無いトランスポート切断中も保たれる。WS のように接続ストリームを共用しているかの印） */
  usesConnectionStream?: boolean;
  /**
   * Frames emitted before the session stream attached, flushed on attach.
   * Each keeps its bus event id (when it has one) so the SSE `id:` resume
   * cursor survives the buffer → live-stream handoff.
   *
   * 日本語
   * セッションストリームがアタッチされる前に出力されたフレーム。アタッチ時に吐き出される（flush）。
   * 各フレームはバスのイベント ID（あれば）を保持するので、SSE の `id:` 再開カーソルが
   * バッファ → ライブストリームへの引き継ぎ後も維持される。
   */
  buffer: PreparedFrame[];
  ownedFrames: number;
  ownedBytes: number;
  /**
   * Aborts the bridge event subscription tied to the CURRENT session
   * stream. Replaced with a fresh controller on every re-attach — a
   * controller, once aborted (on stream close), can never resume, so
   * reusing it across reconnects would leave the new stream permanently
   * event-starved.
   *
   * 日本語
   * 「現在の」セッションストリームに紐づく bridge のイベント購読を中断する。再アタッチのたびに
   * 新しいコントローラーに置き換えられる —— コントローラーは一度（ストリームのクローズで）中断されると
   * 二度と再開できないため、再接続をまたいで使い回すと新しいストリームが永久にイベントを受け取れなくなる。
   */
  abort: AbortController;
  /**
   * Aborts the in-flight `session/prompt` for this session. Set by
   * `handlePrompt` while a prompt runs; aborted on `session/cancel` and on
   * session/connection teardown so a disconnecting client doesn't leave
   * the agent burning model quota on a result nobody will read.
   *
   * 日本語
   * このセッションで処理中の `session/prompt` を中断する。プロンプト実行中に `handlePrompt` が設定し、
   * `session/cancel` やセッション／接続の破棄時に中断される。切断したクライアントのせいで、誰も読まない
   * 結果のためにエージェントがモデルの利用枠（quota）を消費し続けることを防ぐ。
   */
  promptAbort?: AbortController;
  // 【補足】バックグラウンドのワークフロー承認（このセッションへの承認要求の配送）を一時停止する関数と、
  // それを再開する関数。猶予切れでもプロンプトを保持する場合（detachSessionStream）に suspend し、
  // 再アタッチ時や破棄時に resume する。
  suspendWorkflowApprovals?: () => (() => void) | undefined;
  resumeWorkflowApprovals?: () => void;
  /**
   * Armed by `detachSessionStream` when the session stream closes at the
   * transport level (proxy idle-close, network blip) WITHOUT an explicit
   * `session/close`. The binding — ownership, prompt, bridge-client — is kept
   * alive across the window so a reconnect (`attachSessionStream`) can resume
   * (ring replay backfills the gap, §1.8). If no reconnect arrives the timer
   * fires the full teardown, bounding the runaway-prompt cost. Cleared on
   * reconnect and on teardown.
   *
   * 日本語
   * 明示的な `session/close` 無しにトランスポート層でセッションストリームが閉じた（プロキシの
   * アイドル切断、ネットワークの瞬断）ときに `detachSessionStream` が設定する。バインディング ——
   * 所有権、プロンプト、bridge クライアント —— はこの猶予期間中も維持され、再接続
   * （`attachSessionStream`）で再開できる（隙間はリング再送で埋められる、§1.8）。再接続が来なければ
   * タイマーが完全な破棄を実行し、暴走プロンプトのコストに上限を設ける。再接続時と破棄時にクリアされる。
   */
  graceTimer?: ReturnType<typeof setTimeout>;
  /**
   * Set from the CURRENT attach mode on every `attachSessionStream`: armed on a
   * resumptive attach (with a `Last-Event-ID`), cleared on a fresh one (no
   * `Last-Event-ID`) — never a one-way latch, or an aborted resume that skipped
   * its flush would strand the flag and buffer every later reply forever. Also
   * cleared when the ring replay boundary passes (`replay_complete` →
   * `flushBufferedSessionFrames`). While set, OUT-OF-BAND session JSON-RPC
   * replies (`replySession` — e.g. a `session/prompt` result that finishes
   * mid-replay) are deferred into `buffer` instead of written live, so they
   * can't overtake replay frames that haven't been sent yet. The flush boundary
   * is `replay_complete` ONLY: `state_resync_required` is deliberately NOT one —
   * the EventBus emits it BEFORE the replay frames, so flushing there would put
   * deferred replies ahead of replayed content (the §1.8 reordering bug). In-band
   * pump frames (`translateEvent`, including the `replay_complete` frame itself)
   * are unaffected — they're already produced in replay order.
   *
   * 日本語
   * `attachSessionStream` のたびに「現在の」アタッチモードから設定される: 再開型アタッチ
   * （`Last-Event-ID` あり）では立ち、新規アタッチ（`Last-Event-ID` なし）では下ろされる —— 一方向の
   * ラッチ（立ちっぱなし）にはしない。さもないと、flush を飛ばして中断された再開がフラグを取り残し、
   * 以後のすべての応答を永久にバッファしてしまう。リング再送の境界を通過したとき
   * （`replay_complete` → `flushBufferedSessionFrames`）にも下ろされる。立っている間、帯域外の
   * セッション JSON-RPC 応答（`replySession` —— 例: 再送の途中で終わった `session/prompt` の結果）は
   * ライブで書き出さずに `buffer` へ遅延させ、まだ送られていない再送フレームを追い越さないようにする。
   * flush の境界は `replay_complete` のみ: `state_resync_required` は意図的に境界にしない ——
   * EventBus はそれを再送フレームの「前に」出すので、そこで flush すると遅延応答が再送コンテンツより
   * 先に出てしまう（§1.8 の順序逆転バグ）。帯域内のポンプフレーム（`translateEvent`、
   * `replay_complete` フレーム自体を含む）は影響を受けない —— 既に再送順で生成されているため。
   */
  replayPending?: boolean;
  /**
   * Set after ACP `session/load` when the bridge used response-mode history
   * replay. The first session stream attach rereads the bridge replay snapshot
   * and emits it; the binding keeps only this lightweight marker, not the
   * potentially large replay arrays.
   *
   * 日本語
   * ACP の `session/load` で bridge がレスポンスモードの履歴再送を使った後に設定される。最初の
   * セッションストリームのアタッチ時に bridge の再送スナップショットを読み直して出力する。
   * バインディングが保持するのはこの軽量な印だけで、潜在的に大きな再送配列そのものは持たない。
   */
  initialReplayPending?: boolean;
}

/** An agent→client request awaiting the client's JSON-RPC response. （クライアントの JSON-RPC 応答を待っている、エージェント→クライアントのリクエスト） */
export interface PendingClientRequest {
  sessionId: string;
  /** Maps the JSON-RPC id we issued back to the bridge's permission id. （こちらが発行した JSON-RPC id を bridge のパーミッション id に対応付ける） */
  bridgeRequestId: string;
  kind: 'permission';
  /** This connection holds a delivery copy of a workflow-owned request. （この接続はワークフロー所有のリクエストの配送用コピーを持っているだけ、という印） */
  backgroundWorkflowApproval?: { originatorClientId?: string };
}

// 【補足】セッション所有権の「世代」スナップショット。dispatch.ts の session/new・load などの
// 非同期処理の開始時に captureSessionOwnershipIdentity() で取得し、bridge 呼び出しの完了後に
// canCommitSessionOwnership() で「その間に close や再ロードが起きていないか」を確認するために使う
// （楽観的ロックのバージョン番号に近い考え方）。
export interface SessionOwnershipIdentity {
  binding: SessionBinding | undefined;
  generation: number;
}

interface SessionOwnershipState {
  generation: number;
  captures: number;
}

// 【補足】保留中リクエストを、それを持つ接続と JSON-RPC id と一緒に返すための参照型（検索結果用）。
export interface PendingClientRequestRef {
  conn: AcpConnection;
  id: string;
  req: PendingClientRequest;
}

// 【補足】AcpConnectionDiagnostic / ConnectionRegistrySnapshot は運用診断用の集計値
// （daemon-status.ts や run-qwen-serve.ts の状態表示で使われる）。接続 ID は先頭 8 文字だけ出して秘匿する。
export interface AcpConnectionDiagnostic {
  connectionIdPrefix: string;
  fromLoopback: boolean;
  destroyed: boolean;
  lastActiveMs: number;
  ownedSessionCount: number;
  sessionBindingCount: number;
  closingSessionCount: number;
  pendingClientRequests: number;
  connectionStreamOpen: boolean;
  sessionStreams: number;
  sseStreams: number;
  wsStreams: number;
  bufferedConnectionFrames: number;
  bufferedSessionFrames: number;
  pendingDeliveryFrames: number;
  preAttachOwnedFrames: number;
  preAttachOwnedBytes: number;
}

export interface ConnectionRegistrySnapshot {
  connectionCount: number;
  connectionCap: number | null;
  connectionStreams: number;
  sessionStreams: number;
  sseStreams: number;
  wsStreams: number;
  pendingClientRequests: number;
  bufferedConnectionFrames: number;
  bufferedSessionFrames: number;
  pendingDeliveryFrames: number;
  preAttachOwnedFrames: number;
  preAttachOwnedBytes: number;
  preAttachGuardFailures: number;
  connections: AcpConnectionDiagnostic[];
}

// 【補足】AcpConnection: 1 つの論理 ACP 接続の状態とフレーム送信を管理するクラス。
// 生成は ConnectionRegistry.create()（index.ts の `initialize` 処理から呼ばれる）。
// フレーム送信の基本の流れ:
//   1. sendConn / sendSession / sendSessionReply で送信要求を受ける。
//   2. ストリームが生きていて順序上問題なければ即時送信、そうでなければ PreparedFrame として
//      バッファに積む（prepareAndBuffer）。バッファには接続・デーモン全体の予算（上限）がある。
//   3. attachConnStream / attachSessionStream でストリームが付いたらバッファを吐き出す。
//   4. 配送結果（DeliveryResult）で lease を解放し、receipt を通知し、Promise を解決する（settlePrepared）。
// `preserveRunningPromptsOnDisconnect` が true の場合、切断後もプロンプトの実行を継続させる
// （リモート入口の資格情報を取り消してもジョブは止めない用途）。
export class AcpConnection {
  preserveRunningPromptsOnDisconnect = false;
  readonly connectionId: string;
  /** Connection-scoped SSE stream (the client's `GET /acp` with only the conn header). （接続単位の SSE ストリーム。接続ヘッダーだけ付いた `GET /acp`。WS の場合は WS 自体） */
  connStream?: TransportStream;
  private readonly abortController = new AbortController();
  readonly abortSignal = this.abortController.signal;
  /** Frames emitted before the connection stream attached, flushed on attach. （接続ストリームのアタッチ前に出力されたフレーム。アタッチ時に吐き出される） */
  // 【補足】pendingDeliveries: ストリームに書き込み中で結果待ちのフレーム。
  // ownedFrames / ownedBytes: この接続がバッファで保持しているフレーム数とバイト数（接続単位の予算計算用）。
  // connOwnedFrames: そのうち接続ストリーム用バッファ分。pendingReceipts: 未通知の受領証（destroy で破棄通知する）。
  // sessionOwnershipStates: セッションごとの所有権の世代番号と取得中の数（SessionOwnershipIdentity 参照）。
  private readonly connBuffer: PreparedFrame[] = [];
  private readonly pendingDeliveries = new Set<PreparedFrame>();
  private nextPreparedSequence = 0;
  private ownedFrames = 0;
  private ownedBytes = 0;
  private connOwnedFrames = 0;
  private readonly pendingReceipts = new Set<DeliveryReceipt>();
  private readonly sessionOwnershipStates = new Map<
    string,
    SessionOwnershipState
  >();
  readonly sessions = new Map<string, SessionBinding>();
  /**
   * Sessions this connection created (`session/new`) or explicitly
   * attached to (`session/load`/`resume`). Per-session operations
   * (subscribe, prompt, cancel, …) are gated on membership here so one
   * connection can't drive or eavesdrop on a session it never claimed.
   *
   * 日本語
   * この接続が作成した（`session/new`）、または明示的にアタッチした（`session/load`/`resume`）セッション。
   * セッション単位の操作（購読、プロンプト、キャンセルなど）はここへの所属で制限され、ある接続が
   * 自分の取得していないセッションを操作したり盗聴したりできないようにする。
   */
  readonly ownedSessions = new Set<string>();
  /**
   * Sessions with an in-flight `session/close` (between the synchronous
   * ownership-revoke and the bridge close + local teardown). `session/load`
   * / `resume` reject for an id in this set so a close racing a re-load
   * can't have its `finally` teardown destroy the freshly-loaded session.
   *
   * 日本語
   * `session/close` が処理中のセッション（同期的な所有権の取り消しから、bridge の close とローカルの
   * 破棄が終わるまでの間）。この集合にある ID への `session/load` / `resume` は拒否され、再ロードと
   * 競合した close の `finally` での破棄が、ロードしたばかりのセッションを壊さないようにする。
   */
  readonly closingSessions = new Set<string>();
  /** Agent→client requests awaiting a client response, keyed by JSON-RPC id. （クライアントの応答を待つエージェント→クライアントのリクエスト。JSON-RPC id がキー） */
  readonly pending = new Map<string, PendingClientRequest>();
  /** Daemon-issued client id reused across this connection's bridge calls. （デーモンが発行したクライアント ID。この接続の bridge 呼び出しで使い回される） */
  readonly clientId: string;
  /**
   * True when the `initialize` POST arrived from a kernel-stamped loopback
   * peer. Threaded into per-session bridge contexts so the `local-only`
   * permission policy can gate votes by transport — mirrors the REST
   * surface's `detectFromLoopback(req)`. NOT derived from forgeable
   * headers (`X-Forwarded-For` etc).
   *
   * 日本語
   * `initialize` の POST が、カーネルが刻印したループバック（localhost）の相手から届いた場合に true。
   * セッション単位の bridge コンテキストへ渡され、`local-only` パーミッションポリシーがトランスポートで
   * 投票を制限できるようにする —— REST 側の `detectFromLoopback(req)` と同じ。偽装可能なヘッダー
   * （`X-Forwarded-For` など）からは導出しない（セキュリティ上の理由）。
   */
  readonly fromLoopback: boolean;
  /**
   * Set by `destroy()`. An in-flight `session/new`/`load`/`resume` whose
   * bridge call resolves AFTER teardown checks this to kill/detach the
   * late-registered session, so a `DELETE` (or idle sweep) racing a spawn
   * doesn't orphan a child process / phantom clientId.
   *
   * 日本語
   * `destroy()` が設定する。破棄の「後に」bridge 呼び出しが解決した処理中の `session/new`/`load`/`resume` は
   * これを確認し、遅れて登録されたセッションを kill／detach する。これにより、`DELETE`（やアイドル掃除）が
   * 起動処理と競合しても、子プロセスや幽霊の clientId が孤児として残らない。
   */
  destroyed = false;
  /**
   * Grace-period reap timer armed when the connection-scoped SSE stream
   * closes; cleared on reconnect (`attachConnStream`) or teardown. Avoids a
   * dead connection locking its `ownedSessions` (and counting against
   * `maxConnections`) for the full 30-min idle TTL.
   *
   * 日本語
   * 接続単位の SSE ストリームが閉じたときに設定される猶予期間付きの回収タイマー。再接続
   * （`attachConnStream`）や破棄でクリアされる。死んだ接続が 30 分のアイドル TTL の間ずっと
   * `ownedSessions` をロックし（`maxConnections` の枠も消費し）続けることを防ぐ。
   */
  connGraceTimer?: ReturnType<typeof setTimeout>;
  /**
   * True once the connection grace timer has fired. The timer is one-shot, so
   * if it fired while a session was still mid-reconnect (`hasRecoverableSession`
   * blocked the reap), nothing would re-check the connection after that session
   * later tore down — it would linger until the 30-min idle sweep. This flag
   * lets `onSessionGraceExpired` (fired when a session grace expires) recognize
   * "the conn grace already elapsed" and run the reap that was deferred.
   *
   * 日本語
   * 接続の猶予タイマーが発火した後に true になる。タイマーは 1 回限りなので、まだセッションが再接続途中
   * （`hasRecoverableSession` が回収を阻止）の時に発火すると、そのセッションが後で破棄されても誰も接続を
   * 再確認せず、30 分のアイドル掃除まで残ってしまう。このフラグにより `onSessionGraceExpired`
   * （セッションの猶予切れ時に発火）が「接続の猶予は既に過ぎた」と認識し、保留していた回収を実行できる。
   */
  connGraceExpired = false;
  /**
   * Set by the transport layer (`index.ts`) when the connection grace timer is
   * armed. Invoked after a session's reclaim grace expires so a connection that
   * was blocked from reaping by a then-recoverable session gets re-evaluated
   * instead of leaking until the idle sweep.
   *
   * 日本語
   * 接続の猶予タイマーを設定するときにトランスポート層（`index.ts`）が設定する。セッションの回収猶予が
   * 切れた後に呼ばれ、当時は回復可能だったセッションのせいで回収を阻まれていた接続が、アイドル掃除まで
   * 漏れ続けずに再評価されるようにする。
   */
  onSessionGraceExpired?: () => void;
  lastActiveMs: number = Date.now();
  private idCounter = 0;

  // 【補足】コンストラクタ。`private readonly` 付き引数はそのままフィールドになる（パラメータプロパティ）。
  // 既定値付き引数（`preAttachBudget = new AcpPreAttachBudget()` など）は省略時にだけ評価される。
  // connectionId が undefined なら randomUUID() で新規発行する。clientId は常に新規 UUID。
  // onFatalConnection は資源上限超過時の接続廃棄をレジストリ側（deleteExact）に委ねるためのコールバック。
  constructor(
    connectionId: string | undefined,
    fromLoopback: boolean,
    private readonly onAbandonPending?: AbandonPendingFn,
    private readonly onDetachSession?: DetachSessionFn,
    private readonly preAttachBudget = new AcpPreAttachBudget(),
    private readonly onFatalConnection?: (
      connection: AcpConnection,
      reason: TransportCloseReason,
    ) => void,
    private readonly maxFramesPerConnection = ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION,
    private readonly maxPayloadBytesPerConnection = ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION,
    private readonly onPreAttachGuardFailure?: () => void,
  ) {
    this.connectionId = connectionId ?? randomUUID();
    this.clientId = randomUUID();
    this.fromLoopback = fromLoopback;
  }

  /**
   * Allocate a fresh JSON-RPC id for an agent→client request. STRING-typed
   * (`_qwen_perm_<conn>_N`) so it can never collide with a client-originated id —
   * JSON-RPC 2.0 permits clients to use any number (incl. negatives) or
   * string, so a numeric namespace wasn't actually safe.
   *
   * 日本語
   * エージェント→クライアントのリクエスト用に新しい JSON-RPC id を割り当てる。文字列型
   * （`_qwen_perm_<conn>_N`）にして、クライアント発の id と決して衝突しないようにしている ——
   * JSON-RPC 2.0 ではクライアントは任意の数値（負数を含む）や文字列を使えるので、数値の名前空間では
   * 実際には安全ではなかった。
   *
   * 【補足】id に接続 ID を埋め込むことで、ConnectionRegistry.findPendingClientRequest() が
   * 全接続を走査せずに O(1) で所有接続を特定できる。
   */
  nextId(): string {
    this.idCounter += 1;
    return `_qwen_perm_${this.connectionId}_${this.idCounter}`;
  }

  // 【補足】最終活動時刻を更新する。アイドル掃除（ConnectionRegistry.sweep）の判定に使われ、
  // 受信 HTTP（registry.get）やイベント配送（dispatch.ts / index.ts）のたびに呼ばれる。
  touch(): void {
    this.lastActiveMs = Date.now();
  }

  ownSession(sessionId: string): void {
    this.ownedSessions.add(sessionId);
  }

  ownsSession(sessionId: string): boolean {
    return this.ownedSessions.has(sessionId);
  }

  // 【補足】このセッションに、プロンプト由来（バックグラウンドワークフロー由来ではない）の
  // 未回答パーミッション要求があるか。猶予切れ時にプロンプトを保持するかの判定に使う。
  private hasPendingPromptPermission(sessionId: string): boolean {
    for (const req of this.pending.values()) {
      if (req.sessionId === sessionId && !req.backgroundWorkflowApproval) {
        return true;
      }
    }
    return false;
  }

  // 【補足】セッション所有権の 3 点セット:
  //   - capture...: 非同期処理の開始時に現在の binding と世代番号を記録し、取得数を +1 する。
  //   - canCommit...: 完了時に、接続が破棄されておらず、close 中でもなく、世代も binding も
  //     変わっていなければ true（＝結果を確定してよい）。
  //   - release...: 取得数を -1 し、0 になったら状態を削除する（メモリリーク防止）。
  // 世代番号は closeSessionStream() で +1 される。呼び出し元: dispatch.ts のセッション作成・ロード処理。
  captureSessionOwnershipIdentity(sessionId: string): SessionOwnershipIdentity {
    let state = this.sessionOwnershipStates.get(sessionId);
    if (!state) {
      state = { generation: 0, captures: 0 };
      this.sessionOwnershipStates.set(sessionId, state);
    }
    state.captures += 1;
    return {
      binding: this.sessions.get(sessionId),
      generation: state.generation,
    };
  }

  canCommitSessionOwnership(
    sessionId: string,
    ownership: SessionOwnershipIdentity,
  ): boolean {
    return (
      !this.destroyed &&
      !this.closingSessions.has(sessionId) &&
      this.sessionOwnershipStates.get(sessionId)?.generation ===
        ownership.generation &&
      this.sessions.get(sessionId) === ownership.binding
    );
  }

  releaseSessionOwnershipIdentity(
    sessionId: string,
    ownership: SessionOwnershipIdentity,
  ): void {
    const state = this.sessionOwnershipStates.get(sessionId);
    if (!state || state.generation < ownership.generation) return;
    state.captures -= 1;
    if (state.captures === 0) {
      this.sessionOwnershipStates.delete(sessionId);
    }
  }

  // 【補足】セッションの binding を取得し、無ければ空の binding を作って登録する。
  // 送信系（sendSession）は意図的にこれを使わず lookup のみにしている（幽霊 binding の復活防止）。
  getOrCreateSession(sessionId: string): SessionBinding {
    let binding = this.sessions.get(sessionId);
    if (!binding) {
      binding = {
        sessionId,
        abort: new AbortController(),
        buffer: [],
        ownedFrames: 0,
        ownedBytes: 0,
      };
      this.sessions.set(sessionId, binding);
    }
    return binding;
  }

  // 【補足】initialReplayPending の設定・参照・解除。session/load のレスポンスモード履歴再送を、
  // 最初のストリームアタッチ時に一度だけ行うための印（SessionBinding.initialReplayPending 参照）。
  markInitialReplayPending(sessionId: string): void {
    this.getOrCreateSession(sessionId).initialReplayPending = true;
  }

  hasInitialReplayPending(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.initialReplayPending === true;
  }

  markInitialReplayComplete(sessionId: string): void {
    const binding = this.sessions.get(sessionId);
    if (binding) binding.initialReplayPending = false;
  }

  // 【補足】診断用の集計値を作る。生きているストリームを Set に集めて重複を除いてから SSE/WS の数を数える
  // （WS では接続ストリームとセッションストリームが同一オブジェクトになり得るため）。
  getDiagnostic(): AcpConnectionDiagnostic {
    const liveStreams = new Set<TransportStream>();
    if (this.connStream && !this.connStream.isClosed) {
      liveStreams.add(this.connStream);
    }
    let sessionStreams = 0;
    let bufferedSessionFrames = 0;
    let pendingDeliveryFrames = 0;
    for (const binding of this.sessions.values()) {
      bufferedSessionFrames += binding.buffer.length;
      pendingDeliveryFrames += binding.buffer.filter(
        (prepared) =>
          prepared.lease !== undefined &&
          prepared.deliveryAttempt !== undefined,
      ).length;
      if (binding.stream && !binding.stream.isClosed) {
        sessionStreams += 1;
        liveStreams.add(binding.stream);
      }
    }
    let sseStreams = 0;
    let wsStreams = 0;
    for (const stream of liveStreams) {
      if (stream.kind === 'sse') sseStreams += 1;
      if (stream.kind === 'ws') wsStreams += 1;
    }
    return {
      connectionIdPrefix: this.connectionId.slice(0, 8),
      fromLoopback: this.fromLoopback,
      destroyed: this.destroyed,
      lastActiveMs: this.lastActiveMs,
      ownedSessionCount: this.ownedSessions.size,
      sessionBindingCount: this.sessions.size,
      closingSessionCount: this.closingSessions.size,
      pendingClientRequests: this.pending.size,
      connectionStreamOpen:
        this.connStream !== undefined && !this.connStream.isClosed,
      sessionStreams,
      sseStreams,
      wsStreams,
      bufferedConnectionFrames: this.connBuffer.length,
      bufferedSessionFrames,
      pendingDeliveryFrames:
        pendingDeliveryFrames +
        [...this.pendingDeliveries].filter(
          (prepared) => prepared.lease !== undefined,
        ).length,
      preAttachOwnedFrames: this.ownedFrames,
      preAttachOwnedBytes: this.ownedBytes,
    };
  }

  /** Send a frame on the connection-scoped stream (buffer until it attaches). （接続単位ストリームでフレームを送る。アタッチされるまではバッファする） */
  // 【補足】接続ストリームのフレームは requeueOnStreamReplacement=true（最後の引数）で、ストリームが
  // 差し替わったときに再送対象になる。receipt は trackReceipt で包み、destroy 時に破棄通知できるようにする。
  sendConn(frame: unknown, receipt?: DeliveryReceipt): Promise<DeliveryResult> {
    const trackedReceipt = this.trackReceipt(receipt);
    return this.prepareAndBuffer(
      this.connBuffer,
      frame,
      undefined,
      undefined,
      trackedReceipt,
      undefined,
      true,
    );
  }

  /** True if any session currently has a live (open) SSE stream. （いずれかのセッションが現在生きている（開いた）SSE ストリームを持つなら true） */
  hasLiveSessionStream(): boolean {
    for (const b of this.sessions.values()) {
      if (b.stream && !b.stream.isClosed) return true;
    }
    return false;
  }

  // 【補足】切断後もプロンプトを継続するモードで、まだ中断されていないプロンプトがあるか。
  // true の間はアイドル掃除や接続回収の対象外になる。
  hasRunningDetachedPrompt(): boolean {
    return (
      this.preserveRunningPromptsOnDisconnect &&
      [...this.sessions.values()].some(
        (binding) =>
          binding.promptAbort !== undefined &&
          !binding.promptAbort.signal.aborted,
      )
    );
  }

  // 【補足】プロンプトが終わったときに呼ばれる。切断後継続モードで、ストリームも猶予タイマーも無く、
  // プロンプトも終わり、購読も中断済み（＝クライアントが去った後に完了した）場合に限り、
  // セッションを破棄して接続の再評価を促す。それ以外は何もしない。
  promptSettled(sessionId: string): void {
    const binding = this.sessions.get(sessionId);
    if (
      !this.preserveRunningPromptsOnDisconnect ||
      !binding ||
      binding.stream ||
      binding.graceTimer ||
      binding.promptAbort ||
      !binding.abort.signal.aborted
    )
      return;
    this.closeSessionStream(sessionId);
    this.onSessionGraceExpired?.();
  }

  /**
   * True if any session is mid-reconnect: its transport stream detached but
   * its `SESSION_GRACE_MS` reclaim window is still armed (`graceTimer` set),
   * so the binding — ownership + in-flight prompt — is being held open for an
   * imminent resume. The connection reaper must count these as activity:
   * otherwise, when the connection-scoped stream closes first and a session
   * stream detaches just after, the connection grace timer could delete the
   * whole connection (and `destroy()` abort the prompt) while the session is
   * still inside its OWN grace window — the reconnect would then 404.
   *
   * 日本語
   * いずれかのセッションが再接続途中なら true: トランスポートストリームは切れたが、`SESSION_GRACE_MS` の
   * 回収猶予がまだ有効（`graceTimer` 設定済み）で、バインディング —— 所有権と処理中のプロンプト ——
   * が間近の再開のために保持されている状態。接続の回収処理はこれを活動中とみなさなければならない:
   * さもないと、接続単位ストリームが先に閉じ、直後にセッションストリームが切れた場合に、セッションが
   * まだ「自分の」猶予期間内なのに接続の猶予タイマーが接続全体を削除し（`destroy()` がプロンプトを中断し）、
   * 再接続が 404 になってしまう。
   */
  hasRecoverableSession(): boolean {
    if (this.hasRunningDetachedPrompt()) return true;
    for (const b of this.sessions.values()) {
      if (b.graceTimer) return true;
    }
    return false;
  }

  /** Cancel a pending grace-period reap (e.g. on conn-stream reconnect). （保留中の猶予付き回収を取り消す。例: 接続ストリームの再接続時） */
  clearGraceTimer(): void {
    if (this.connGraceTimer) {
      clearTimeout(this.connGraceTimer);
      this.connGraceTimer = undefined;
    }
    // A fresh grace window (or a reconnect that cancels one) starts clean — the
    // prior window's "already expired" verdict must not carry over.
    // 新しい猶予期間（あるいはそれを取り消す再接続）はまっさらな状態から始まる ——
    // 前の期間の「既に期限切れ」という判定を持ち越してはならない。
    this.connGraceExpired = false;
  }

  /** Attach the connection-scoped stream and flush any buffered frames. （接続単位ストリームをアタッチし、バッファ済みフレームを吐き出す） */
  attachConnStream(stream: TransportStream): void {
    // A reconnect cancels any pending grace-period reap.
    // 再接続は保留中の猶予付き回収を取り消す。
    this.clearGraceTimer();
    const previousStream = this.connStream;
    this.connStream = stream;
    // Move unresolved replies off the old stream before closing it. A queued
    // SSE write can otherwise resolve `closed` without ever reaching the wire.
    // 古いストリームを閉じる前に、未解決の応答をそこから移し替える。そうしないと、キューに入っていた
    // SSE 書き込みが一度も通信路に届かないまま `closed` で解決してしまうことがある。
    // 【補足】移し替えが予算超過で失敗した場合（false）は接続が廃棄済みなので、flush せずに終了する。
    if (previousStream && previousStream !== stream) {
      if (!this.requeuePendingConnectionFrames(previousStream)) {
        previousStream.close();
        return;
      }
      previousStream.close();
    }
    for (const prepared of this.connBuffer.splice(0)) {
      this.deliverPrepared(stream, prepared);
    }
  }

  /**
   * Send a frame on a session-scoped stream (buffer until it attaches).
   * LOOKUP-ONLY: drops the frame when the session has no binding — a binding
   * always exists for a live session (created at `session/new`/`load`/
   * `resume`), so a missing one means the session was torn down. Auto-
   * creating here would resurrect a ghost binding (no stream, no owner) that
   * buffers up to 256 late pump/reply frames forever.
   *
   * 日本語
   * セッション単位ストリームでフレームを送る（アタッチされるまではバッファする）。
   * 参照のみ（LOOKUP-ONLY）: セッションに binding が無ければフレームを捨てる —— 生きているセッションには
   * 必ず binding がある（`session/new`/`load`/`resume` で作られる）ので、無いということはセッションが
   * 破棄済みということ。ここで自動作成すると、ストリームも所有者も無い幽霊 binding を復活させ、
   * 遅れて届いたポンプ／応答フレームを最大 256 件まで永久にバッファしてしまう。
   *
   * 【補足】主にイベントポンプ（dispatch.ts の pumpSessionEvents → translateEvent）から、
   * バスのイベント id 付きで呼ばれる。戻り値 'closed' はセッションが無い／閉じたことを示す。
   */
  sendSession(
    sessionId: string,
    frame: unknown,
    id?: number,
  ): Promise<DeliveryResult> {
    const binding = this.sessions.get(sessionId);
    if (!binding) return Promise.resolve('closed');
    if (binding.stream && !binding.stream.isClosed) {
      return this.sendLive(binding.stream, frame, id, undefined, binding);
    }
    return this.prepareAndBuffer(
      binding.buffer,
      frame,
      id,
      undefined,
      undefined,
      binding,
    );
  }

  /**
   * Send an OUT-OF-BAND session JSON-RPC reply (a `session/prompt` result and
   * friends from `replySession`) — id-less on the wire (no ring cursor).
   *
   * Unlike `sendSession`, this defers the reply behind a watermark while a ring
   * replay is catching up. `anchorId` is the bus head id at the moment the reply
   * was produced (every content event that should precede the reply has id ≤
   * `anchorId`). The reply is held until the pump has DELIVERED through that id
   * (`releaseDeferredSessionReplies`), so a prompt that finishes during a slow
   * replay can't land ahead of tail content still queued behind `replay_complete`
   * (§1.8 W1 — the truncated-body reordering).
   *
   * It defers when EITHER a resume replay is in flight (`replayPending`) OR the
   * stream is detached OR replies are already queued ahead of it (`buffer` not
   * empty) — that last case keeps a just-produced reply from overtaking an
   * earlier one still waiting on its watermark. Once the buffer drains and replay
   * is done, replies go straight to the wire (steady state, unchanged from a
   * non-resumed stream).
   *
   * 日本語
   * 帯域外のセッション JSON-RPC 応答（`replySession` からの `session/prompt` の結果など）を送る ——
   * 通信上は id 無し（リングのカーソルを持たない）。
   *
   * `sendSession` と異なり、リング再送が追いついている間は透かし（watermark）の後ろに応答を遅延させる。
   * `anchorId` は応答が生成された瞬間のバス先頭 ID（応答より前に来るべきコンテンツイベントはすべて
   * id ≤ `anchorId`）。ポンプがその ID まで「配送し終える」まで応答は保持される
   * （`releaseDeferredSessionReplies`）ので、遅い再送中に終わったプロンプトが、`replay_complete` の後ろに
   * まだ並んでいる末尾コンテンツより先に届くことはない（§1.8 W1 —— 本文が途切れて見える順序逆転）。
   *
   * 遅延させるのは、再開の再送が処理中（`replayPending`）、またはストリームが切断中、または既に前に
   * 応答が並んでいる（`buffer` が空でない）のいずれかの場合 —— 最後のケースは、生成直後の応答が、
   * 透かし待ちのより古い応答を追い越さないようにするため。バッファが空になり再送も終われば、応答は
   * そのまま通信路に出る（定常状態。再開していないストリームと同じ）。
   *
   * 【補足】呼び出し元: dispatch.ts の replySession 相当の処理（`conn.sendSessionReply(sessionId, frame, anchorId)`）。
   * 即時送信できるかの判定は prepareAndBuffer 内で行われる。
   */
  sendSessionReply(
    sessionId: string,
    frame: unknown,
    anchorId?: number,
  ): Promise<DeliveryResult> {
    const binding = this.sessions.get(sessionId);
    if (!binding) return Promise.resolve('closed');
    return this.prepareAndBuffer(
      binding.buffer,
      frame,
      undefined,
      anchorId,
      undefined,
      binding,
      true,
    );
  }

  /**
   * Release deferred out-of-band replies (`sendSessionReply`) whose watermark
   * (`anchorId`) the pump has now passed: every leading id-less buffer entry
   * with `anchorId ≤ deliveredId` is flushed to the live stream, in order. The
   * pump calls this after delivering each content event (and at `replay_complete`
   * with the last replayed id), so each reply lands immediately AFTER the last
   * content event that preceded it — never ahead of tail content still queued.
   *
   * Stops at the first entry that is id-bearing (not a deferred reply) or whose
   * anchor is still ahead of `deliveredId`, preserving stream order. No-op if the
   * stream isn't live (the entries stay buffered for the next attach).
   *
   * 日本語
   * 透かし（`anchorId`）をポンプが通過した遅延済み帯域外応答（`sendSessionReply`）を解放する:
   * バッファ先頭から続く id 無しのエントリのうち `anchorId ≤ deliveredId` のものを、順番に
   * ライブストリームへ flush する。ポンプは各コンテンツイベントを配送した後（と、最後に再送した id を
   * 伴う `replay_complete` 時）にこれを呼ぶので、各応答は、それに先行した最後のコンテンツイベントの
   * 直後に届く —— まだキューにある末尾コンテンツより先になることは決してない。
   *
   * id 付きのエントリ（遅延応答ではない）か、アンカーがまだ `deliveredId` より先のエントリに出会ったら
   * 止まり、ストリームの順序を保つ。ストリームが生きていなければ何もしない（エントリは次のアタッチまで
   * バッファに残る）。
   */
  releaseDeferredSessionReplies(sessionId: string, deliveredId: number): void {
    const binding = this.sessions.get(sessionId);
    if (!binding || !binding.stream || binding.stream.isClosed) return;
    while (binding.buffer.length > 0) {
      const front = binding.buffer[0];
      // Only id-less deferred replies are watermark-gated; anything else (a
      // stray id-bearing frame) marks the end of the releasable prefix.
      // 透かしで制御されるのは id 無しの遅延応答だけ。それ以外（迷い込んだ id 付きフレーム）は、
      // 解放可能な先頭部分の終わりを示す。
      if (front.id !== undefined) break;
      if (front.anchorId === undefined) {
        // No watermark (rare: the bus head was unreadable when the reply was
        // produced — a session-teardown race). It can't be sequenced against a
        // content id, so hold it until the replay boundary passes
        // (`endReplayDeferral` clears `replayPending`, then this releases it).
        // Releasing mid-replay could land it ahead of not-yet-sent content.
        // 透かしが無い（稀: 応答生成時にバス先頭が読めなかった —— セッション破棄との競合）。
        // コンテンツ id と順序付けできないので、再送境界を通過するまで保持する
        // （`endReplayDeferral` が `replayPending` を下ろした後、ここで解放される）。
        // 再送の途中で解放すると、まだ送られていないコンテンツより先に届く可能性がある。
        if (binding.replayPending) break;
      } else if (front.anchorId > deliveredId) {
        break;
      }
      binding.buffer.shift();
      this.deliverPrepared(binding.stream, front);
    }
  }

  /**
   * Attach a session-scoped stream: close any prior stream, abort the prior
   * subscription, install the caller's FRESH AbortController (the old one is
   * aborted and can never resume — reusing it would leave the new stream
   * event-starved), flush buffered frames, and return the binding.
   *
   * 日本語
   * セッション単位ストリームをアタッチする: 以前のストリームを閉じ、以前の購読を中断し、呼び出し側が渡した
   * 「新しい」AbortController を設定し（古いものは中断済みで二度と再開できない —— 使い回すと新しい
   * ストリームがイベントを受け取れなくなる）、バッファ済みフレームを吐き出し、binding を返す。
   *
   * 【補足】呼び出し元: index.ts のセッション用 `GET /acp`（SSE）と WS のセッションアタッチ処理。
   * `resumeFromEventId` は `Last-Event-ID` ヘッダー由来で、指定されると再開（リング再送あり）モードになる。
   */
  attachSessionStream(
    sessionId: string,
    stream: TransportStream,
    abort: AbortController,
    resumeFromEventId?: number,
  ): SessionBinding {
    const binding = this.getOrCreateSession(sessionId);
    // Reclaim: a reconnect within the grace window cancels the pending
    // teardown so ownership/prompt survive the transport-level blip. Log it so
    // an operator can tell "reclaimed within grace" apart from a first attach
    // (the detach + grace-expiry paths already log; this completes the trail).
    // 回収（reclaim）: 猶予期間内の再接続は保留中の破棄を取り消し、所有権とプロンプトがトランスポート層の
    // 瞬断を生き延びるようにする。運用者が「猶予内に回収された」と初回アタッチを区別できるようログを出す
    // （切断と猶予切れの経路は既にログを出しているので、これで記録が揃う）。
    if (binding.graceTimer) {
      clearTimeout(binding.graceTimer);
      binding.graceTimer = undefined;
      writeStderrLine(
        `qwen serve: /acp session reclaimed within grace (${logSafe(sessionId)})`,
      );
    }
    const prevStream = binding.stream;
    binding.abort.abort();
    binding.abort = abort;
    // Install the NEW stream BEFORE closing the old one. Each stream's event
    // pump has its OWN abort controller, and the post-pump teardown in the
    // session-GET handler (`index.ts` `onPumpSettled`) is identity-guarded on
    // `binding.stream`: a settling stream only acts if it is STILL the bound
    // stream (`conn.sessions.get(sessionId)?.stream === stream`). Installing
    // first means the old stream settles against a binding that already points
    // at the new stream, so it falls into detach-with-grace instead of tearing
    // down the in-flight prompt — the client is reconnecting, not leaving, and
    // the prompt must survive. CONTRACT: that identity guard and this ordering
    // must stay in lockstep.
    // 古いストリームを閉じる「前に」新しいストリームを設定する。各ストリームのイベントポンプは「自分専用の」
    // AbortController を持ち、セッション GET ハンドラのポンプ終了後の破棄処理（`index.ts` の `onPumpSettled`）は
    // `binding.stream` の同一性で守られている: 終了しかけたストリームは、それが「まだ」束縛中のストリーム
    // である場合（`conn.sessions.get(sessionId)?.stream === stream`）にだけ動作する。先に設定しておけば、
    // 古いストリームは既に新しいストリームを指す binding に対して終了するので、処理中のプロンプトを破棄する
    // のではなく猶予付き切断の経路に入る —— クライアントは去ろうとしているのではなく再接続中であり、
    // プロンプトは生き延びなければならない。契約（CONTRACT）: その同一性ガードとこの順序は常に揃えておくこと。
    binding.stream = stream;
    binding.usesConnectionStream = stream === this.connStream;
    binding.resumeWorkflowApprovals?.();
    binding.resumeWorkflowApprovals = undefined;
    if (prevStream && prevStream !== stream && prevStream !== this.connStream) {
      if (!this.requeuePendingSessionReplies(binding, prevStream)) {
        prevStream.close();
        return binding;
      }
      prevStream.close();
    }
    // Flush buffered pre-attach frames produced during the detach gap.
    //
    // FRESH CONNECT (`resumeFromEventId === undefined`, no `Last-Event-ID`):
    // there's no ring replay, so the buffer is the only delivery path — flush
    // everything now, in order.
    //
    // REPLAYING ATTACH (Last-Event-ID resume or response-mode load's initial
    // replay): the event pump redelivers sequenced BUS events (`id !==
    // undefined`) from the replay source, so we do NOT flush id-bearing frames
    // here (flushing would double-deliver, and advancing a cursor past them to
    // dedupe would silently drop an in-flight-lost frame whose id sits below
    // the buffer's ids).
    //
    // Id-LESS frames are JSON-RPC replies (`replySession`), NOT ring events, so
    // the replay won't redeliver them. But flushing them HERE — before replay —
    // would deliver e.g. a `session/prompt` result BEFORE the pump replays the
    // content chunks that preceded it, so the client would see "prompt complete"
    // ahead of the body (the exact truncated-body failure §1.8 fixes). So on
    // resume we DEFER id-less frames: leave them in the buffer for the pump to
    // flush after `replay_complete` (`flushBufferedSessionFrames`), preserving
    // original stream order.
    // Set the deferral flag from the CURRENT attach mode every time — never a
    // one-way latch. Resume arms it (keep deferring out-of-band replies until
    // the replay boundary passes — not just the ones already buffered from the
    // detach gap, but any prompt that finishes DURING the replay window). A
    // fresh connect CLEARS it: the prior resumptive attach may have been aborted
    // before its pump reached `replay_complete` (the normal reclaim path skips
    // the flush), which would otherwise leave the flag stuck true and buffer
    // every later `sendSessionReply` — including `session/prompt` results —
    // behind a replay boundary this live-only subscription will never emit.
    //
    // 日本語
    // 切断の隙間に生成されたアタッチ前フレームを吐き出す。
    //
    // 新規接続（`resumeFromEventId === undefined`、`Last-Event-ID` なし）: リング再送が無いので、
    // バッファが唯一の配送経路 —— 今すぐすべてを順番に flush する。
    //
    // 再送ありのアタッチ（Last-Event-ID による再開、またはレスポンスモードのロードの初回再送）:
    // イベントポンプが、順序付けされたバスイベント（`id !== undefined`）を再送元から再配送するので、
    // id 付きフレームはここでは flush しない（flush すると二重配送になり、重複除去のためにカーソルを
    // それらの先へ進めると、バッファ内の id より小さい id を持つ「配送途中で失われた」フレームを
    // 黙って落としてしまう）。
    //
    // id 無しフレームは JSON-RPC 応答（`replySession`）でありリングのイベントではないので、再送では
    // 再配送されない。しかしここ —— 再送の前 —— で flush すると、例えば `session/prompt` の結果を、
    // それに先行したコンテンツチャンクをポンプが再送する「前に」届けてしまい、クライアントは本文より先に
    // 「プロンプト完了」を見ることになる（§1.8 が修正する、本文が途切れる不具合そのもの）。そこで再開時は
    // id 無しフレームを遅延させる: バッファに残しておき、`replay_complete` の後にポンプが flush する
    // （`flushBufferedSessionFrames`）ことで、元のストリーム順序を保つ。
    // 遅延フラグは毎回「現在の」アタッチモードから設定する —— 一方向のラッチにはしない。再開時は立てる
    // （再送境界を通過するまで帯域外応答を遅延し続ける —— 切断の隙間で既にバッファされたものだけでなく、
    // 再送期間「中に」終わるプロンプトも対象）。新規接続では下ろす: 以前の再開型アタッチが、ポンプが
    // `replay_complete` に達する前に中断されていた可能性があり（通常の回収経路は flush を飛ばす）、
    // そうするとフラグが true のまま残り、以後の `sendSessionReply` —— `session/prompt` の結果を含む ——
    // をすべて、このライブ専用の購読が決して出さない再送境界の後ろにバッファしてしまう。
    const replayingOnAttach =
      resumeFromEventId !== undefined || binding.initialReplayPending === true;
    binding.replayPending = replayingOnAttach;
    if (binding.replayPending) {
      // Breadcrumb: while armed, `sendSessionReply` defers every out-of-band
      // reply (e.g. `session/prompt` results) until the pump delivers
      // `replay_complete`. If that sentinel never arrives — a dropped frame or
      // a pump error — the replies stay buffered indefinitely with no other
      // trace. Logging the arm gives operators a starting point when responses
      // look stuck behind the replay window.
      // 手がかり（breadcrumb）: 立っている間、`sendSessionReply` はポンプが `replay_complete` を配送する
      // までのすべての帯域外応答（例: `session/prompt` の結果）を遅延させる。その番兵が届かない ——
      // フレームの欠落やポンプのエラー —— と、応答は他に何の痕跡も残さずにバッファされ続ける。
      // 立てた時点でログを出すことで、応答が再送期間の後ろで詰まって見えるときの調査の起点になる。
      writeStderrLine(
        `qwen serve: /acp replay deferral armed (${logSafe(sessionId)}, from id ${resumeFromEventId ?? 'initial'})`,
      );
    }
    // Drain the gap buffer into a separate array first: on the resume path the
    // loop pushes id-less entries BACK into `binding.buffer`, so iterating the
    // live buffer would be re-entrant. `splice(0)` snapshots + clears in one
    // step; the explicit local makes the copy-semantics invariant visible.
    // まず隙間バッファを別の配列に吸い出す: 再開経路ではループが id 無しエントリを `binding.buffer` に
    // 戻すので、生きたバッファを直接反復すると再入（re-entrant）になってしまう。`splice(0)` は
    // スナップショットとクリアを 1 手で行う。明示的なローカル変数で、コピーであるという前提を見える化している。
    const gap = binding.buffer.splice(0);
    for (const entry of gap) {
      if (!replayingOnAttach) {
        this.deliverPrepared(stream, entry); // fresh connect: flush all now （新規接続: 今すぐ全部 flush）
      } else if (entry.id !== undefined) {
        // Resume: ring replay owns bus events, so drop the buffered copy to
        // avoid double-delivery (the same id arrives via replay). This branch is
        // near-vacuous on the resume path: id-bearing frames are buffered ONLY
        // by `sendSession` from the event pump, which is aborted the moment the
        // stream detaches — so during the detach gap that precedes a resume the
        // buffer accumulates only id-LESS out-of-band replies. Even the rare
        // race (an in-flight `translateEvent` buffering one id-bearing frame
        // just after detach) is covered: that id is still in the ring and the
        // replay redelivers it. The only residual loss needs that frame to ALSO
        // be ring-evicted before reconnect, which the replay signals to the
        // client as `state_resync_required` (not a silent gap) — strictly better
        // than the pre-resume live-only behaviour, which lost every gap frame.
        // 再開: バスイベントはリング再送の担当なので、二重配送を避けるためバッファ内のコピーは捨てる
        // （同じ id が再送で届く）。この分岐は再開経路ではほぼ空振りになる: id 付きフレームがバッファされるのは
        // イベントポンプからの `sendSession` だけであり、ポンプはストリームが切れた瞬間に中断されるので、
        // 再開に先立つ切断の隙間でバッファに溜まるのは id 無しの帯域外応答だけ。稀な競合（処理中の
        // `translateEvent` が切断直後に id 付きフレームを 1 件バッファする）もカバーされる: その id はまだ
        // リングにあり、再送で再配送される。残る唯一の損失は、そのフレームが再接続前にリングから追い出されても
        // いる場合だが、それは再送がクライアントに `state_resync_required` として知らせる（黙った欠落ではない）——
        // 隙間のフレームをすべて失っていた再開導入前のライブ専用の挙動より厳密に良い。
        this.settlePrepared(entry, 'closed');
        continue;
      } else {
        binding.buffer.push(entry); // resume: defer id-less past replay （再開: id 無しは再送の後まで遅延）
      }
    }
    return binding;
  }

  /**
   * The ring replay drained (`replay_complete`): stop deferring NEW replies that
   * are anchored within the replayed range, and release every buffered reply
   * whose watermark the replay already passed (`anchorId ≤ lastReplayedId`).
   *
   * Replies anchored ABOVE the replayed range stay buffered — their content
   * hasn't been delivered yet because the turn was still running at reconnect
   * (the content flows as LIVE events after `replay_complete`). The per-event
   * `releaseDeferredSessionReplies` calls drain those as the matching live
   * content arrives, so a result produced during a slow replay still lands after
   * its tail content (§1.8 W1), not at the boundary.
   *
   * 日本語
   * リング再送が出し切られた（`replay_complete`）: 再送範囲内にアンカーを持つ「新しい」応答の遅延をやめ、
   * 再送が既に透かしを通過したバッファ済み応答（`anchorId ≤ lastReplayedId`）をすべて解放する。
   *
   * 再送範囲より「上」にアンカーを持つ応答はバッファに残る —— 再接続時にはターンがまだ実行中だったため、
   * そのコンテンツはまだ配送されていない（コンテンツは `replay_complete` の後にライブイベントとして流れる）。
   * イベントごとの `releaseDeferredSessionReplies` 呼び出しが、対応するライブコンテンツの到着に合わせて
   * それらを吐き出すので、遅い再送中に生成された結果も、境界ではなく末尾コンテンツの後に届く（§1.8 W1）。
   *
   * 【補足】呼び出し元: dispatch.ts の pumpSessionEvents（`replay_complete` 到達時）。
   * `evictionOccurred` は再送中にリングからの追い出し（`state_resync_required`）が起きたかどうか。
   */
  endReplayDeferral(
    sessionId: string,
    lastReplayedId: number,
    evictionOccurred = false,
  ): void {
    const binding = this.sessions.get(sessionId);
    if (!binding) return;
    // Replay boundary passed → new replies are no longer gated by the replay
    // window itself (they may still defer behind a non-empty buffer).
    // 再送境界を通過した → 新しい応答は再送期間そのものでは制御されなくなる
    // （空でないバッファの後ろに遅延することはまだある）。
    binding.replayPending = false;
    if (evictionOccurred) {
      // The replay emitted a `state_resync_required` (ring eviction / epoch
      // reset): anchor events may have been dropped from the ring and will
      // NEVER be delivered. A watermark-gated release would then leave any
      // reply anchored above the surviving range deferred forever — and because
      // `sendSessionReply` gates inline delivery on an EMPTY buffer, every later
      // reply piles up behind it too (a cascading freeze: agent runs, heartbeats
      // flow, but no result ever reaches the client). With the ordering
      // guarantee already void after an eviction, release everything now — an
      // ordering imperfection beats a permanently frozen session.
      // 再送が `state_resync_required` を出した（リングからの追い出し／エポックのリセット）: アンカーとなる
      // イベントがリングから落ちていて、決して配送されない可能性がある。透かしで制御した解放では、生き残った
      // 範囲より上にアンカーを持つ応答が永久に遅延されたままになる —— しかも `sendSessionReply` はバッファが
      // 「空」の場合にだけ即時配送するので、以後のすべての応答もその後ろに積み上がる（連鎖的な凍結: エージェントは
      // 動き、ハートビートも流れるのに、結果が一切クライアントに届かない）。追い出しの後では順序保証は既に
      // 失われているので、今すぐすべて解放する —— 順序の不完全さは、永久に凍ったセッションよりましである。
      this.flushBufferedSessionFrames(sessionId);
      return;
    }
    this.releaseDeferredSessionReplies(sessionId, lastReplayedId);
  }

  /**
   * Final, UNCONDITIONAL flush of everything still buffered — used when the pump
   * ends with no more events coming (clean iterator end / live-only subscription
   * with no replay boundary). Releases any remaining deferred replies regardless
   * of watermark: their anchored content will never arrive, so holding them
   * would strand the result forever.
   *
   * No-op if the session has no live stream (frames stay buffered for the next
   * attach) — but `replayPending` is cleared regardless, since no replay is in
   * flight once the pump has settled.
   *
   * The frames are enqueued synchronously, in buffer order: `SseStream`
   * serializes every `send` through one `writeChain`, so wire order is fixed by
   * call order here. We deliberately do NOT `await` each `send` between `shift`s
   * — doing so would open a window where a live event arriving mid-drain enqueues
   * BETWEEN two deferred frames, reordering the very replies this deferral exists
   * to keep in order (§1.8 W1).
   *
   * 日本語
   * まだバッファにあるものすべての、最後の「無条件」flush —— もうイベントが来ない状態でポンプが終わったとき
   * （イテレーターの正常終了／再送境界の無いライブ専用購読）に使う。残っている遅延応答を透かしに関係なく
   * 解放する: アンカーとなるコンテンツは決して届かないので、保持し続けると結果が永久に取り残される。
   *
   * セッションにライブストリームが無ければ何もしない（フレームは次のアタッチまでバッファに残る）——
   * ただしポンプが終わった以上再送は処理中ではないので、`replayPending` はいずれにせよ下ろす。
   *
   * フレームはバッファ順に同期的にキューに入れる: `SseStream` はすべての `send` を 1 本の `writeChain`
   * で直列化するので、通信上の順序はここでの呼び出し順で決まる。`shift` の間で各 `send` を意図的に
   * `await` しない —— そうすると、吸い出し中に届いたライブイベントが 2 つの遅延フレームの「間に」
   * キューされる隙ができ、この遅延が守ろうとしている応答の順序そのものを入れ替えてしまう（§1.8 W1）。
   */
  flushBufferedSessionFrames(sessionId: string): void {
    const binding = this.sessions.get(sessionId);
    if (!binding) return;
    // Pump settled → no replay in flight; stop deferring out-of-band replies.
    // ポンプが終了 → 再送は処理中ではない。帯域外応答の遅延をやめる。
    binding.replayPending = false;
    if (
      !binding.stream ||
      binding.stream.isClosed ||
      binding.buffer.length === 0
    )
      return;
    for (const prepared of binding.buffer.splice(0)) {
      this.deliverPrepared(binding.stream, prepared);
    }
  }

  /**
   * Transport-level session-stream close (proxy idle-close / network blip) —
   * as opposed to an explicit `session/close`. Detaches ONLY the stream and
   * its event subscription while KEEPING the binding, ownership, the in-flight
   * prompt, and the bridge-client registration, so a reconnect within
   * `graceMs` can resume (ring replay backfills the gap — §1.8). If no
   * reconnect arrives, the grace timer runs the full `closeSessionStream`
   * teardown, bounding the runaway-prompt cost. Identity-guarded: a stale
   * stream's close can't detach a newer reconnect's stream.
   *
   * 日本語
   * トランスポート層でのセッションストリームのクローズ（プロキシのアイドル切断／ネットワークの瞬断）——
   * 明示的な `session/close` とは対照的なもの。ストリームとそのイベント購読「だけ」を切り離し、
   * binding、所有権、処理中のプロンプト、bridge クライアントの登録は「維持」するので、`graceMs` 以内の
   * 再接続で再開できる（隙間はリング再送で埋める —— §1.8）。再接続が来なければ、猶予タイマーが
   * 完全な `closeSessionStream` の破棄を実行し、暴走プロンプトのコストに上限を設ける。同一性で守られている:
   * 古いストリームのクローズが、新しい再接続のストリームを切り離すことはできない。
   *
   * 【補足】呼び出し元: index.ts（SSE のポンプ終了時、WS の切断時）。graceMs は index.ts の
   * SESSION_GRACE_MS（10 秒）。
   */
  detachSessionStream(
    sessionId: string,
    stream: TransportStream,
    graceMs: number,
  ): void {
    const binding = this.sessions.get(sessionId);
    if (!binding || binding.stream !== stream) return;
    // Breadcrumb at the moment of detach so an operator can measure the actual
    // disconnect→reconnect gap against the grace window (the reclaim/expiry
    // logs alone can't tell "reclaimed with 0.5s to spare" from "9.5s").
    // 切断の瞬間の手がかりログ。運用者が実際の切断→再接続の間隔を猶予期間と比較できるようにする
    // （回収／期限切れのログだけでは「0.5 秒の余裕で回収」と「9.5 秒」を区別できない）。
    writeStderrLine(
      `qwen serve: /acp session stream detached (${logSafe(sessionId)}), ` +
        `grace=${graceMs}ms`,
    );
    // Stop the closing stream's event pump; the prompt + ownership live on.
    // 閉じつつあるストリームのイベントポンプを止める。プロンプトと所有権は生き続ける。
    binding.abort.abort();
    // Drop the stream ref so frames produced during the gap buffer until the
    // reconnect re-attaches and flushes them.
    // ストリーム参照を外し、隙間に生成されたフレームが、再接続で再アタッチされて flush されるまで
    // バッファされるようにする。
    binding.stream = undefined;
    if (binding.graceTimer) clearTimeout(binding.graceTimer);
    // 【補足】setTimeout のコールバックは graceMs 後にイベントループから呼ばれる。末尾の
    // `unref?.()` は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    binding.graceTimer = setTimeout(() => {
      binding.graceTimer = undefined;
      // Revoking a remote entrance detaches its client, not the running job.
      // The prompt's finally path releases this binding once it settles. A
      // prompt blocked on a client permission vote is the exception: the vote
      // can never arrive after the credential is revoked, so preserving it
      // would hang the turn and pin the connection forever. Let it fall through
      // to teardown, which abandons the pending request.
      // リモート入口の取り消しはクライアントを切り離すのであって、実行中のジョブを止めるのではない。
      // プロンプトの finally 経路が、それが終わった時点でこの binding を解放する。クライアントの
      // パーミッション投票で止まっているプロンプトは例外: 資格情報が取り消された後に投票は決して届かないので、
      // 保持するとターンが固まり、接続を永久に縛ってしまう。そのため破棄処理へ落とし、保留リクエストを放棄させる。
      if (
        this.preserveRunningPromptsOnDisconnect &&
        binding.promptAbort &&
        !binding.promptAbort.signal.aborted &&
        !this.hasPendingPromptPermission(sessionId)
      ) {
        binding.resumeWorkflowApprovals = binding.suspendWorkflowApprovals?.();
        return;
      }
      // Grace expired with no reconnect → full teardown (aborts the prompt,
      // releases ownership, detaches the bridge client). Log it so an operator
      // debugging a vanished session can tell grace-expiry teardown apart from
      // an explicit `session/close` or connection drop.
      // 再接続が無いまま猶予が切れた → 完全な破棄（プロンプトを中断し、所有権を解放し、bridge クライアントを
      // 切り離す）。消えたセッションを調査する運用者が、猶予切れによる破棄と、明示的な `session/close` や
      // 接続断とを区別できるようログを出す。
      writeStderrLine(
        `qwen serve: /acp session grace expired (${logSafe(sessionId)}), ` +
          `no reconnect within ${graceMs}ms — tearing down`,
      );
      // `closeSessionStream` → `teardownBinding` runs external callbacks
      // (`abandonPendingForSession`, `onDetachSession`) that can throw. This
      // runs from a bare `setTimeout`, so an uncaught throw would crash the
      // whole daemon process (taking down every other session). `destroy()`
      // guards `teardownBinding` for the same reason; mirror it here.
      // `closeSessionStream` → `teardownBinding` は例外を投げうる外部コールバック
      // （`abandonPendingForSession`、`onDetachSession`）を実行する。ここは素の `setTimeout` から
      // 実行されるので、捕捉されない例外はデーモンプロセス全体をクラッシュさせる（他のすべてのセッションも
      // 道連れになる）。`destroy()` も同じ理由で `teardownBinding` を守っているので、ここでも同様にする。
      try {
        this.closeSessionStream(sessionId);
      } catch (err) {
        writeStderrLine(
          `qwen serve: /acp teardown failed during grace expiry ` +
            `(${logSafe(sessionId)}): ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
      // Grace expiry may have removed the last recoverable session that was
      // blocking a pending connection reap; let the owner re-check. Guard it in
      // its OWN try/catch (separate from the teardown above, so it runs even if
      // teardown threw): this callback is owner-supplied and still runs from the
      // bare `setTimeout`, so an uncaught throw here would equally crash the
      // daemon.
      // 猶予切れで、保留中の接続回収を阻んでいた最後の回復可能セッションが消えたかもしれないので、所有者に
      // 再確認させる。上の破棄とは「別の」try/catch で守る（破棄が例外を投げてもこちらは実行されるように）:
      // このコールバックは所有者が提供するもので、やはり素の `setTimeout` から実行されるため、ここでの
      // 捕捉されない例外も同じくデーモンをクラッシュさせる。
      try {
        this.onSessionGraceExpired?.();
      } catch (err) {
        writeStderrLine(
          `qwen serve: /acp onSessionGraceExpired failed during grace expiry ` +
            `(${logSafe(sessionId)}): ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }, graceMs);
    binding.graceTimer.unref?.();
  }

  // 【補足】セッションを完全に閉じる（明示的な session/close、猶予切れ、資源上限超過など）。
  // binding と所有権を消し、所有権の世代番号を +1 して処理中の capture を無効化し
  // （canCommitSessionOwnership が false になる）、teardownBinding で後始末する。
  closeSessionStream(sessionId: string): void {
    const binding = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    this.ownedSessions.delete(sessionId);
    const ownershipState = this.sessionOwnershipStates.get(sessionId);
    if (ownershipState) {
      ownershipState.generation += 1;
      if (ownershipState.captures === 0) {
        this.sessionOwnershipStates.delete(sessionId);
      }
    }
    if (!binding) return;
    this.teardownBinding(binding);
  }

  // 【補足】接続全体を破棄する（冪等）。呼び出し元: ConnectionRegistry.deleteExact()（DELETE /acp、
  // アイドル掃除、資源上限超過）。手順:
  //   1. destroyed を立て、接続の AbortSignal を中断し、猶予タイマーを止める。
  //   2. セッションと所有権を消し、接続バッファを破棄し、接続ストリームを閉じる。
  //   3. setImmediate（現在のイベントループの処理後に実行）で、配送中フレームと未通知の受領証に破棄を通知する
  //      よう予約する（実際に実行されるのは手順 4 より後）。
  //      【推測】同期的に閉じたストリームの書き込み結果が先に確定する機会を与えるため。
  //   4. 各セッションの binding を teardownBinding で後始末する（例外はログに出して続行）。
  destroy(reason?: TransportCloseReason): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortController.abort();
    this.clearGraceTimer();
    const bindings = [...this.sessions.values()];
    this.sessions.clear();
    this.ownedSessions.clear();
    for (const prepared of this.connBuffer.splice(0)) {
      this.discardPrepared(prepared);
    }
    this.connStream?.close(reason);
    setImmediate(() => {
      for (const prepared of this.pendingDeliveries) {
        this.discardPreparedReceipt(prepared);
      }
      for (const receipt of [...this.pendingReceipts]) receipt.discarded();
    });
    for (const binding of bindings) {
      try {
        this.teardownBinding(binding);
      } catch (err) {
        writeStderrLine(
          `qwen serve: /acp teardownBinding(${logSafe(binding.sessionId)}) failed during destroy: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.sessionOwnershipStates.clear();
    this.pending.clear();
  }

  // 【補足】1 セッション分の後始末: 猶予タイマー停止 → バッファ破棄 → 配送中フレームの受領証に破棄通知 →
  // 購読とプロンプトの中断 → （共有でなければ）ストリームを閉じる → 保留中のパーミッション要求を放棄 →
  // ワークフロー承認を再開 → bridge からクライアントを切り離す（onDetachSession）。
  private teardownBinding(binding: SessionBinding): void {
    if (binding.graceTimer) {
      clearTimeout(binding.graceTimer);
      binding.graceTimer = undefined;
    }
    for (const prepared of binding.buffer.splice(0)) {
      this.discardPrepared(prepared);
    }
    for (const prepared of this.pendingDeliveries) {
      if (prepared.binding === binding) {
        this.discardPreparedReceipt(prepared);
      }
    }
    binding.abort.abort();
    binding.promptAbort?.abort();
    // Don't close the stream if it's the shared connStream (WS reuses
    // one socket for all sessions — closing it kills the entire connection).
    // 共有の connStream であればストリームを閉じない（WS は全セッションで 1 本のソケットを使い回すので、
    // それを閉じると接続全体が死ぬ）。
    if (binding.stream && binding.stream !== this.connStream) {
      binding.stream.close();
    }
    this.abandonPendingForSession(binding.sessionId, binding.clientId);
    binding.resumeWorkflowApprovals?.();
    this.onDetachSession?.(binding.sessionId, binding.clientId);
  }

  // 【補足】ストリームが生きている前提で即時送信する（sendSession のライブ経路）。
  // シリアライズに失敗したら、まだ現在の所有者であればセッションを失敗扱いにする（failSerializationOwner）。
  // 送信前に isCurrentStreamOwner で「このストリームがまだ現役か」を確認し、古いストリームへの誤送信を防ぐ。
  // 【補足】`JSON.stringify` は undefined や関数を渡すと例外ではなく undefined を返すため、明示的に検査している。
  private sendLive(
    stream: TransportStream,
    frame: unknown,
    id?: number,
    receipt?: DeliveryReceipt,
    binding?: SessionBinding,
  ): Promise<DeliveryResult> {
    let payload: Buffer;
    try {
      const serialized = JSON.stringify(frame);
      if (serialized === undefined) throw new Error('not serializable');
      payload = Buffer.from(serialized, 'utf8');
    } catch {
      receipt?.discarded();
      if (!this.isCurrentStreamOwner(stream, binding)) {
        return Promise.resolve('closed');
      }
      this.failSerializationOwner(binding);
      return Promise.resolve('failed');
    }
    if (!this.isCurrentStreamOwner(stream, binding)) {
      receipt?.discarded();
      return Promise.resolve('closed');
    }
    const result = stream.sendSerialized(payload, id);
    this.observeLiveReceipt(result, receipt);
    return result;
  }

  // 【補足】接続が生きていて、ストリームが閉じておらず、かつ binding（セッション用）または
  // connStream（接続用）がまだそのストリームを指しているか。
  private isCurrentStreamOwner(
    stream: TransportStream,
    binding: SessionBinding | undefined,
  ): boolean {
    if (this.destroyed || stream.isClosed) return false;
    return binding
      ? this.sessions.get(binding.sessionId) === binding &&
          binding.stream === stream
      : this.connStream === stream;
  }

  // 【補足】送信の中核。フレームをシリアライズし、即時送信するかバッファに積むかを決める。
  //   1. 破棄済みなら 'closed'。ストリーム単位のフレーム上限（256）を超えていればその所有者を失敗させる。
  //   2. JSON シリアライズ。失敗時、またはシリアライズ中に状態が変わった（ストリーム差し替え・セッション消滅）
  //      場合は 'closed' か 'failed' を返す（シリアライズ前後で同じ検査を繰り返しているのはこのため）。
  //   3. バッファが空・ストリームが生きている・再送遅延中でない → 即時送信できる（deliverImmediately）。
  //      requeueOnStreamReplacement でなければ追跡なしでそのまま送る。
  //   4. バッファに積む場合は、接続単位の予算（フレーム数・バイト数）とデーモン全体の予算
  //      （preAttachBudget.tryReserve）を確保する。不足すれば接続ごと廃棄する（failConnection）。
  //   5. PreparedFrame を作り、即時送信なら deliverPrepared、そうでなければバッファに積んで所有量を加算する。
  // 戻り値の Promise は、最終的な配送結果（settlePrepared）で解決される。
  // 【補足】`let resolve!: ...` の `!` は「確定代入アサーション」。Promise のコンストラクタ内で同期的に
  // 代入されることをコンパイラに伝える（Java の CompletableFuture を自前で作るのに近いパターン）。
  private prepareAndBuffer(
    buffer: PreparedFrame[],
    frame: unknown,
    id: number | undefined,
    anchorId: number | undefined,
    receipt: DeliveryReceipt | undefined,
    binding: SessionBinding | undefined,
    requeueOnStreamReplacement = false,
  ): Promise<DeliveryResult> {
    if (this.destroyed) {
      receipt?.discarded();
      return Promise.resolve('closed');
    }
    const expectedStream = binding ? binding.stream : this.connStream;
    if (
      (binding ? binding.ownedFrames : this.connOwnedFrames) >=
      ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM
    ) {
      receipt?.discarded();
      this.failOwner(binding, 'ACP pre-attach frame limit');
      return Promise.resolve('failed');
    }
    let payload: Buffer;
    try {
      const serialized = JSON.stringify(frame);
      if (serialized === undefined) throw new Error('not serializable');
      payload = Buffer.from(serialized, 'utf8');
    } catch {
      receipt?.discarded();
      if (
        this.destroyed ||
        (binding ? binding.stream : this.connStream) !== expectedStream ||
        (binding !== undefined &&
          this.sessions.get(binding.sessionId) !== binding)
      ) {
        return Promise.resolve('closed');
      }
      this.failSerializationOwner(binding);
      return Promise.resolve('failed');
    }
    if (
      this.destroyed ||
      (binding ? binding.stream : this.connStream) !== expectedStream ||
      (binding !== undefined &&
        this.sessions.get(binding.sessionId) !== binding)
    ) {
      receipt?.discarded();
      return Promise.resolve('closed');
    }
    if (
      (binding ? binding.ownedFrames : this.connOwnedFrames) >=
      ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM
    ) {
      receipt?.discarded();
      this.failOwner(binding, 'ACP pre-attach frame limit');
      return Promise.resolve('failed');
    }
    const liveStream = expectedStream;
    const deliveryDeferred = binding?.replayPending === true;
    const deliverImmediately =
      buffer.length === 0 &&
      liveStream &&
      !liveStream.isClosed &&
      !deliveryDeferred;
    if (deliverImmediately && !requeueOnStreamReplacement) {
      return this.sendSerializedLive(liveStream, payload, id, receipt);
    }
    let lease: AcpPreAttachLease | undefined;
    if (!deliverImmediately) {
      if (
        this.ownedFrames >= this.maxFramesPerConnection ||
        payload.byteLength > this.maxPayloadBytesPerConnection - this.ownedBytes
      ) {
        receipt?.discarded();
        this.failConnection('ACP pre-attach connection budget');
        return Promise.resolve('failed');
      }
      lease = this.preAttachBudget.tryReserve(payload.byteLength);
      if (!lease) {
        receipt?.discarded();
        this.failConnection('ACP pre-attach daemon budget', false);
        return Promise.resolve('failed');
      }
    }
    let resolve!: (result: DeliveryResult) => void;
    const result = new Promise<DeliveryResult>((accept) => {
      resolve = accept;
    });
    const prepared: PreparedFrame = {
      payload,
      sequence: this.nextPreparedSequence++,
      id,
      anchorId,
      receipt,
      lease,
      binding,
      requeueOnStreamReplacement,
      resolve,
    };
    if (deliverImmediately) {
      this.deliverPrepared(liveStream, prepared);
      return result;
    }
    buffer.push(prepared);
    this.ownedFrames += 1;
    this.ownedBytes += payload.byteLength;
    if (binding) {
      binding.ownedFrames += 1;
      binding.ownedBytes += payload.byteLength;
    } else {
      this.connOwnedFrames += 1;
    }
    return result;
  }

  private sendSerializedLive(
    stream: TransportStream,
    payload: Buffer,
    id: number | undefined,
    receipt: DeliveryReceipt | undefined,
  ): Promise<DeliveryResult> {
    const result = stream.sendSerialized(payload, id);
    this.observeLiveReceipt(result, receipt);
    return result;
  }

  // 【補足】即時送信の結果 Promise を監視し、結果に応じて受領証のコールバックを呼ぶ（待たずに監視するだけ）。
  private observeLiveReceipt(
    result: Promise<DeliveryResult>,
    receipt: DeliveryReceipt | undefined,
  ): void {
    void result.then(
      (outcome) => {
        if (outcome === 'delivered') receipt?.delivered();
        else if (outcome === 'outcome_unknown') receipt?.outcomeUnknown?.();
        else receipt?.discarded();
      },
      () => receipt?.discarded(),
    );
  }

  // 【補足】受領証を「1 回だけ通知される」ラッパーで包み、pendingReceipts に登録する。
  // destroy() 時に未通知の受領証へ discarded を送るために追跡している。
  private trackReceipt(
    receipt: DeliveryReceipt | undefined,
  ): DeliveryReceipt | undefined {
    if (!receipt) return undefined;
    let settled = false;
    const tracked: DeliveryReceipt = {
      delivered: () => {
        if (settled) return;
        settled = true;
        this.pendingReceipts.delete(tracked);
        this.invokeReceipt(receipt, 'delivered');
      },
      discarded: () => {
        if (settled) return;
        settled = true;
        this.pendingReceipts.delete(tracked);
        this.invokeReceipt(receipt, 'discarded');
      },
      outcomeUnknown: () => {
        if (settled) return;
        settled = true;
        this.pendingReceipts.delete(tracked);
        this.invokeReceipt(receipt, 'outcomeUnknown');
      },
    };
    this.pendingReceipts.add(tracked);
    return tracked;
  }

  // 【補足】PreparedFrame をストリームへ書き込む。試行番号を増やして記録し、結果が返ったときに
  // settlePreparedAttempt で「その試行がまだ最新か」を確認する（再キューされた後の古い結果を無視するため）。
  private deliverPrepared(
    stream: TransportStream,
    prepared: PreparedFrame,
  ): void {
    const attempt = (prepared.deliveryAttempt ?? 0) + 1;
    prepared.deliveryAttempt = attempt;
    prepared.deliveryStream = stream;
    prepared.lease?.markPendingDelivery();
    this.pendingDeliveries.add(prepared);
    void stream.sendSerialized(prepared.payload, prepared.id).then(
      (outcome) => this.settlePreparedAttempt(prepared, attempt, outcome),
      () => this.settlePreparedAttempt(prepared, attempt, 'failed'),
    );
  }

  private requeuePendingSessionReplies(
    binding: SessionBinding,
    previousStream: TransportStream,
  ): boolean {
    // These replies have no SSE event id and are absent from ring replay. Use
    // at-least-once handoff: a duplicate JSON-RPC response is identifiable by
    // its request id, while dropping the only response hangs the caller.
    // これらの応答は SSE のイベント id を持たず、リング再送の対象外。少なくとも 1 回（at-least-once）の
    // 引き継ぎを使う: 重複した JSON-RPC 応答はリクエスト id で識別できるが、唯一の応答を落とすと
    // 呼び出し側が固まってしまう。
    // 【補足】2 段階: まず全件の予算確保を試み（失敗なら false＝接続／セッションは廃棄済み）、
    // 次に配送中集合から外してバッファへ sequence 順に挿し戻す。
    const requeued = [...this.pendingDeliveries].filter(
      (prepared) =>
        prepared.binding === binding &&
        prepared.deliveryStream === previousStream &&
        prepared.requeueOnStreamReplacement,
    );
    for (const prepared of requeued) {
      if (!this.reservePreparedForBuffer(prepared, binding)) return false;
    }
    for (const prepared of requeued) {
      if (
        prepared.binding !== binding ||
        prepared.deliveryStream !== previousStream ||
        !prepared.requeueOnStreamReplacement
      ) {
        continue;
      }
      prepared.deliveryAttempt = (prepared.deliveryAttempt ?? 0) + 1;
      prepared.deliveryStream = undefined;
      this.pendingDeliveries.delete(prepared);
      this.insertPrepared(binding.buffer, prepared);
    }
    return true;
  }

  // 【補足】接続ストリーム版の再キュー。差し替え前のストリームで配送中だった接続フレームを connBuffer に戻す。
  private requeuePendingConnectionFrames(
    previousStream: TransportStream,
  ): boolean {
    const requeued = [...this.pendingDeliveries].filter(
      (prepared) =>
        prepared.binding === undefined &&
        prepared.deliveryStream === previousStream &&
        prepared.requeueOnStreamReplacement,
    );
    for (const prepared of requeued) {
      if (!this.reservePreparedForBuffer(prepared)) return false;
    }
    for (const prepared of requeued) {
      if (
        prepared.binding !== undefined ||
        prepared.deliveryStream !== previousStream ||
        !prepared.requeueOnStreamReplacement
      ) {
        continue;
      }
      prepared.deliveryAttempt = (prepared.deliveryAttempt ?? 0) + 1;
      prepared.deliveryStream = undefined;
      this.pendingDeliveries.delete(prepared);
      this.insertPrepared(this.connBuffer, prepared);
    }
    return true;
  }

  // 【補足】配送試行の結果を処理する。古い試行の結果なら無視する。
  // 再送対象フレームが「ストリームが閉じた」ために届かなかった場合は、ストリームがまだ現役扱い
  // （接続用なら connStream が同じ、セッション用なら binding がそのストリームか未接続）である限り、
  // バッファへ戻して次のアタッチで再送する。それ以外は結果を確定する（settlePrepared）。
  private settlePreparedAttempt(
    prepared: PreparedFrame,
    attempt: number,
    outcome: DeliveryResult,
  ): void {
    if (prepared.deliveryAttempt !== attempt) return;
    const binding = prepared.binding;
    const stream = prepared.deliveryStream;
    if (
      outcome === 'closed' &&
      prepared.requeueOnStreamReplacement &&
      !binding &&
      stream &&
      stream.isClosed &&
      !this.destroyed &&
      this.connStream === stream
    ) {
      if (!this.reservePreparedForBuffer(prepared)) return;
      prepared.deliveryAttempt = attempt + 1;
      prepared.deliveryStream = undefined;
      this.pendingDeliveries.delete(prepared);
      this.insertPrepared(this.connBuffer, prepared);
      return;
    }
    if (
      outcome !== 'delivered' &&
      prepared.requeueOnStreamReplacement &&
      binding &&
      stream &&
      stream !== this.connStream &&
      stream.isClosed &&
      !this.destroyed &&
      this.sessions.get(binding.sessionId) === binding &&
      (binding.stream === stream || binding.stream === undefined)
    ) {
      if (!this.reservePreparedForBuffer(prepared, binding)) return;
      prepared.deliveryAttempt = attempt + 1;
      prepared.deliveryStream = undefined;
      this.pendingDeliveries.delete(prepared);
      this.insertPrepared(binding.buffer, prepared);
      return;
    }
    prepared.deliveryStream = undefined;
    this.settlePrepared(prepared, outcome);
  }

  // 【補足】配送中だったフレームをバッファへ戻すための予算を確保する。既に lease があれば何もしない。
  // ストリーム単位・接続単位・デーモン全体のいずれかの上限を超えたら、フレームを 'failed' で確定し、
  // 所有者（セッションまたは接続）を廃棄して false を返す。
  private reservePreparedForBuffer(
    prepared: PreparedFrame,
    binding?: SessionBinding,
  ): boolean {
    if (prepared.lease) return true;
    if (
      (binding ? binding.ownedFrames : this.connOwnedFrames) >=
      ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM
    ) {
      this.settlePrepared(prepared, 'failed');
      this.failOwner(binding, 'ACP pre-attach frame limit');
      return false;
    }
    if (
      this.ownedFrames >= this.maxFramesPerConnection ||
      prepared.payload.byteLength >
        this.maxPayloadBytesPerConnection - this.ownedBytes
    ) {
      this.settlePrepared(prepared, 'failed');
      this.failConnection('ACP pre-attach connection budget');
      return false;
    }
    const lease = this.preAttachBudget.tryReserve(prepared.payload.byteLength);
    if (!lease) {
      this.settlePrepared(prepared, 'failed');
      this.failConnection('ACP pre-attach daemon budget', false);
      return false;
    }
    lease.markPendingDelivery();
    prepared.lease = lease;
    this.ownedFrames += 1;
    this.ownedBytes += prepared.payload.byteLength;
    if (binding) {
      binding.ownedFrames += 1;
      binding.ownedBytes += prepared.payload.byteLength;
    } else {
      this.connOwnedFrames += 1;
    }
    return true;
  }

  // 【補足】sequence（生成順）を保ってバッファに挿入する（再キューされたフレームを元の順序位置に戻すため）。
  private insertPrepared(
    buffer: PreparedFrame[],
    prepared: PreparedFrame,
  ): void {
    const index = buffer.findIndex(
      (buffered) => buffered.sequence > prepared.sequence,
    );
    if (index === -1) buffer.push(prepared);
    else buffer.splice(index, 0, prepared);
  }

  // 【補足】バッファ中のフレームを破棄する。受領証には discarded を通知し、配送中でなければ 'closed' で確定する
  // （配送中なら、書き込み結果が返ったときに確定する）。
  private discardPrepared(prepared: PreparedFrame): void {
    this.discardPreparedReceipt(prepared);
    if (!this.pendingDeliveries.has(prepared)) {
      this.settlePrepared(prepared, 'closed');
    }
  }

  // 【補足】フレームの最終確定。lease を解放して所有量を減算し、受領証を 1 回だけ通知し、
  // 呼び出し元に返した Promise を結果で解決する。
  private settlePrepared(
    prepared: PreparedFrame,
    outcome: DeliveryResult,
  ): void {
    const lease = prepared.lease;
    lease?.release();
    prepared.lease = undefined;
    this.pendingDeliveries.delete(prepared);
    if (lease) {
      this.ownedFrames -= 1;
      this.ownedBytes -= prepared.payload.byteLength;
      if (prepared.binding) {
        prepared.binding.ownedFrames -= 1;
        prepared.binding.ownedBytes -= prepared.payload.byteLength;
      } else {
        this.connOwnedFrames -= 1;
      }
    }
    if (!prepared.receiptSettled) {
      prepared.receiptSettled = true;
      if (prepared.receipt) {
        this.invokeReceipt(
          prepared.receipt,
          outcome === 'delivered'
            ? 'delivered'
            : outcome === 'outcome_unknown'
              ? 'outcomeUnknown'
              : 'discarded',
        );
      }
    }
    prepared.resolve(outcome);
  }

  // 【補足】受領証にだけ discarded を通知する（Promise の解決や lease の解放はしない）。
  private discardPreparedReceipt(prepared: PreparedFrame): void {
    if (prepared.receiptSettled) return;
    prepared.receiptSettled = true;
    if (prepared.receipt) this.invokeReceipt(prepared.receipt, 'discarded');
  }

  // 【補足】受領証のコールバックを安全に呼ぶ。利用側のコールバックの例外で送信処理が壊れないよう握りつぶしてログだけ出す。
  // `receipt[outcome]()` はプロパティ名を文字列で指定してメソッドを呼ぶ書き方（Java のリフレクションほど重くない普通の記法）。
  private invokeReceipt(
    receipt: DeliveryReceipt,
    outcome: 'delivered' | 'discarded' | 'outcomeUnknown',
  ): void {
    try {
      if (outcome === 'outcomeUnknown') {
        (receipt.outcomeUnknown ?? receipt.delivered)();
      } else {
        receipt[outcome]();
      }
    } catch {
      writeStderrLine(`qwen serve: /acp ${outcome} receipt callback failed`);
    }
  }

  // 【補足】資源上限（ガード）に引っかかったときの処理。失敗回数を記録してログを出し、
  // セッション専用ストリームならそのセッションだけを閉じ、接続ストリームを共用している（WS など）か
  // binding が無い場合は接続全体を廃棄する（retireConnection）。
  private failOwner(
    binding: SessionBinding | undefined,
    message: string,
  ): void {
    this.preAttachBudget.recordGuardFailure();
    this.onPreAttachGuardFailure?.();
    writeStderrLine(`qwen serve: /acp resource guard: ${message}`);
    if (
      !binding ||
      binding.usesConnectionStream === true ||
      (binding.usesConnectionStream === undefined &&
        binding.stream === undefined &&
        this.connStream?.kind === 'ws')
    ) {
      this.retireConnection(message);
      return;
    }
    try {
      this.closeSessionStream(binding.sessionId);
    } catch (error) {
      writeStderrLine(
        `qwen serve: /acp resource guard session teardown failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 【補足】JSON シリアライズ失敗時の処理。セッションのフレームならそのセッションを失敗させる。
  private failSerializationOwner(binding: SessionBinding | undefined): void {
    writeStderrLine('qwen serve: /acp response serialization failed');
    if (binding) this.failOwner(binding, 'ACP response serialization failed');
  }

  // 【補足】接続単位またはデーモン全体の予算不足で接続全体を廃棄する。デーモン全体の予算不足
  // （recordFailure=false）の場合、失敗回数は AcpPreAttachBudget.tryReserve 側で既に記録されているため二重計上しない。
  private failConnection(message: string, recordFailure = true): void {
    if (recordFailure) this.preAttachBudget.recordGuardFailure();
    this.onPreAttachGuardFailure?.();
    writeStderrLine(`qwen serve: /acp resource guard: ${message}`);
    this.retireConnection(message);
  }

  // 【補足】接続を廃棄する。WebSocket のクローズコード 1013（Try Again Later）と理由を付け、
  // レジストリがあればレジストリ経由（deleteExact）で、無ければ直接 destroy する。
  private retireConnection(_message: string): void {
    const reason = { code: 1013, reason: 'Resource limit' };
    if (this.onFatalConnection) this.onFatalConnection(this, reason);
    else this.destroy(reason);
  }

  /**
   * Drop this binding's pending agent→client requests for a closing session.
   * Prompt-scoped requests also get cancelled on the bridge.
   * This is the LAST-RESORT recovery path: `resolveClientResponse` retains a
   * pending entry on double-failure (vote AND cancel both threw) precisely so
   * this teardown sweep can retry the cancel. We always drop the entry here
   * (the connection is going away — there is no further retry after teardown),
   * but if the cancel itself still fails (triple-failure) the bridge mediator
   * may be stuck awaiting a vote that will never arrive, so log it for the
   * operator rather than failing silently.
   *
   * 日本語
   * 閉じつつあるセッションについて、この binding の保留中のエージェント→クライアントリクエストを落とす。
   * プロンプト単位のリクエストは bridge 上でもキャンセルされる。
   * これは最後の手段の回復経路: `resolveClientResponse` は二重失敗（投票とキャンセルの両方が例外）の場合に
   * 保留エントリをわざと残し、この破棄時の掃除でキャンセルを再試行できるようにしている。ここでは常にエントリを
   * 落とす（接続が消えるので、破棄後にさらなる再試行は無い）が、キャンセル自体がまだ失敗する（三重失敗）場合、
   * bridge の仲介者（mediator）が決して届かない投票を待って固まっている可能性があるので、黙って失敗せずに
   * 運用者向けにログを出す。
   *
   * 【補足】`onAbandonPending?.(...) ?? true` は、コールバックが未設定なら true（成功扱い）とする書き方。
   * `??` は左辺が null/undefined のときだけ右辺を使う演算子（`||` と違い false はそのまま残る）。
   */
  private abandonPendingForSession(
    sessionId: string,
    clientId: string | undefined,
  ): void {
    for (const [id, req] of this.pending) {
      if (req.sessionId !== sessionId) continue;
      this.pending.delete(id);
      const cancelled = this.onAbandonPending?.(req, clientId) ?? true;
      if (!cancelled) {
        writeStderrLine(
          `qwen serve: /acp MEDIATOR STUCK: abandonPendingForSession(${logSafe(sessionId)}) cancel failed for ${logSafe(req.bridgeRequestId)}`,
        );
      }
    }
  }
}

/**
 * Registry of live ACP connections with an idle-TTL sweep. The sweep is
 * defensive: a well-behaved client `DELETE /acp`s, but a crashed client
 * that never closes its streams would otherwise leak connection state.
 *
 * 日本語
 * 生きている ACP 接続のレジストリ。アイドル TTL による掃除（sweep）付き。掃除は防御的なもの:
 * 行儀の良いクライアントは `DELETE /acp` するが、ストリームを閉じないままクラッシュしたクライアントは、
 * そのままでは接続状態を漏らしてしまう。
 *
 * 【補足】生成元: packages/cli/src/serve/acp-http/index.ts（主ワークスペース用と、セカンダリワークスペース用の
 * マウントごとに 1 つ）。60 秒ごとに sweep し、既定 30 分活動の無い接続を削除する。
 */
export class ConnectionRegistry {
  private readonly byId = new Map<string, AcpConnection>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private preAttachGuardFailures = 0;

  constructor(
    private readonly onAbandonPending?: AbandonPendingFn,
    private readonly onDetachSession?: DetachSessionFn,
    private readonly maxConnections = DEFAULT_MAX_CONNECTIONS,
    private readonly idleTtlMs = 30 * 60_000,
    private readonly preAttachBudget = new AcpPreAttachBudget(),
    private readonly maxFramesPerConnection = ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION,
    private readonly maxPayloadBytesPerConnection = ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION,
  ) {
    // 【補足】`60_000` の `_` は数値リテラルの桁区切り（Java と同じ）。`unref()` でこのタイマーが
    // プロセス終了を妨げないようにしている。
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref();
  }

  /**
   * Mint a connection, or return `undefined` when the live-connection cap
   * is reached (the caller answers `503`). Bounds an `initialize` flood from
   * growing the registry without limit through the full TTL window.
   *
   * 日本語
   * 接続を発行する。生存接続数の上限に達していれば `undefined` を返す（呼び出し側は `503` を返す）。
   * `initialize` の大量送信（flood）によって、TTL の期間中レジストリが無制限に膨らむのを防ぐ。
   *
   * 【補足】maxConnections が 0 以下なら上限なし。AcpConnection へは、資源上限超過時に自分を
   * レジストリから外す deleteExact と、ガード失敗回数を数えるコールバックを渡す。
   */
  create(fromLoopback: boolean): AcpConnection | undefined {
    if (this.maxConnections > 0 && this.byId.size >= this.maxConnections) {
      return undefined;
    }
    const conn = new AcpConnection(
      undefined,
      fromLoopback,
      this.onAbandonPending,
      this.onDetachSession,
      this.preAttachBudget,
      (failed, reason) => this.deleteExact(failed, reason),
      this.maxFramesPerConnection,
      this.maxPayloadBytesPerConnection,
      () => {
        this.preAttachGuardFailures += 1;
      },
    );
    this.byId.set(conn.connectionId, conn);
    return conn;
  }

  // 【補足】接続 ID から接続を引く。見つかれば touch() で最終活動時刻も更新する（アイドル掃除の延命）。
  get(connectionId: string | undefined): AcpConnection | undefined {
    if (!connectionId) return undefined;
    const conn = this.byId.get(connectionId);
    conn?.touch();
    return conn;
  }

  findPendingClientRequest(id: string): PendingClientRequestRef | undefined {
    // Fast path: server-minted ids embed their originating connection
    // (`_qwen_perm_<connectionId>_<counter>`, connectionId is a hyphenated
    // `randomUUID()` with no underscores), so the owning connection is the
    // substring before the last `_` — an O(1) lookup instead of scanning all
    // connections on every client response.
    // 高速経路: サーバーが発行した id は発行元の接続を埋め込んでいる（`_qwen_perm_<connectionId>_<counter>`。
    // connectionId はハイフン区切りの `randomUUID()` でアンダースコアを含まない）ので、所有接続は最後の `_`
    // より前の部分文字列になる —— クライアントの応答のたびに全接続を走査する代わりに O(1) で引ける。
    if (id.startsWith('_qwen_perm_')) {
      const body = id.slice('_qwen_perm_'.length);
      const lastUnderscore = body.lastIndexOf('_');
      if (lastUnderscore > 0) {
        const conn = this.byId.get(body.slice(0, lastUnderscore));
        const req = conn?.pending.get(id);
        if (conn && req) return { conn, id, req };
      }
    }
    // Fallback for client-chosen ids that don't match the server format.
    // サーバー形式に一致しない、クライアントが選んだ id のための代替経路（全接続を走査）。
    for (const conn of this.byId.values()) {
      const req = conn.pending.get(id);
      if (req) return { conn, id, req };
    }
    return undefined;
  }

  /**
   * Locate a pending permission entry matching `requestId` (a bridge
   * `bridgeRequestId`, i.e. a per-request `randomUUID()`) and optionally
   * `sessionId`, returning the first match.
   *
   * NOTE: `requestId` is unique per *request*, not per *pending entry*. The
   * per-entry unique id is the `conn.pending` map key
   * (`_qwen_perm_<connectionId>_N`), which is NOT what is matched here. A
   * `permission_request` is delivered to every live subscriber of its session,
   * so when connections co-own a session (multi-client attach) each mints its
   * own entry sharing the same `bridgeRequestId`. More than one entry can
   * therefore match, so this is a *read-only locator* for deriving a session /
   * ownership from a wire `requestId`. To DELETE a resolved entry, act on the
   * specific `conn`/map-key the caller already holds (see
   * `AcpDispatcher.dropOwnPendingPermission`) — never delete by re-matching
   * here, which could hit a sibling co-owner's entry.
   *
   * 日本語
   * `requestId`（bridge の `bridgeRequestId`、つまりリクエストごとの `randomUUID()`）と、任意で `sessionId` に
   * 一致する保留中のパーミッションエントリを探し、最初に一致したものを返す。
   *
   * 注意: `requestId` は「リクエスト」ごとに一意であって、「保留エントリ」ごとに一意ではない。エントリごとに一意な
   * id は `conn.pending` マップのキー（`_qwen_perm_<connectionId>_N`）であり、ここで照合するものではない。
   * `permission_request` はそのセッションの生きている購読者すべてに配送されるので、複数の接続がセッションを
   * 共同所有している（マルチクライアントのアタッチ）と、それぞれが同じ `bridgeRequestId` を共有する自分の
   * エントリを作る。よって複数のエントリが一致しうるため、これは通信上の `requestId` からセッションや所有権を
   * 導くための「読み取り専用の探索器」である。解決済みエントリを「削除」するときは、呼び出し側が既に持っている
   * 特定の `conn`／マップキーに対して操作すること（`AcpDispatcher.dropOwnPendingPermission` を参照）——
   * ここで再照合して削除してはならない。兄弟の共同所有者のエントリを消してしまう可能性がある。
   */
  findPendingPermission(
    requestId: string,
    sessionId?: string,
  ): PendingClientRequestRef | undefined {
    for (const conn of this.byId.values()) {
      for (const [id, req] of conn.pending) {
        if (
          req.kind === 'permission' &&
          req.bridgeRequestId === requestId &&
          (sessionId === undefined || req.sessionId === sessionId)
        ) {
          return { conn, id, req };
        }
      }
    }
    return undefined;
  }

  // 【補足】delete は ID で引いてから deleteExact へ。deleteExact は「マップ上のインスタンスが同一の場合のみ」
  // 削除して destroy する（同じ ID の別インスタンスを誤って消さないための同一性ガード）。
  delete(connectionId: string): boolean {
    const conn = this.byId.get(connectionId);
    if (!conn) return false;
    return this.deleteExact(conn);
  }

  private deleteExact(
    conn: AcpConnection,
    reason?: TransportCloseReason,
  ): boolean {
    if (this.byId.get(conn.connectionId) !== conn) return false;
    this.byId.delete(conn.connectionId);
    conn.destroy(reason);
    return true;
  }

  get size(): number {
    return this.byId.size;
  }

  /** The configured concurrent-connection cap (for operator-facing logs). （設定された同時接続数の上限。運用者向けログ用） */
  get connectionCap(): number {
    return this.maxConnections;
  }

  // 【補足】全接続の診断値を集計したスナップショット。上限が無効（0 以下や Infinity）なら connectionCap は null。
  getSnapshot(): ConnectionRegistrySnapshot {
    const connections = [...this.byId.values()].map((conn) =>
      conn.getDiagnostic(),
    );
    return {
      connectionCount: this.byId.size,
      connectionCap:
        this.maxConnections > 0 && Number.isFinite(this.maxConnections)
          ? this.maxConnections
          : null,
      connectionStreams: connections.filter((conn) => conn.connectionStreamOpen)
        .length,
      sessionStreams: sumBy(connections, (conn) => conn.sessionStreams),
      sseStreams: sumBy(connections, (conn) => conn.sseStreams),
      wsStreams: sumBy(connections, (conn) => conn.wsStreams),
      pendingClientRequests: sumBy(
        connections,
        (conn) => conn.pendingClientRequests,
      ),
      bufferedConnectionFrames: sumBy(
        connections,
        (conn) => conn.bufferedConnectionFrames,
      ),
      bufferedSessionFrames: sumBy(
        connections,
        (conn) => conn.bufferedSessionFrames,
      ),
      pendingDeliveryFrames: sumBy(
        connections,
        (conn) => conn.pendingDeliveryFrames,
      ),
      preAttachOwnedFrames: sumBy(
        connections,
        (conn) => conn.preAttachOwnedFrames,
      ),
      preAttachOwnedBytes: sumBy(
        connections,
        (conn) => conn.preAttachOwnedBytes,
      ),
      preAttachGuardFailures: this.preAttachGuardFailures,
      connections,
    };
  }

  clear(): void {
    for (const id of [...this.byId.keys()]) this.delete(id);
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    this.clear();
  }

  // 【補足】アイドル掃除（60 秒ごと）。最終活動時刻が TTL より古く、切断後も継続中のプロンプトも無い接続を削除する。
  // `for (const [id, conn] of this.byId)` は Map の分割代入によるエントリ反復（Java の entrySet() ループに相当）。
  // 反復中の Map からの削除は JavaScript では安全（ConcurrentModificationException にはならない）。
  private sweep(): void {
    const cutoff = Date.now() - this.idleTtlMs;
    for (const [id, conn] of this.byId) {
      if (conn.lastActiveMs >= cutoff || conn.hasRunningDetachedPrompt())
        continue;
      // Observability: a reaped connection silently dropping its SSE
      // streams is otherwise invisible to operators chasing "my client
      // froze". Note that `touch()` fires on inbound HTTP AND on event
      // delivery (pumpSessionEvents), so a long quiet prompt isn't reaped.
      // 可観測性: 回収された接続が SSE ストリームを黙って落とすと、「クライアントが固まった」を追う運用者からは
      // 見えない。なお `touch()` は受信 HTTP とイベント配送（pumpSessionEvents）の両方で呼ばれるので、
      // 長く静かなプロンプトが回収されることはない。
      writeStderrLine(
        `qwen serve: /acp reaping idle connection ${id} ` +
          `(idle > ${Math.round(this.idleTtlMs / 60_000)}m, ` +
          `${conn.sessions.size} session(s))`,
      );
      this.delete(id);
    }
  }
}

// 【補足】配列の各要素から数値を取り出して合計するジェネリック関数（getSnapshot の集計用）。
// `<T>` は型パラメータ（Java のジェネリクスと同じ）、`readonly T[]` は変更不可の配列型。
function sumBy<T>(values: readonly T[], select: (value: T) => number): number {
  let total = 0;
  for (const value of values) total += select(value);
  return total;
}
