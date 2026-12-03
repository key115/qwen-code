/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ShellResultDisplay } from '../shellResult.js';
import type {
  DaemonAuthDeviceFlowSdkErrorKind,
  DaemonAuthProviderId,
  DaemonEvent,
  DaemonBackgroundTurn,
  DaemonErrorKind,
  DaemonSessionArtifactChange,
  DaemonSkillToggleMutation,
  PermissionResponse,
} from '../types.js';

// 【補足】このファイルの役割: デーモン（`qwen serve`）の生の SSE イベント（DaemonEvent、ACP 由来の
// session/update など）を、UI が扱いやすい形に正規化した「UI イベント」と、それを積み上げて作る
// 「トランスクリプト（会話履歴の表示ブロック）」の型をまとめて定義する。実行コードはほぼなく型定義が中心。
// データの流れ:
//   1. DaemonEvent（SSE で届く生イベント）
//   2. normalizer.ts の normalizeDaemonEvent() → DaemonUiEvent（このファイルのユニオン型）
//   3. transcript.ts の reduceDaemonTranscriptEvents() → DaemonTranscriptState / DaemonTranscriptBlock
//   4. render.ts / terminal.ts、web-shell（packages/web-shell）などがブロックを画面に描画する
// TypeScript の interface は Java と違い実行時に存在しない「形の約束」で、`extends` で共通フィールドを継承する。
// `type` フィールドの文字列リテラルで種類を判別するユニオン型（discriminated union）を多用している。

// 【補足】プラン（TODO リスト）更新を「ツール呼び出し」と同じ枠で扱うための固定 ID。
// plan 系の更新には本物の toolCallId が無いため、normalizer.ts がこの値（または `daemon-plan-<eventId>`）を
// toolCallId として付ける。transcript.ts は、この ID のブロックは削られた後でも作り直して最新の計画を表示し続ける。
export const DAEMON_PLAN_TOOL_CALL_ID = 'daemon-plan';

// 【補足】UI イベントの種類を表す文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// 'user.*' は利用者の入力、'assistant.*' / 'thought.*' は LLM の出力（thought は推論・思考過程）、
// 'tool.update' はツール呼び出しの進行、'permission.*' はツール実行の許可確認、
// 'session.*' / 'workspace.*' / 'auth.*' はセッション・ワークスペース・認証の状態変化。
export type DaemonUiEventType =
  // Chat-stream events (Stage 1)
  // チャットストリームのイベント（ステージ 1）
  | 'user.text.delta'
  | 'user.image.delta'
  | 'user.file.delta'
  | 'user.resource_link.delta'
  | 'user.shell.command'
  | 'assistant.text.delta'
  | 'assistant.done'
  | 'assistant.usage'
  | 'thought.text.delta'
  | 'tool.update'
  | 'shell.output'
  | 'user.shell.output'
  | 'permission.request'
  | 'permission.resolved'
  | 'model.changed'
  | 'status'
  | 'error'
  | 'debug'
  // Session-meta events
  // セッションのメタ情報イベント
  | 'session.metadata.changed'
  | 'session.artifact.changed'
  | 'session.source.changed'
  | 'session.sub_session_task.changed'
  | 'session.approval_mode.changed'
  | 'session.available_commands'
  | 'session.state_resync_required'
  | 'session.replay_complete'
  | 'session.rewound'
  | 'session.branched'
  // Prompt lifecycle (cross-client)
  // プロンプトのライフサイクル（複数クライアント間で共有）
  | 'prompt.cancelled'
  // Daemon assist push (server-side ghost-text suggestion)
  // デーモンからの入力支援プッシュ（サーバー側で生成する、入力欄に薄く表示する補完候補）
  | 'followup.suggestion'
  // Workspace events (Wave 3-4)
  // ワークスペースのイベント（Wave 3-4 で追加）
  | 'workspace.memory.changed'
  | 'workspace.agent.changed'
  | 'workspace.tool.toggled'
  | 'workspace.settings.changed'
  | 'workspace.trust.change.requested'
  | 'workspace.initialized'
  | 'workspace.github.setup.completed'
  | 'workspace.mcp.budget_warning'
  | 'workspace.mcp.child_refused'
  | 'workspace.mcp.server_restarted'
  | 'workspace.mcp.server_restart_refused'
  | 'workspace.mcp.server_changed'
  | 'workspace.extensions.changed'
  // Auth flow events (Wave 4 OAuth)
  // 認証フローのイベント（Wave 4 の OAuth。デバイスフロー = 別端末のブラウザでコードを入力して認可する方式）
  | 'auth.device_flow.started'
  | 'auth.device_flow.throttled'
  | 'auth.device_flow.authorized'
  | 'auth.device_flow.failed'
  | 'auth.device_flow.cancelled';

// 【補足】すべての UI イベントに共通するフィールド。各イベント型はこれを extends して type を絞り込む。
export interface DaemonUiEventBase {
  type: DaemonUiEventType;
  /**
   * Daemon-monotonic SSE cursor. Use as the **primary ordering key** when
   * sorting events or transcript blocks — independent of any clock and
   * preserved across reconnects via `Last-Event-ID` replay.
   *
   * 日本語
   * デーモン内で単調増加する SSE カーソル。イベントやトランスクリプトのブロックを並べるときの
   * **第一の並び順キー**として使う。時計に依存せず、`Last-Event-ID` による再送（replay）で
   * 再接続をまたいでも値が保たれる。
   * 【補足】SSE は切断後に Last-Event-ID ヘッダーで「ここから先を再送して」と頼める仕組み。
   */
  eventId?: number;
  /**
   * Daemon-authoritative wall-clock timestamp (ms since epoch). Extracted
   * from `event._meta.serverTimestamp` if present. Use as the fallback
   * ordering key when `eventId` is absent (synthetic frames). Always
   * prefer this over client clock for cross-client "X minutes ago" display
   * — multiple subscribers viewing the same session see the same value.
   *
   * Undefined when the daemon did not stamp the envelope. Forward-compat:
   * the SDK reads the field whether the daemon emits it today or not.
   *
   * 日本語
   * デーモンが正とする実時間のタイムスタンプ（エポックからのミリ秒）。`event._meta.serverTimestamp`
   * があればそこから取り出す。`eventId` が無いとき（合成フレーム）の予備の並び順キーとして使う。
   * 複数クライアントで「X 分前」と表示する場合は、クライアントの時計より常にこちらを優先すること。
   * 同じセッションを見ている購読者全員が同じ値を見られる。
   *
   * デーモンが封筒（envelope）に刻印しなかった場合は undefined。前方互換（forward-compat）のため、
   * デーモンが現時点でこのフィールドを出しているかどうかに関わらず SDK は読み取る。
   */
  serverTimestamp?: number;
  /** Ordered persisted ChatRecord identities that contributed to this event. （このイベントの元になった、永続化済み ChatRecord の ID を順序付きで並べたもの） */
  sourceRecordIds?: readonly string[];
  /** Stable identity for one projected segment within a persisted record. （永続化レコード 1 件を複数に分けて表示するときの、各セグメントの安定した ID） */
  segmentId?: string;
  /** Admitted prompt identifier for events belonging to one turn. （1 ターン分のイベントに付く、受け付け済みプロンプトの ID） */
  promptId?: string;
  backgroundTurn?: DaemonBackgroundTurn;
  /** Durable checkpoint UUID for branching from this Assistant response. （このアシスタント応答から会話を分岐させるための、永続的なチェックポイント UUID） */
  branchRecordId?: string;
  // 【補足】originatorClientId: このイベントを引き起こしたクライアント（Web UI、TUI など）の ID。
  // 自分が送ったプロンプトのエコーかどうかを判定するのに使う。rawEvent はデバッグ用に元の生イベントを保持する。
  originatorClientId?: string;
  rawEvent?: DaemonEvent;
}

export interface DaemonUiTextEvent extends DaemonUiEventBase {
  type: 'user.text.delta' | 'assistant.text.delta' | 'thought.text.delta';
  text: string;
  parentToolCallId?: string;
  /**
   * The agent associated with this frame. This normally names the producer;
   * for an inter-agent message it names the recipient, matching OpenAI's
   * `agent_message` semantics. The identity uses a path such as
   * `/root/security`.
   *
   * Source: daemon stamps `_meta.agent` (see `SubAgentTracker` in the CLI).
   *
   * 日本語
   * このフレームに関係するエージェント。通常は送り手（producer）を指すが、エージェント間メッセージでは
   * 受け手を指す（OpenAI の `agent_message` の意味づけに合わせている）。ID は `/root/security` のような
   * パス形式。
   * 出どころ: デーモンが `_meta.agent` に刻印する（CLI の `SubAgentTracker` を参照）。
   */
  agent?: DaemonAgentIdentity;
  meta?: DaemonTextDeltaMeta;
}

/**
 * Path-style agent identity associated with one frame.
 *
 * `agentName` is derived from the spawning agent's path plus the subagent type.
 * It is a readable role path, not a unique execution id: concurrent subagents
 * of the same type share it, and renaming the agent definition changes it. Use
 * `parentToolCallId` when a consumer must distinguish subagent executions.
 *
 * 日本語
 * 1 つのフレームに結び付く、パス形式のエージェント識別情報。
 *
 * `agentName` は、起動元エージェントのパスにサブエージェントの種類を足して作られる。
 * これは読みやすい役割パスであって、実行ごとに一意な ID ではない。同じ種類のサブエージェントが
 * 並行して動けば同じ名前になり、エージェント定義の名前を変えれば値も変わる。
 * サブエージェントの個々の実行を区別する必要がある場合は `parentToolCallId` を使うこと。
 * 【補足】depth は入れ子の深さ（root = 0【推測】）、kind はルート／サブエージェント／チームメイトの区別。
 */
export interface DaemonAgentIdentity {
  agentName: string;
  depth: number;
  kind: 'root' | 'subagent' | 'teammate';
}

// 【補足】入力欄で挿入された「参照」（@ファイル、@エージェントなどのメンション）を表す。
// DaemonInputReferenceAnnotation は入力テキスト中の [start, end) の範囲がどの参照かを示す注釈で、
// UI はこれを使って送信済みメッセージ内の参照をチップ表示などで復元できる。
export interface DaemonInputReference {
  id: string;
  kind?: string;
  label?: string;
  value?: string;
  metadata?: unknown;
  serialized?: string;
  removable?: boolean;
}

export interface DaemonInputReferenceAnnotation {
  type: 'reference';
  start: number;
  end: number;
  text: string;
  reference: DaemonInputReference;
}

export type DaemonInputAnnotation = DaemonInputReferenceAnnotation;

/**
 * The session that sent this message from another session (`/send`, or a
 * sub-session launch). Normalization separates it from the wire's
 * `inputAnnotations` because it covers no text range.
 *
 * 日本語
 * 別のセッションからこのメッセージを送ってきたセッション（`/send` や、サブセッションの起動による）。
 * テキスト範囲を持たないので、正規化の際に通信上の `inputAnnotations` から切り離して扱う。
 */
export interface DaemonInputSourceAnnotation {
  type: 'source';
  sessionId: string;
  workspaceCwd: string;
  title?: string;
}

// 【補足】テキスト差分イベントに付随するメタ情報。`extends Record<string, unknown>` により、
// ここに列挙していない任意のキーも持てる（デーモンが将来追加するフィールドを落とさないため）。
// qwenDiscreteMessage: 断片（delta）ではなく、それ単体で完結したメッセージであることを示すフラグ【推測】。
export interface DaemonTextDeltaMeta extends Record<string, unknown> {
  qwenDiscreteMessage?: boolean;
  inputAnnotations?: DaemonInputAnnotation[];
  sourceAnnotation?: DaemonInputSourceAnnotation;
}

export interface DaemonUiUserImageEvent extends DaemonUiEventBase {
  type: 'user.image.delta';
  data: string;
  mimeType: string;
  /** Present when the image is a session attachment; keeps it re-fetchable. （画像がセッションの添付ファイルである場合に存在し、後から再取得できるようにする） */
  attachmentId?: string;
  meta?: DaemonTextDeltaMeta;
}

export interface DaemonUiUserFileEvent extends DaemonUiEventBase {
  type: 'user.file.delta';
  name: string;
  mimeType: string;
  attachmentId: string;
  meta?: DaemonTextDeltaMeta;
}

// 【補足】ACP / MCP 仕様の resource_link（URI でリソースを指し示すコンテンツ）。
// `| null` が多いのは、送信元が「値なし」を null で送ってくる場合があるため（undefined とは区別される）。
export type DaemonResourceLink = {
  type: 'resource_link';
  uri: string;
  name: string;
  mimeType?: string | null;
  size?: number | null;
  description?: string | null;
  title?: string | null;
  annotations?: {
    audience?: Array<'user' | 'assistant'> | null;
    lastModified?: string | null;
    priority?: number | null;
    _meta?: Record<string, unknown> | null;
  } | null;
  _meta?: Record<string, unknown> | null;
};

export interface DaemonUiUserResourceLinkEvent extends DaemonUiEventBase {
  type: 'user.resource_link.delta';
  resourceLink: DaemonResourceLink;
  meta?: DaemonTextDeltaMeta;
}

export interface DaemonUiUserShellCommandEvent extends DaemonUiEventBase {
  type: 'user.shell.command';
  command: string;
  cwd?: string;
}

export interface DaemonUiAssistantDoneEvent extends DaemonUiEventBase {
  type: 'assistant.done';
  reason?: string;
}

/**
 * Recorded timing for one model request or one tool call, carried on
 * `agent_message_chunk._meta.timing` by paged transcript replay.
 *
 * These frames are emitted at the telemetry record's own position rather than
 * attached to the message they describe, because a transcript page can split
 * the two apart. Readers pair them across their own event window: a request
 * against the next assistant message in scope, a tool against its `callId`.
 *
 * Every field but `kind` and `durationMs` is optional and only ever holds a
 * recorded value — a missing field means the session did not record it.
 *
 * 日本語
 * モデルへの 1 リクエスト、または 1 回のツール呼び出しについて記録された所要時間。
 * ページ単位のトランスクリプト再生で `agent_message_chunk._meta.timing` に載って届く。
 *
 * これらのフレームは、説明対象のメッセージに添付されるのではなく、テレメトリー記録そのものの位置に
 * 出力される。トランスクリプトのページ境界で両者が分断されることがあるためである。読み手は自分の
 * イベント範囲の中で両者を対応付ける。request は範囲内の次のアシスタントメッセージと、
 * tool は `callId` が一致するものと組み合わせる。
 *
 * `kind` と `durationMs` 以外のフィールドはすべて任意で、値が入るのは実際に記録された場合だけ。
 * フィールドが無ければ、それはセッションが記録しなかったことを意味する。
 * 【補足】この型の値は utils.ts の extractTranscriptTiming() が検証付きで組み立てる。
 */
export interface DaemonTranscriptTimingMeta {
  /** One application-observable model invocation, independent of response ID. （アプリから観測できるモデル呼び出し 1 回分の ID。レスポンス ID とは独立） */
  executionId?: string;
  kind: 'request' | 'tool';
  /**
   * Epoch ms. A request frame has one whenever its end was recorded: a request
   * is logged when its own stream ends, so its start follows from its
   * duration. A tool frame has one only when the session recorded the call's
   * start — tool calls can be logged after their whole batch settles, so no
   * start is derived for them, and older sessions carry none.
   *
   * 日本語
   * エポックミリ秒。request フレームでは、終了が記録されていれば常に値がある。request は自身の
   * ストリームが終わった時点で記録されるので、開始時刻は所要時間から逆算できる。tool フレームでは、
   * セッションが呼び出しの開始を記録した場合だけ値がある。ツール呼び出しはバッチ全体が終わってから
   * まとめて記録されることがあるため開始時刻は推定せず、古いセッションには値が無い。
   */
  startedAt?: number;
  durationMs: number;
  /** `kind === 'request'`: dispatch to first user-visible content. （送信してから、利用者に見える最初の内容が届くまでの時間。TTFT = Time To First Token） */
  ttftMs?: number;
  /** `kind === 'request'`: request start to first user-visible content. （リクエスト開始から、利用者に見える最初の内容までのオフセット） */
  firstVisibleOffsetMs?: number;
  /** `kind === 'request'`: 'error' means the request failed. （'error' はリクエストが失敗したことを表す） */
  status?: 'ok' | 'error';
  responseId?: string;
  promptId?: string;
  model?: string;
  /** `kind === 'tool'`: the id of the `tool_call` this timing belongs to. （このタイミングが属する `tool_call` の ID） */
  callId?: string;
  toolName?: string;
  toolStatus?: 'success' | 'error' | 'cancelled';
  /**
   * `kind === 'request'` in practice: the tool logger attaches no subagent
   * identity, so a subagent's tool frame never carries this. Its `promptId`
   * (`<sessionId>#<agentId>#<round>`) is what marks it as a subagent's.
   *
   * 日本語
   * 実際には `kind === 'request'` のときだけ入る。ツール側のロガーはサブエージェントの識別情報を
   * 付けないので、サブエージェントの tool フレームがこれを持つことはない。サブエージェントのものだと
   * 分かる手がかりは `promptId`（`<sessionId>#<agentId>#<round>` 形式）の方である。
   */
  subagentId?: string;
}

/**
 * Token usage the agent reports for one model round, carried on the daemon's
 * `agent_message_chunk._meta.usage`. A turn issues one of these per model call,
 * so a turn's total is the sum of its rounds. Sub-agent (delegated) usage is
 * included in the spawning turn because it is part of that turn's real cost.
 *
 * 日本語
 * エージェントがモデルの 1 ラウンドについて報告するトークン使用量。デーモンの
 * `agent_message_chunk._meta.usage` に載って届く。1 ターンの中でモデル呼び出しごとに 1 つ発行されるので、
 * ターン全体の合計は各ラウンドの和になる。サブエージェント（委譲先）の使用量も起動元のターンに含める。
 * それがそのターンの実際のコストの一部だからである。
 * 【補足】1 ターン = 利用者の 1 回の入力に対する応答全体。ツールを呼ぶたびにモデルへ再問い合わせが
 * 発生するため、1 ターンに複数ラウンドがある。
 */
export interface DaemonTurnUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * Cached-read tokens for the round — a subset of `inputTokens` (already
   * counted in it, not additive). Absent when the round reported none.
   *
   * 日本語
   * そのラウンドでキャッシュから読まれたトークン数。`inputTokens` の内数（既に含まれており、
   * 足し合わせるものではない）。ラウンドが報告しなかった場合は存在しない。
   */
  cachedTokens?: number;
}

/**
 * Per-round token usage. Emitted from `agent_message_chunk` frames that carry
 * `_meta.usage` (their text is empty, so they surface no assistant text). The
 * reducer folds the counts onto the round's active assistant block; renderers
 * sum a turn's blocks for a per-turn total.
 *
 * 日本語
 * ラウンドごとのトークン使用量イベント。`_meta.usage` を持つ `agent_message_chunk` フレームから
 * 発行される（本文は空なので、アシスタントのテキストとしては表示されない）。reducer はその数値を
 * ラウンド中のアクティブなアシスタントブロックに積み上げ、描画側はターン内のブロックを合計して
 * ターンごとの合計を出す。
 */
export interface DaemonUiAssistantUsageEvent extends DaemonUiEventBase {
  type: 'assistant.usage';
  usage: DaemonTurnUsage;
  /**
   * Set for sub-agent usage; folded into its parent tool in compact mode. In
   * retain mode it is folded into the active top-level assistant block, or
   * dropped after a tool update has finalized that block.
   *
   * 日本語
   * サブエージェントの使用量のときに設定される。compact モードでは親のツールブロックに合算される。
   * retain モードでは、アクティブなトップレベルのアシスタントブロックに合算されるか、ツール更新で
   * そのブロックが確定した後なら捨てられる。
   * 【補足】compact / retain はサブエージェントの中身を親ツールに畳むか、展開して保持するかの表示モード【推測】。
   */
  parentToolCallId?: string;
}

/**
 * Where a tool originated. Closed enum so UI dispatch (icon, MCP server
 * badge, subagent header) doesn't depend on string-matching `toolName`.
 *
 * - `builtin`: ships with qwen-code (Bash, Edit, Read, etc.)
 * - `mcp`: provided by an MCP server (cross-reference `serverId`)
 * - `subagent`: invoked by a sub-agent delegation
 * - `unknown`: daemon did not stamp provenance — treat as unspecified
 *
 * 日本語
 * ツールの出どころ（provenance）。閉じた列挙型（closed enum）にしてあるので、UI の振り分け
 * （アイコン、MCP サーバーのバッジ、サブエージェントの見出し）が `toolName` の文字列照合に依存しない。
 *
 * - `builtin`: qwen-code に同梱のツール（Bash、Edit、Read など）
 * - `mcp`: MCP サーバーが提供するツール（`serverId` と突き合わせる）
 * - `subagent`: サブエージェントへの委譲によって呼ばれたもの
 * - `unknown`: デーモンが出どころを刻印しなかった — 不明として扱う
 */
export type DaemonUiToolProvenance = 'builtin' | 'mcp' | 'subagent' | 'unknown';

// 【補足】ツール呼び出しの作成・進行・完了を表すイベント。同じ toolCallId で何度も届き、
// reducer（transcript.ts）は既存のツールブロックに差分をマージしていく。
// status は 'pending' / 'in_progress' / 'completed' / 'failed' などの文字列【推測】。
// rawInput はツール引数、rawOutput / content はツール結果、locations は対象ファイル位置。
export interface DaemonUiToolUpdateEvent extends DaemonUiEventBase {
  type: 'tool.update';
  subagentSessionReady?: boolean;
  toolCallId: string;
  title?: string;
  status?: string;
  toolName?: string;
  /**
   * Set when the event only carries a late-arriving tool name (a metadata
   * lifecycle frame). Reducers may name an existing block by `toolCallId`
   * but must not create a block from it.
   *
   * 日本語
   * 遅れて届いたツール名だけを運ぶイベント（メタデータのライフサイクルフレーム）のときに設定される。
   * reducer は `toolCallId` で既存ブロックに名前を付けてよいが、これを元に新しいブロックを作っては
   * ならない。
   */
  nameOnly?: boolean;
  /** Server-measured call timing; absent in older recordings. （サーバーが計測した呼び出し時間。古い記録には無い） */
  startedAt?: number;
  durationMs?: number;
  toolKind?: string;
  content?: unknown;
  locations?: unknown;
  /**
   * Provenance taxonomy — defaults to `'unknown'` when the daemon event
   * lacks the `provenance` field. Heuristic fallback: a `toolName` starting
   * with `mcp__` is treated as `'mcp'`.
   *
   * 日本語
   * 出どころの分類。デーモンのイベントに `provenance` が無ければ `'unknown'` になる。
   * 経験則によるフォールバックとして、`mcp__` で始まる `toolName` は `'mcp'` とみなす。
   */
  provenance?: DaemonUiToolProvenance;
  /**
   * When `provenance: 'mcp'`, identifies which MCP server provides the
   * tool. Parsed from `update.serverId` when present, or extracted from
   * `mcp__<serverId>__<toolName>` naming convention as a fallback.
   *
   * 日本語
   * `provenance: 'mcp'` のとき、どの MCP サーバーがツールを提供したかを示す。`update.serverId` が
   * あればそこから、無ければ `mcp__<serverId>__<toolName>` という命名規則から取り出す。
   */
  serverId?: string;
  /**
   * When the tool was invoked by a sub-agent delegation, the
   * `toolCallId` of the parent agent's `Task` (or equivalent) tool call.
   * Lets the reducer correlate sub-agent tool blocks under their
   * parent block for nested rendering.
   *
   * Source: daemon stamps this in `tool_call._meta.parentToolCallId`
   * (see `SubAgentTracker.getSubagentMeta()` in core).
   *
   * 日本語
   * ツールがサブエージェントへの委譲中に呼ばれた場合、親エージェント側の `Task`（または同等の）
   * ツール呼び出しの `toolCallId`。reducer はこれを使ってサブエージェントのツールブロックを親ブロックの
   * 下にぶら下げ、入れ子で描画できるようにする。
   * 出どころ: デーモンが `tool_call._meta.parentToolCallId` に刻印する（core の
   * `SubAgentTracker.getSubagentMeta()` を参照）。
   */
  parentToolCallId?: string;
  /**
   * Type name of the sub-agent that produced this tool call (e.g.
   * `'code-reviewer'`). Pairs with `parentToolCallId` — when both are
   * present the tool call originated inside a sub-agent run.
   *
   * Source: daemon stamps `tool_call._meta.subagentType`.
   *
   * 日本語
   * このツール呼び出しを行ったサブエージェントの種類名（例: `'code-reviewer'`）。`parentToolCallId` と
   * 対になり、両方あればサブエージェントの実行内で発生したツール呼び出しである。
   * 出どころ: デーモンが `tool_call._meta.subagentType` に刻印する。
   */
  subagentType?: string;
  /**
   * The agent that produced this tool call, when it was not the session's
   * root agent. Same shape and source as `DaemonUiTextEvent.agent`.
   *
   * 日本語
   * このツール呼び出しを行ったエージェント（セッションのルートエージェント以外の場合）。
   * 形と出どころは `DaemonUiTextEvent.agent` と同じ。
   */
  agent?: DaemonAgentIdentity;
  details?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Typed, redacted output presentation supplied by a trusted projector. （信頼できる変換処理が用意した、型付き・機密マスク済みの出力表示用データ） */
  resultPreview?: DaemonToolResultPreview;
}

// 【補足】shell.output はエージェントが実行したシェルの出力、user.shell.output は利用者が
// `!コマンド` などで直接実行したシェルの出力【推測】。stream で標準出力／標準エラーを区別する。
export interface DaemonUiShellOutputEvent extends DaemonUiEventBase {
  type: 'shell.output';
  text: string;
  stream?: 'stdout' | 'stderr';
}

export interface DaemonUiUserShellOutputEvent extends DaemonUiEventBase {
  type: 'user.shell.output';
  text: string;
  stream?: 'stdout' | 'stderr';
}

// 【補足】ツール実行の許可確認（permission request）で利用者に提示する選択肢 1 つ
// （例: 「今回だけ許可」「常に許可」「拒否」）。optionId を返答に使う。
export interface DaemonUiPermissionOption {
  optionId: string;
  label: string;
  description?: string;
  raw: unknown;
}

export interface DaemonUiPermissionRequestEvent extends DaemonUiEventBase {
  type: 'permission.request';
  requestId: string;
  sessionId?: string;
  title: string;
  options: DaemonUiPermissionOption[];
  toolCall?: unknown;
}

export interface DaemonUiPermissionResolvedEvent extends DaemonUiEventBase {
  type: 'permission.resolved';
  requestId: string;
  outcome: string;
  /**
   * A4: the client that cast the resolving vote (canonical name). On
   * `permission_resolved` the base `originatorClientId` carries the same
   * value for back-compat — but it means the *voter* here, vs the *prompt
   * originator* on `permission_request`; prefer `voterClientId` for clarity.
   * Absent for system-initiated resolutions (timer expiry / session-closed /
   * loopback voter with no clientId). The prompt originator remains available
   * by correlating with the matching `permission.request`.
   *
   * 日本語
   * A4: 許可確認を確定させる投票をしたクライアント（正式名）。`permission_resolved` では、後方互換の
   * ため基底の `originatorClientId` にも同じ値が入る。ただしここでは「投票者」の意味であり、
   * `permission_request` での「プロンプトの発信者」とは意味が違う。分かりやすさのため `voterClientId` を
   * 優先して使うこと。システムによる確定（タイマー切れ / セッション終了 / clientId を持たない
   * ループバック投票者）の場合は存在しない。プロンプトの発信者は、対応する `permission.request` と
   * 突き合わせれば引き続き分かる。
   * 【補足】複数のクライアント（Web UI と TUI など）が同じセッションを見ている場合、誰が許可／拒否したかを表示するのに使う。
   */
  voterClientId?: string;
}

export interface DaemonUiModelChangedEvent extends DaemonUiEventBase {
  type: 'model.changed';
  modelId: string;
}

/**
 * Why the normalizer produced a `debug` projection instead of a typed event.
 *
 * `unrecognized_*` means the daemon sent a frame this normalizer has no case
 * for — expected whenever the daemon runs ahead of the client, and the payload
 * is developer diagnostics rather than conversation content. `malformed_*`
 * means a frame the normalizer *does* know arrived with an unusable payload,
 * which signals an actual defect.
 *
 * Renderers should branch on this instead of pattern-matching the debug text:
 * client-dispatched debug events (e.g. Web Shell's model-switch summary) carry
 * no `debugReason` at all and must keep rendering.
 *
 * 日本語
 * normalizer が型付きイベントではなく `debug` 表示を生成した理由。
 *
 * `unrecognized_*` は、デーモンがこの normalizer に対応する処理のないフレームを送ってきたことを表す。
 * デーモンがクライアントより新しいバージョンで動いていれば当然起こることで、中身は会話内容ではなく
 * 開発者向けの診断情報である。`malformed_*` は、normalizer が「知っている」フレームなのに中身が
 * 使えない形で届いたことを表し、実際の不具合の兆候である。
 *
 * 描画側は debug テキストのパターン照合ではなく、この値で分岐すること。クライアント自身が発行する
 * debug イベント（例: Web Shell のモデル切り替え概要）は `debugReason` をまったく持たず、
 * 引き続き描画されなければならない。
 * 【補足】`as const` を付けた配列は要素が readonly のリテラル型になり、下の
 * `(typeof X)[number]` で「配列要素のユニオン型」（'unrecognized_event' | ...）を取り出せる。
 * 実行時にも配列として存在するので、値の検査（includes）と型の両方に使える。
 */
export const DAEMON_UI_DEBUG_REASONS = [
  'unrecognized_event',
  'unrecognized_session_update',
  'malformed_payload',
] as const;

export type DaemonUiDebugReason = (typeof DAEMON_UI_DEBUG_REASONS)[number];

/**
 * Debug reasons that classify forward-compatibility noise — frames this
 * normalizer has no case for. These diagnostics are routed to the bounded
 * `unrecognizedDiagnostics` sidechannel instead of `blocks[]`; `malformed_*`
 * diagnostics stay in the transcript because they signal an actual defect.
 *
 * A runtime const array (the package's established pattern for reason
 * unions, see `DAEMON_UI_DEBUG_REASONS`): type-only exports are erased by
 * esbuild, so a type-level subset gives the router nothing to test against,
 * and a third reason added only to the type would compile cleanly while
 * falling through to `appendStatusBlock` (#8823 review).
 *
 * 日本語
 * 前方互換性のノイズ — この normalizer に対応処理がないフレーム — に分類される debug 理由。
 * これらの診断情報は `blocks[]` ではなく、上限付きの `unrecognizedDiagnostics` 副経路（sidechannel）に
 * 送られる。`malformed_*` の診断は実際の不具合を示すので、トランスクリプトに残す。
 *
 * 実行時に存在する const 配列にしている（理由のユニオン型に対するこのパッケージの定番パターン。
 * `DAEMON_UI_DEBUG_REASONS` を参照）。型だけの export は esbuild で消されるので、型レベルの部分集合では
 * 振り分け処理が実行時に照合する対象が無くなる。また、型にだけ 3 つ目の理由を足すと、コンパイルは
 * 通るのに `appendStatusBlock` へ素通りしてしまう（#8823 のレビュー指摘）。
 * 【補足】`satisfies readonly DaemonUiDebugReason[]` は「この配列の要素はすべて DaemonUiDebugReason に
 * 含まれること」をコンパイル時に確認しつつ、変数の型はリテラルのまま保つ TypeScript 4.9 以降の構文。
 */
export const DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS = [
  'unrecognized_event',
  'unrecognized_session_update',
] as const satisfies readonly DaemonUiDebugReason[];

export type DaemonUnrecognizedDiagnosticReason =
  (typeof DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS)[number];

/**
 * Membership over the runtime reason array, exported so every routing guard
 * (reducer sidechannel here, provider flush/drop guard pair in Web Shell)
 * classifies against one source. A reason added to the array routes onto the
 * sidechannel everywhere without hand-editing each consumer (#8823 review).
 *
 * 日本語
 * 実行時の理由配列に含まれるかを判定する関数。すべての振り分けガード（ここの reducer の副経路、
 * Web Shell 側の provider の flush/drop ガードの組）が同じ情報源で分類できるよう export している。
 * 配列に理由を 1 つ足せば、各利用側を手で直さなくても、どこでも副経路に振り分けられる（#8823 のレビュー指摘）。
 * 【補足】戻り値型 `reason is ...` は型ガード。true の分岐では reason の型が絞り込まれる。
 * `as readonly string[]` は、リテラル型の配列に任意の string を渡して includes() するための型の広げ直し。
 */
export function isUnrecognizedDiagnosticReason(
  reason: DaemonUiDebugReason | string | undefined,
): reason is DaemonUnrecognizedDiagnosticReason {
  return (
    reason !== undefined &&
    (DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS as readonly string[]).includes(
      reason,
    )
  );
}

/**
 * One forward-compatibility diagnostic mirrored onto the transcript
 * sidechannel. Carries the normalizer classification, the correlation
 * fields `createBase` stamps onto every normalized projection, and the SSE
 * envelope coordinates a developer console needs — without ever entering
 * `blocks[]` (so it cannot finalize a streaming assistant/thought block or
 * consume the `maxBlocks` budget).
 *
 * 日本語
 * トランスクリプトの副経路に写し取られる、前方互換性に関する診断情報 1 件。normalizer の分類結果、
 * `createBase` が正規化済みの全イベントに刻印する相関用フィールド、開発者コンソールに必要な SSE 封筒の
 * 位置情報を持つ。ただし `blocks[]` には決して入らない（そのため、ストリーミング中のアシスタント／
 * 思考ブロックを確定させてしまうことも、`maxBlocks` の枠を消費することもない）。
 */
export interface DaemonUnrecognizedDiagnostic {
  debugReason: DaemonUnrecognizedDiagnosticReason;
  text: string;
  promptId?: string;
  sourceRecordIds?: readonly string[];
  branchRecordId?: string;
  originatorClientId?: string;
  eventId?: number;
  serverTimestamp?: number;
  /** Reducer receive time (`state.now` at dispatch). （reducer が受け取った時刻。dispatch 時点の `state.now`） */
  clientReceivedAt: number;
}

// 【補足】状態表示・デバッグ表示用のテキストイベント。トランスクリプトには status ブロックとして並ぶ。
export interface DaemonUiStatusEvent extends DaemonUiEventBase {
  type: 'status' | 'debug';
  text: string;
  source?: string;
  data?: unknown;
  /**
   * Set only on normalizer-produced `debug` events. Absent on `status` events
   * and on debug events dispatched by clients themselves.
   *
   * 日本語
   * normalizer が生成した `debug` イベントにだけ設定される。`status` イベントや、
   * クライアント自身が発行した debug イベントには存在しない。
   */
  debugReason?: DaemonUiDebugReason;
  /**
   * Client-dispatch opt-out: `false` inserts the status block without
   * finalizing the active assistant/thought block, so read-only command
   * output dispatched mid-turn does not split a streaming answer or orphan
   * its usage frames. Daemon-emitted events leave this unset.
   *
   * 日本語
   * クライアントが発行するときに使う「解除しない」指定。`false` にすると、アクティブな
   * アシスタント／思考ブロックを確定させずに status ブロックを挿入する。ターンの途中で発行した
   * 読み取り専用コマンドの出力が、ストリーミング中の回答を分断したり、その使用量フレームを
   * 行き場のない状態にしたりしないようにするため。デーモンが発行するイベントでは未設定のまま。
   */
  clearActiveText?: boolean;
}

/**
 * Loop-protection detail of a `loop_detected` turn error: the detector's
 * `loopType`, the `loopReason` when that type covers several causes, and the
 * tool-call count and limit of a `turn_tool_call_cap` stop.
 *
 * 日本語
 * `loop_detected`（ループ検出）によるターンエラーの、ループ防止機能の詳細。検出器の `loopType`、
 * その種類が複数の原因をまとめている場合の `loopReason`、`turn_tool_call_cap`（1 ターンのツール呼び出し
 * 上限）で止めた場合の呼び出し回数と上限値を持つ。
 * 【補足】LLM が同じツール呼び出しを延々と繰り返す暴走を検出して止める仕組みの結果を表示するため。
 */
export interface DaemonLoopStop {
  loopType?: string;
  loopReason?: string;
  toolCallCount?: number;
  toolCallLimit?: number;
}

// 【補足】エラーイベント。recoverable は「再試行などで続行できるか」、source: 'turn_error' は
// ターン（LLM 応答処理）中に発生したエラーであることを示す。
export interface DaemonUiErrorEvent extends DaemonUiEventBase {
  type: 'error';
  data?: unknown;
  text: string;
  recoverable?: boolean;
  code?: string;
  promptId?: string;
  source?: 'turn_error';
  /** Set on a `loop_detected` turn error that names its detector. （検出器名を伴う `loop_detected` のターンエラーで設定される） */
  loop?: DaemonLoopStop;
  /**
   * Closed-enum error category propagated from the daemon's typed-error
   * taxonomy. Lets renderers branch on `errorKind` for "retry auth" vs
   * "check file path" affordances instead of regex-matching `text`.
   * Undefined when the originating daemon event is not categorized.
   *
   * 日本語
   * デーモンの型付きエラー分類から伝わってくる、閉じた列挙型のエラー種別。描画側は `text` を
   * 正規表現で照合する代わりに `errorKind` で分岐し、「認証をやり直す」「ファイルパスを確認する」
   * といった操作の案内を出し分けられる。元のデーモンイベントが分類されていない場合は undefined。
   */
  errorKind?: DaemonErrorKind;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Session-meta events
 * ──────────────────────────────────────────────────────────────────────── */
// 日本語: セッションのメタ情報イベント
// 【補足】会話本文ではなく、セッションの名前・承認モード・利用可能コマンドなど「周辺情報」の変化を伝える。

export interface DaemonUiSessionMetadataChangedEvent extends DaemonUiEventBase {
  type: 'session.metadata.changed';
  sessionId: string;
  displayName?: string;
}

export interface DaemonUiSessionSourceChangedEvent extends DaemonUiEventBase {
  type: 'session.source.changed';
  sessionId: string;
  revision: number;
}

export interface DaemonUiSessionArtifactChangedEvent extends DaemonUiEventBase {
  type: 'session.artifact.changed';
  sessionId: string;
  change: DaemonSessionArtifactChange;
}

/** A launch reported back to `sessionId` started or settled. （`sessionId` に報告が返ってくる起動（サブセッションのタスク）が、開始または完了した） */
export interface DaemonUiSessionSubSessionTaskChangedEvent
  extends DaemonUiEventBase {
  type: 'session.sub_session_task.changed';
  sessionId: string;
}

// 【補足】承認モード（ツール実行時にどこまで自動で許可するか。例: default / auto-edit / yolo）の変更。
// persisted は設定ファイルに保存されたかどうか。
export interface DaemonUiSessionApprovalModeChangedEvent
  extends DaemonUiEventBase {
  type: 'session.approval_mode.changed';
  sessionId: string;
  previous: string;
  next: string;
  persisted: boolean;
}

/**
 * Slash-command availability snapshot for the session. Fires from the
 * daemon's `available_commands_update` session-update. Renderers use it
 * to refresh command completion menus (TUI / web command palette / IDE
 * quick pick).
 *
 * 日本語
 * セッションで使えるスラッシュコマンドの一覧のスナップショット。デーモンの
 * `available_commands_update` セッション更新から発行される。描画側はこれを使って
 * コマンド補完メニュー（TUI / Web のコマンドパレット / IDE のクイックピック）を更新する。
 */
export interface DaemonUiSessionAvailableCommandsEvent
  extends DaemonUiEventBase {
  type: 'session.available_commands';
  /** Total count exposed by the daemon; convenience for renderers. （デーモンが公開している総数。描画側の便宜のため） */
  count: number;
  /** Raw command objects from the daemon for downstream parsing. （後段で解析するための、デーモンから届いた生のコマンドオブジェクト） */
  commands: ReadonlyArray<Record<string, unknown>>;
}

// 【補足】SSE の再接続で、欲しいイベント（lastDeliveredId の次から）がデーモンのリングバッファーから
// 既に消えていた（earliestAvailableId より前）ことを知らせるイベント。差分では追いつけないので、
// UI はセッション状態を丸ごと取り直す（再同期）必要がある。
export interface DaemonUiStateResyncRequiredEvent extends DaemonUiEventBase {
  type: 'session.state_resync_required';
  reason: string;
  lastDeliveredId: number;
  earliestAvailableId: number;
}

/**
 * A prompt on the session was cancelled — emitted by the daemon when a
 * client calls the cancel route OR when a prompt's originator SSE
 * connection drops mid-flight. Lets multi-client UIs surface "cancelled"
 * as a first-class event instead of inferring it from the absence of
 * further assistant chunks.
 *
 * Semantic: "cancel requested", not "cancel confirmed" — the daemon
 * publishes this before the agent has necessarily wound down. The
 * reducer treats it like an `assistant.done(cancelled)` for the purpose
 * of clearing in-flight tool spinners. `originatorClientId` (on the
 * base) identifies the cancelling client.
 *
 * 日本語
 * セッション上のプロンプトがキャンセルされた。クライアントがキャンセル用ルートを呼んだとき、
 * またはプロンプトの発信元の SSE 接続が処理の途中で切れたときに、デーモンが発行する。
 * 複数クライアントの UI が、「アシスタントのチャンクがそれ以上来ない」ことから推測するのではなく、
 * 「キャンセルされた」を正式なイベントとして表示できるようにする。
 *
 * 意味は「キャンセル要求があった」であり「キャンセルが確定した」ではない — デーモンは、エージェントが
 * 実際に止まり終わる前にこれを発行することがある。reducer は実行中のツールのスピナーを消す目的では
 * これを `assistant.done(cancelled)` と同様に扱う。基底の `originatorClientId` がキャンセルした
 * クライアントを示す。
 */
export interface DaemonUiPromptCancelledEvent extends DaemonUiEventBase {
  type: 'prompt.cancelled';
  /** Execution time before explicit cancellation, excluding cleanup. （明示的にキャンセルされるまでの実行時間。後片付けの時間は含まない） */
  elapsedMs?: number;
  /**
   * Why the turn was cancelled. Absent for a user-initiated cancel;
   * `'forward_failed'` when the daemon synthesized the cancel because the
   * prompt forward rejected after the user echo was already published (the
   * bridge's C3 compensating broadcast). Lets the UI distinguish "peer
   * cancelled" from "the request failed to reach the agent".
   *
   * 日本語
   * ターンがキャンセルされた理由。利用者によるキャンセルなら存在しない。`'forward_failed'` は、
   * 利用者のエコーを既に配信した後でプロンプトの転送が失敗したため、デーモンがキャンセルを合成した場合
   * （ブリッジの C3 補償ブロードキャスト）。UI が「他のクライアントがキャンセルした」と「リクエストが
   * エージェントに届かなかった」を区別できるようにする。
   * 【補足】`(string & {})` は「任意の文字列も許すが、エディタの補完では 'forward_failed' を候補に出す」
   * ための TypeScript の定番テクニック。単に `| string` と書くとリテラル型が string に吸収されて補完が消える。
   */
  reason?: 'forward_failed' | (string & {});
}

/**
 * Daemon assist push: a follow-up suggestion the ACP child generated
 * after the last end_turn. Adapters render it as ghost-text in the
 * input placeholder. The suggestion is already post-filter
 * (`getFilterReason()===null`) and non-empty — the wire never
 * carries rejected suggestions. `promptId` correlates with the
 * just-completed turn, so consumers can suppress stale events that
 * race a fresh user prompt (typically by clearing local display
 * state on sendPrompt).
 *
 * 日本語
 * デーモンからの入力支援プッシュ: 直前の end_turn（ターン終了）の後に ACP 子プロセスが生成した
 * 次の入力の提案。アダプターはこれを入力欄のプレースホルダーにゴーストテキスト（薄い文字）として
 * 表示する。提案はフィルター通過済み（`getFilterReason()===null`）かつ空でない — 却下された提案が
 * 通信に乗ることはない。`promptId` は直前に完了したターンと対応するので、利用側は新しい利用者の
 * プロンプトと競合した古いイベントを抑止できる（通常は sendPrompt 時にローカルの表示状態を消す）。
 */
export interface DaemonUiFollowupSuggestionEvent extends DaemonUiEventBase {
  type: 'followup.suggestion';
  sessionId: string;
  suggestion: string;
  promptId: string;
}

/**
 * Sentinel signalling that the daemon has finished replaying buffered
 * events after a `Last-Event-ID` resume — consumers can drop a
 * catch-up indicator deterministically. Fires on both the clean-replay
 * and ring-evicted paths, and even when nothing was replayed
 * (`replayedCount === 0`).
 *
 * 日本語
 * `Last-Event-ID` による再開の後、デーモンがバッファー済みイベントの再送を終えたことを知らせる
 * 目印（sentinel）。利用側は「追いつき中」表示を確実に消せる。正常な再送の経路でも、リングから
 * 追い出された経路でも発行され、何も再送しなかった場合（`replayedCount === 0`）でも発行される。
 */
export interface DaemonUiReplayCompleteEvent extends DaemonUiEventBase {
  type: 'session.replay_complete';
  replayedCount: number;
  /** Highest event id delivered in the replay, when any frames replayed. （再送で配信した最大のイベント ID。1 件以上再送した場合のみ） */
  lastReplayedEventId?: number;
}

// 【補足】会話の巻き戻し（rewind）。targetTurnIndex 番目のターンまで履歴を戻したことを示し、
// replay には巻き戻し後の状態を再構築するためのイベント列が入る場合がある。
// DaemonUiSessionBranchedEvent は、既存セッションから新しいセッションへ会話を分岐（branch）したことを示す。
export interface DaemonUiSessionRewoundEvent extends DaemonUiEventBase {
  type: 'session.rewound';
  sessionId?: string;
  promptId: string;
  daemonPromptId?: string;
  targetTurnIndex: number;
  replay?: DaemonUiEvent[];
}

export interface DaemonUiSessionBranchedEvent extends DaemonUiEventBase {
  type: 'session.branched';
  sourceSessionId: string;
  newSessionId: string;
  displayName: string;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Workspace events (Wave 3-4)
 * ──────────────────────────────────────────────────────────────────────── */
// 日本語: ワークスペースのイベント（Wave 3-4 で追加）
// 【補足】特定のセッションではなく、ワークスペース（作業ディレクトリ）全体に関わる変化を伝える。
// 例: メモリーファイル（QWEN.md 等）の更新、エージェント定義の作成・削除、ツールの有効／無効、
// 設定変更、信頼（trust）状態の変更要求、MCP サーバーの起動数上限（budget）や再起動、拡張機能の変更。

export interface DaemonUiWorkspaceMemoryChangedEvent extends DaemonUiEventBase {
  type: 'workspace.memory.changed';
  scope: 'workspace' | 'global' | 'managed';
  filePath?: string;
  mode?: 'append' | 'replace';
  bytesWritten?: number;
  source?: string;
  taskId?: string;
  touchedScopes?: Array<'user' | 'project'>;
}

export interface DaemonUiWorkspaceAgentChangedEvent extends DaemonUiEventBase {
  type: 'workspace.agent.changed';
  change: 'created' | 'updated' | 'deleted';
  name: string;
  level: 'project' | 'user';
}

export interface DaemonUiWorkspaceToolToggledEvent extends DaemonUiEventBase {
  type: 'workspace.tool.toggled';
  toolName: string;
  enabled: boolean;
}

export interface DaemonUiWorkspaceSettingsChangedEvent
  extends DaemonUiEventBase {
  type: 'workspace.settings.changed';
  key: string;
  scope: string;
  value: unknown;
  mutation?: DaemonSkillToggleMutation;
}

export interface DaemonUiTrustChangeRequestedEvent extends DaemonUiEventBase {
  type: 'workspace.trust.change.requested';
  workspaceCwd: string;
  desiredState: 'trusted' | 'untrusted';
  reason?: string;
}

export interface DaemonUiWorkspaceInitializedEvent extends DaemonUiEventBase {
  type: 'workspace.initialized';
  path: string;
  action: 'created' | 'overwrote' | 'noop';
}

export interface DaemonUiGithubSetupCompletedEvent extends DaemonUiEventBase {
  type: 'workspace.github.setup.completed';
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: unknown[];
  gitignore: unknown;
  warnings: string[];
}

// 【補足】MCP サーバー（子プロセス）の同時起動数には上限（budget）がある。
// budget_warning は使用率が thresholdRatio を超えたときの警告（mode 'enforce' なら上限超過時に起動を拒否）、
// child_refused は上限のため起動を拒否したサーバーの一覧。reservedCount は起動中で枠を確保済みの数【推測】。
export interface DaemonUiMcpBudgetWarningEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.budget_warning';
  liveCount: number;
  reservedCount: number;
  budget: number;
  thresholdRatio: number;
  mode: 'warn' | 'enforce';
}

export interface DaemonUiMcpChildRefusedEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.child_refused';
  refusedServers: ReadonlyArray<{
    name: string;
    transport: string;
    reason: 'budget_exhausted';
  }>;
  budget: number;
  liveCount: number;
  reservedCount: number;
}

export interface DaemonUiMcpServerRestartedEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.server_restarted';
  serverName: string;
  durationMs: number;
}

export interface DaemonUiMcpServerRestartRefusedEvent
  extends DaemonUiEventBase {
  type: 'workspace.mcp.server_restart_refused';
  serverName: string;
  reason:
    | 'in_flight'
    | 'disabled'
    | 'budget_would_exceed'
    | 'authentication_required';
}

export interface DaemonUiMcpServerChangedEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.server_changed';
  serverName: string;
  action:
    | 'added'
    | 'removed'
    | 'approve'
    | 'enable'
    | 'disable'
    | 'authenticate'
    | 'clear-auth';
}

export interface DaemonUiExtensionsChangedEvent extends DaemonUiEventBase {
  type: 'workspace.extensions.changed';
  refreshed: number;
  failed: number;
  status?:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'failed';
  source?: string;
  name?: string;
  version?: string;
  error?: string;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Auth device-flow events (Wave 4 OAuth, RFC 8628)
 * ──────────────────────────────────────────────────────────────────────── */
// 日本語: 認証のデバイスフローイベント（Wave 4 の OAuth、RFC 8628）
// 【補足】デバイスフロー（Device Authorization Grant）の流れ:
// 1. started: 認可コードと URL が発行される（expiresAt までに利用者がブラウザで入力する）
// 2. throttled: ポーリングが速すぎるとサーバーに言われ、間隔を intervalMs に広げた
// 3. authorized（成功）/ failed（失敗）/ cancelled（中止）のいずれかで終了する

export interface DaemonUiAuthDeviceFlowStartedEvent extends DaemonUiEventBase {
  type: 'auth.device_flow.started';
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  expiresAt: number;
}

export interface DaemonUiAuthDeviceFlowThrottledEvent
  extends DaemonUiEventBase {
  type: 'auth.device_flow.throttled';
  deviceFlowId: string;
  intervalMs: number;
}

export interface DaemonUiAuthDeviceFlowAuthorizedEvent
  extends DaemonUiEventBase {
  type: 'auth.device_flow.authorized';
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  expiresAt?: number;
  accountAlias?: string;
}

export interface DaemonUiAuthDeviceFlowFailedEvent extends DaemonUiEventBase {
  type: 'auth.device_flow.failed';
  deviceFlowId: string;
  errorKind: DaemonAuthDeviceFlowSdkErrorKind;
  hint?: string;
}

export interface DaemonUiAuthDeviceFlowCancelledEvent
  extends DaemonUiEventBase {
  type: 'auth.device_flow.cancelled';
  deviceFlowId: string;
}

export type DaemonUiAuthDeviceFlowEvent =
  | DaemonUiAuthDeviceFlowStartedEvent
  | DaemonUiAuthDeviceFlowThrottledEvent
  | DaemonUiAuthDeviceFlowAuthorizedEvent
  | DaemonUiAuthDeviceFlowFailedEvent
  | DaemonUiAuthDeviceFlowCancelledEvent;

// 【補足】すべての UI イベントのユニオン型。normalizeDaemonEvent() の戻り値の要素型であり、
// reducer は `switch (event.type)` で分岐する。TypeScript は各 case で event の型を自動的に絞り込む。
export type DaemonUiEvent =
  // Chat-stream events
  // チャットストリームのイベント
  | DaemonUiTextEvent
  | DaemonUiUserImageEvent
  | DaemonUiUserFileEvent
  | DaemonUiUserResourceLinkEvent
  | DaemonUiUserShellCommandEvent
  | DaemonUiAssistantDoneEvent
  | DaemonUiAssistantUsageEvent
  | DaemonUiToolUpdateEvent
  | DaemonUiShellOutputEvent
  | DaemonUiUserShellOutputEvent
  | DaemonUiPermissionRequestEvent
  | DaemonUiPermissionResolvedEvent
  | DaemonUiModelChangedEvent
  | DaemonUiStatusEvent
  | DaemonUiErrorEvent
  // Session-meta events
  // セッションのメタ情報イベント
  | DaemonUiSessionMetadataChangedEvent
  | DaemonUiSessionArtifactChangedEvent
  | DaemonUiSessionSubSessionTaskChangedEvent
  | DaemonUiSessionSourceChangedEvent
  | DaemonUiSessionApprovalModeChangedEvent
  | DaemonUiSessionAvailableCommandsEvent
  | DaemonUiStateResyncRequiredEvent
  | DaemonUiReplayCompleteEvent
  | DaemonUiSessionRewoundEvent
  | DaemonUiSessionBranchedEvent
  // Prompt lifecycle (cross-client)
  // プロンプトのライフサイクル（複数クライアント間で共有）
  | DaemonUiPromptCancelledEvent
  // Daemon assist push (server-side ghost-text suggestion)
  // デーモンからの入力支援プッシュ（サーバー側で生成するゴーストテキストの提案）
  | DaemonUiFollowupSuggestionEvent
  // Workspace events
  // ワークスペースのイベント
  | DaemonUiWorkspaceMemoryChangedEvent
  | DaemonUiWorkspaceAgentChangedEvent
  | DaemonUiWorkspaceToolToggledEvent
  | DaemonUiWorkspaceSettingsChangedEvent
  | DaemonUiTrustChangeRequestedEvent
  | DaemonUiWorkspaceInitializedEvent
  | DaemonUiGithubSetupCompletedEvent
  | DaemonUiMcpBudgetWarningEvent
  | DaemonUiMcpChildRefusedEvent
  | DaemonUiMcpServerRestartedEvent
  | DaemonUiMcpServerRestartRefusedEvent
  | DaemonUiMcpServerChangedEvent
  | DaemonUiExtensionsChangedEvent
  // Auth device-flow events
  // 認証のデバイスフローイベント
  | DaemonUiAuthDeviceFlowEvent;

// 【補足】normalizer.ts の normalizeDaemonEvent() に渡すオプション。
export interface NormalizeDaemonEventOptions {
  /**
   * Client id returned by `DaemonSessionClient`. Used only for optional
   * optimistic-echo suppression; the raw stream remains unchanged.
   *
   * 日本語
   * `DaemonSessionClient` が返すクライアント ID。任意で行う「楽観的エコー」の抑止にだけ使い、
   * 生のストリーム自体は変更しない。
   */
  clientId?: string;
  /**
   * When a UI app already appended the user's own prompt optimistically,
   * suppress the matching `user_message_chunk` echo from the daemon.
   *
   * 日本語
   * UI アプリが利用者自身のプロンプトを既に楽観的に（サーバーの確認を待たずに）追加済みの場合、
   * デーモンから返ってくる対応する `user_message_chunk` のエコーを抑止する。
   * 【補足】抑止しないと、送信したメッセージが画面に 2 回表示されてしまう。
   */
  suppressOwnUserEcho?: boolean;
  /** Keep raw daemon event envelopes on each UI event for debug panels. （デバッグパネル用に、各 UI イベントへ元のデーモンイベントの封筒をそのまま残す） */
  includeRawEvent?: boolean;
}

// 【補足】ここからはトランスクリプト（表示用ブロック）側の型。
// Question 系は、LLM が利用者に選択肢付きの質問をするツール（ask_user_question）の表示用データ。
// TodoItem / TodoListPreview は、LLM が管理する作業計画（TODO リスト）の表示用データ。
export interface DaemonTranscriptQuestionOption {
  label: string;
  description?: string;
  raw: unknown;
}

export interface DaemonTranscriptQuestion {
  header?: string;
  question: string;
  options: DaemonTranscriptQuestionOption[];
  raw: unknown;
}

export interface DaemonTranscriptTodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'high' | 'medium' | 'low';
  blockedBy?: readonly string[];
}

export interface DaemonTodoListPreview {
  kind: 'todo_list';
  entries: readonly DaemonTranscriptTodoItem[];
  /** Legacy runtime-renderer summary; document/export uses typed entries. （旧来の実行時レンダラー向けの要約。ドキュメント出力／エクスポートでは型付きの entries を使う） */
  summary?: string;
  truncated?: boolean;
  planId?: string;
  revision?: number;
}

// 【補足】ツール呼び出しブロックの「プレビュー」。ツールの種類ごとに、画面に出すべき要点だけを
// 取り出した形（kind で判別するユニオン型）。toolPreview.ts がツール名・引数から組み立てる。
// 例: シェル実行 → command、ファイル編集 → file_diff、ファイル読み取り → file_read、
// Web 取得 → web_fetch、MCP ツール → mcp_invocation、検索 → search、
// サブエージェントへの委譲 → subagent_delegation、該当なし → generic。
export type DaemonToolPreview =
  | {
      kind: 'ask_user_question';
      questions: DaemonTranscriptQuestion[];
    }
  | {
      kind: 'command';
      command: string;
      cwd?: string;
    }
  | {
      kind: 'file_diff';
      path: string;
      oldText?: string;
      newText?: string;
      /**
       * Optional unified-diff text. When the daemon ships a pre-computed
       * patch, prefer rendering this over recomputing in the UI.
       *
       * 日本語
       * 任意の unified diff 形式のテキスト。デーモンが計算済みのパッチを送ってきた場合は、
       * UI で計算し直すよりこちらを描画することを優先する。
       */
      patch?: string;
    }
  | {
      kind: 'file_read';
      path: string;
      /**
       * Optional `[startLine, endLine]` 1-based inclusive range. Undefined
       * when the tool read the entire file.
       *
       * 日本語
       * 任意の `[開始行, 終了行]`（1 始まり、両端を含む）の範囲。ツールがファイル全体を読んだ場合は undefined。
       */
      range?: readonly [number, number];
    }
  | {
      kind: 'web_fetch';
      url: string;
      /** HTTP method (defaults to GET when daemon does not stamp it). （HTTP メソッド。デーモンが指定しなければ GET） */
      method?: string;
    }
  | {
      kind: 'mcp_invocation';
      serverId: string;
      toolName: string;
      /**
       * Trimmed argument summary. Full args remain on `rawInput`; this is
       * a short string for inline display.
       *
       * 日本語
       * 短く切り詰めた引数の要約。完全な引数は `rawInput` に残っており、これはインライン表示用の短い文字列。
       */
      argsSummary?: string;
    }
  | {
      kind: 'code_block';
      /** Programming language identifier for syntax highlighting (best-effort). （シンタックスハイライト用のプログラミング言語識別子。可能な範囲で設定） */
      language?: string;
      /** Code body. Renderers fence with triple-backtick markdown. （コード本体。描画側は Markdown のバッククォート 3 つで囲む） */
      code: string;
      /** Optional file path / origin label, e.g., `path/to/file.ts:42`. （任意のファイルパス／出どころラベル。例: `path/to/file.ts:42`） */
      origin?: string;
    }
  | {
      kind: 'search';
      /** Query string the tool sent. （ツールが送った検索文字列） */
      query: string;
      /** Match count from `resultCount` / `total` / `results.length`. （`resultCount` / `total` / `results.length` から得たヒット件数） */
      resultCount?: number;
      /** Up to 5 top result lines (paths, snippets). （上位最大 5 件の結果行（パスや抜粋）） */
      top?: readonly string[];
    }
  | {
      kind: 'tabular';
      /** Column headers. Empty array when daemon doesn't stamp columns. （列見出し。デーモンが列を指定しなければ空配列） */
      columns: readonly string[];
      /** Row values aligned with `columns`. Capped at 50 rows to bound payload. （`columns` に対応する行データ。ペイロードを抑えるため最大 50 行） */
      rows: ReadonlyArray<readonly string[]>;
      /** Total row count if rows are truncated; undefined when full. （行が切り詰められた場合の総行数。全行あれば undefined） */
      totalRows?: number;
    }
  | {
      kind: 'image_generation';
      /** Prompt that produced the image. （画像を生成したプロンプト） */
      prompt: string;
      /** Optional thumbnail / URL for inline preview. （インラインプレビュー用の任意のサムネイル／URL） */
      thumbnailUrl?: string;
      /** Optional model id (e.g., `dall-e-3`, `qwen-image`). （任意のモデル ID（例: `dall-e-3`、`qwen-image`）） */
      model?: string;
    }
  | {
      kind: 'subagent_delegation';
      /** Sub-agent name receiving the delegation. （委譲を受けるサブエージェントの名前） */
      agentName: string;
      /** Task description / prompt sent to the sub-agent. （サブエージェントに送るタスクの説明／プロンプト） */
      task: string;
      /** Optional parent delegation id for chained subagents. （サブエージェントが連鎖する場合の、親の委譲 ID（任意）） */
      parentDelegationId?: string;
    }
  | {
      kind: 'key_value';
      rows: Array<{ label: string; value: string }>;
    }
  | DaemonTodoListPreview
  | {
      kind: 'generic';
      summary?: string;
    };

// 【補足】ツールの「結果」側のプレビュー（DaemonToolPreview は「呼び出し内容」側）。
// shell_result はシェル実行結果（終了コードや出力）、question_answers は ask_user_question への回答。
export type DaemonToolResultPreview =
  | { kind: 'shell_result'; result: ShellResultDisplay }
  | DaemonTodoListPreview
  | {
      kind: 'question_answers';
      text: string;
      answers: Array<{ question: string; answer: string }>;
    }
  | {
      kind: 'text';
      text: string;
    }
  | {
      kind: 'generic';
      summary?: string;
    };

// 【補足】トランスクリプトに並ぶブロックの種類。UI はこの kind で描画方法を切り替える。
export type DaemonTranscriptBlockKind =
  | 'user'
  | 'assistant'
  | 'thought'
  | 'tool'
  | 'shell'
  | 'user_shell'
  | 'permission'
  | 'status'
  | 'error'
  | 'debug'
  | 'prompt_cancelled';

// 【補足】全ブロック共通のフィールド。id はトランスクリプト内で一意なブロック ID（React の key などに使う）。
export interface DaemonTranscriptBlockBase {
  id: string;
  kind: DaemonTranscriptBlockKind;
  /**
   * Daemon-monotonic SSE cursor. Primary ordering key — use this for
   * `blocks.sort((a, b) => (a.eventId ?? 0) - (b.eventId ?? 0))` instead
   * of `createdAt`, which is client-clock-based and unstable under
   * replay/reconnect (see PR-B time-schema notes).
   *
   * 日本語
   * デーモン内で単調増加する SSE カーソル。第一の並び順キー。並べ替えには `createdAt` ではなく
   * `blocks.sort((a, b) => (a.eventId ?? 0) - (b.eventId ?? 0))` のようにこちらを使うこと。
   * `createdAt` はクライアントの時計に基づくため、再送／再接続のときに不安定になる
   * （PR-B の時刻スキーマに関するメモを参照）。
   */
  eventId?: number;
  /**
   * Daemon-authoritative wall-clock timestamp captured when the block was
   * first observed. Mirrors the event's `serverTimestamp`. Undefined when
   * the daemon did not stamp the envelope (current state) or when the
   * block was created locally (e.g., `appendLocalUserTranscriptMessage`).
   *
   * **Prefer this** over `createdAt` for cross-client "X minutes ago"
   * display: clients viewing the same session see the same value.
   *
   * 日本語
   * ブロックを最初に観測したときに記録した、デーモンが正とする実時間のタイムスタンプ。イベントの
   * `serverTimestamp` をそのまま写す。デーモンが封筒に刻印しなかった場合（現状）や、ブロックがローカルで
   * 作られた場合（例: `appendLocalUserTranscriptMessage`）は undefined。
   *
   * 複数クライアントで「X 分前」を表示するときは `createdAt` より**こちらを優先**すること。
   * 同じセッションを見ているクライアント同士で同じ値になる。
   */
  serverTimestamp?: number;
  /** Ordered persisted ChatRecord identities that contributed to this block. （このブロックの元になった、永続化済み ChatRecord の ID を順序付きで並べたもの） */
  sourceRecordIds?: readonly string[];
  /** Stable projected segment identity when no daemon event cursor exists. （デーモンのイベントカーソルが無い場合に使う、安定したセグメント ID） */
  segmentId?: string;
  /** Admitted prompt identifier for content belonging to one turn. （1 ターン分の内容に付く、受け付け済みプロンプトの ID） */
  promptId?: string;
  backgroundTurn?: DaemonBackgroundTurn;
  /** Durable checkpoint UUID for branching from this Assistant response. （このアシスタント応答から会話を分岐させるための、永続的なチェックポイント UUID） */
  branchRecordId?: string;
  /**
   * Same as the previous `createdAt` semantics — client-local clock at the
   * moment the block was first observed. Renamed for clarity:
   * - `clientReceivedAt`: when **this** client saw the event (always set)
   * - `serverTimestamp`: when the daemon emitted it (may be unset)
   *
   * Backwards-compatible field `createdAt` is set equal to
   * `clientReceivedAt` at construction time. New code should use
   * `clientReceivedAt`.
   *
   * 日本語
   * 以前の `createdAt` と同じ意味 — ブロックを最初に観測した時点のクライアント側の時計。
   * 分かりやすさのために名前を変えた:
   * - `clientReceivedAt`: **この**クライアントがイベントを見た時刻（常に設定される）
   * - `serverTimestamp`: デーモンがイベントを発行した時刻（未設定のこともある）
   *
   * 後方互換用のフィールド `createdAt` には、生成時に `clientReceivedAt` と同じ値が入る。
   * 新しいコードでは `clientReceivedAt` を使うこと。
   */
  clientReceivedAt: number;
  /**
   * @deprecated Use `clientReceivedAt` instead. Preserved for backwards
   * compatibility with code written before PR-B. Always equals
   * `clientReceivedAt`.
   *
   * 日本語
   * 非推奨（deprecated）: 代わりに `clientReceivedAt` を使うこと。PR-B より前に書かれたコードとの
   * 後方互換のために残している。常に `clientReceivedAt` と同じ値。
   */
  createdAt: number;
  /** Client-local clock at the moment the block was last mutated. （ブロックが最後に変更された時点のクライアント側の時計） */
  updatedAt: number;
}

// 【補足】テキスト系ブロック（利用者の発言、アシスタントの回答、思考過程）。
// streaming が true の間は SSE の差分（delta）が届くたびに text に追記されていく。
// collapsed は思考ブロックなどを折りたたみ表示するかどうか。
export interface DaemonTextTranscriptBlock extends DaemonTranscriptBlockBase {
  kind: 'user' | 'assistant' | 'thought';
  text: string;
  /** Images attached to this user message (base64 data URIs). （この利用者メッセージに添付された画像（Base64 のデータ）） */
  images?: Array<{
    data: string;
    mimeType: string;
    /** Present when the image is a session attachment; keeps it re-fetchable. （画像がセッションの添付ファイルである場合に存在し、後から再取得できるようにする） */
    attachmentId?: string;
  }>;
  /** File attachments on this user message. （この利用者メッセージに添付されたファイル） */
  files?: Array<{
    name: string;
    mimeType: string;
    data?: Blob;
    text?: string;
    attachmentId?: string;
  }>;
  /** Original ACP resource links, with their URI and attachment metadata. （URI と添付メタデータを持つ、元の ACP リソースリンク） */
  resourceLinks?: DaemonResourceLink[];
  streaming?: boolean;
  collapsed?: boolean;
  /** Used by the reducer for per-subAgent block routing; renderers may use it for nesting. （reducer がサブエージェントごとにブロックを振り分けるのに使う。描画側は入れ子表示に使ってよい） */
  parentToolCallId?: string;
  /**
   * The agent associated with this block. This normally names the producer;
   * for an inter-agent message it names the recipient. Lets a renderer name
   * an agent by path without walking `parentToolCallId` chains.
   *
   * 日本語
   * このブロックに関係するエージェント。通常は送り手を指すが、エージェント間メッセージでは受け手を指す。
   * 描画側は `parentToolCallId` の連鎖をたどらなくても、パスでエージェント名を表示できる。
   */
  agent?: DaemonAgentIdentity;
  /** Raw ACP update metadata used by renderers for display-only routing. （描画側が表示上の振り分けだけに使う、ACP 更新の生のメタデータ） */
  meta?: DaemonTextDeltaMeta;
  /**
   * Token usage folded onto this assistant block by the reducer from the
   * round's `assistant.usage` event(s). Summed across a turn's assistant blocks
   * for a per-turn total. Assistant blocks only; absent until a usage frame
   * lands (and on sessions whose agent predates usage stamping).
   *
   * 日本語
   * ラウンドの `assistant.usage` イベントから reducer がこのアシスタントブロックに積み上げたトークン使用量。
   * ターン内のアシスタントブロックを合計すればターンごとの合計になる。アシスタントブロックのみ。
   * 使用量フレームが届くまで（および、エージェントが使用量の刻印に対応する前のセッションでは）存在しない。
   */
  usage?: DaemonTurnUsage;
}

// 【補足】ツール呼び出し 1 回分のブロック。同じ toolCallId の tool.update イベントが届くたびに更新される。
// preview は呼び出し内容の要点、resultPreview は結果の要点（いずれも toolPreview.ts が作る）。
export interface DaemonToolTranscriptBlock extends DaemonTranscriptBlockBase {
  subagentSessionReady?: boolean;
  kind: 'tool';
  toolCallId: string;
  title: string;
  status: string;
  toolName?: string;
  /** Server-measured call timing; absent in older recordings. （サーバーが計測した呼び出し時間。古い記録には無い） */
  startedAt?: number;
  durationMs?: number;
  toolKind?: string;
  preview: DaemonToolPreview;
  /** Typed, redacted result data for explicit document/export projection. （ドキュメント出力／エクスポートで明示的に使う、型付き・機密マスク済みの結果データ） */
  resultPreview?: DaemonToolResultPreview;
  /** Safe presentation signal that this tool continues as a background task. （このツールがバックグラウンドタスクとして継続することを示す、安全に表示できる合図） */
  background?: boolean;
  content?: unknown;
  locations?: unknown;
  details?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  /**
   * When this tool call was invoked by a sub-agent delegation, the
   * `toolCallId` of the parent agent's `Task`-equivalent tool call.
   * Renderers can group / nest sub-agent activity under their parent
   * block.
   *
   * Mirrors `DaemonUiToolUpdateEvent.parentToolCallId`. Resolved from
   * `tool_call._meta.parentToolCallId` (see `SubAgentTracker` in core).
   *
   * 日本語
   * このツール呼び出しがサブエージェントへの委譲中に呼ばれた場合の、親エージェント側の
   * `Task` 相当ツール呼び出しの `toolCallId`。描画側はサブエージェントの活動を親ブロックの下に
   * まとめたり入れ子にしたりできる。
   *
   * `DaemonUiToolUpdateEvent.parentToolCallId` と同じ値。`tool_call._meta.parentToolCallId` から
   * 解決する（core の `SubAgentTracker` を参照）。
   */
  parentToolCallId?: string;
  /**
   * Sub-agent type label (e.g. `'code-reviewer'`). Present iff this
   * block came from a sub-agent delegation.
   *
   * 日本語
   * サブエージェントの種類ラベル（例: `'code-reviewer'`）。このブロックがサブエージェントへの委譲から
   * 来た場合に限り存在する（iff = 必要十分条件）。
   */
  subagentType?: string;
  /**
   * The agent that produced this block, when it was not the session's root
   * agent. Carried through from the event so renderers can attribute a block
   * by path without walking `parentToolCallId` chains.
   *
   * 日本語
   * このブロックを生成したエージェント（セッションのルートエージェント以外の場合）。イベントから
   * そのまま引き継ぐので、描画側は `parentToolCallId` の連鎖をたどらずにパスでブロックの出どころを示せる。
   */
  agent?: DaemonAgentIdentity;
  /**
   * `id` of the parent transcript block, populated by the reducer when
   * `parentToolCallId` matches a block already in state. Renderers can
   * walk this for visual nesting without re-correlating IDs.
   *
   * 日本語
   * 親のトランスクリプトブロックの `id`。`parentToolCallId` が既に状態内にあるブロックと一致したときに
   * reducer が設定する。描画側は ID を突き合わせ直さなくても、これをたどって入れ子表示できる。
   */
  parentBlockId?: string;
}

export interface DaemonShellTranscriptBlock extends DaemonTranscriptBlockBase {
  kind: 'shell';
  text: string;
  stream?: 'stdout' | 'stderr';
}

export interface DaemonUserShellTranscriptBlock
  extends DaemonTranscriptBlockBase {
  kind: 'user_shell';
  text: string;
  command: string;
  cwd?: string;
  stream?: 'stdout' | 'stderr';
}

// 【補足】ツール実行の許可確認ブロック。利用者が選択肢を選ぶと resolved に結果（optionId 等）が入る。
export interface DaemonPermissionTranscriptBlock
  extends DaemonTranscriptBlockBase {
  kind: 'permission';
  requestId: string;
  sessionId?: string;
  title: string;
  options: DaemonUiPermissionOption[];
  toolCall?: unknown;
  preview: DaemonToolPreview;
  /** Safe tool identity retained after the raw tool call is removed. （生のツール呼び出しデータを取り除いた後も残す、安全なツール識別情報） */
  toolCallId?: string;
  toolName?: string;
  toolKind?: string;
  resolved?: string;
}

export interface DaemonStatusTranscriptBlock extends DaemonTranscriptBlockBase {
  kind: 'status' | 'error' | 'debug';
  text: string;
  code?: string;
  promptId?: string;
  errorKind?: DaemonErrorKind;
  /** Mirrors `DaemonUiErrorEvent.loop`; only set on `error` blocks. （`DaemonUiErrorEvent.loop` を写したもの。`error` ブロックでのみ設定） */
  loop?: DaemonLoopStop;
  source?: string;
  data?: unknown;
  /** Mirrors `DaemonUiStatusEvent.debugReason`; only set on `debug` blocks. （`DaemonUiStatusEvent.debugReason` を写したもの。`debug` ブロックでのみ設定） */
  debugReason?: DaemonUiDebugReason;
}

export interface DaemonPromptCancelledTranscriptBlock
  extends DaemonTranscriptBlockBase {
  kind: 'prompt_cancelled';
  reason?: string;
  elapsedMs?: number;
}

// 【補足】トランスクリプトのブロック全種類のユニオン型。描画側は `switch (block.kind)` で分岐する。
export type DaemonTranscriptBlock =
  | DaemonTextTranscriptBlock
  | DaemonToolTranscriptBlock
  | DaemonShellTranscriptBlock
  | DaemonUserShellTranscriptBlock
  | DaemonPermissionTranscriptBlock
  | DaemonStatusTranscriptBlock
  | DaemonPromptCancelledTranscriptBlock;

/**
 * PR-E sidechannel state — workspace / session state mirror that tracks
 * non-chat events without polluting the chat-stream `blocks[]`.
 *
 * 日本語
 * PR-E で導入した副経路（sidechannel）の状態 — チャット以外のイベントを追跡するワークスペース／
 * セッション状態の写しで、チャットストリームの `blocks[]` を汚さないようにするもの。
 * 【補足】「今どのツールが実行中か」「承認モード」「再同期待ちか」など、会話の行としては表示しないが
 * UI のヘッダーや入力欄で使う情報をここに置く。
 */
export interface DaemonTranscriptSidechannelState {
  /**
   * `toolCallId` of the tool currently in `running` / `in_progress` /
   * `pending`. Updated by the reducer when a `tool.update` event arrives;
   * cleared when the tool terminates. Used by UI to show a "正在运行 X tool"
   * status header without scanning `blocks[]`.
   *
   * 日本語
   * 現在 `running` / `in_progress` / `pending` 状態にあるツールの `toolCallId`。`tool.update` イベントが
   * 届くと reducer が更新し、ツールが終了するとクリアする。UI が `blocks[]` を走査せずに
   * 「正在运行 X tool」（中国語で「X ツールを実行中」）という状態見出しを表示するのに使う。
   */
  currentToolCallId?: string;
  /**
   * Approval mode for the current session, mirrored from
   * `session.approval_mode.changed` events. Renderers use this to badge
   * the input area ("plan" / "default" / "auto-edit" / "yolo").
   *
   * 日本語
   * 現在のセッションの承認モード。`session.approval_mode.changed` イベントから写し取る。
   * 描画側はこれを使って入力欄にバッジ（"plan" / "default" / "auto-edit" / "yolo"）を付ける。
   */
  approvalMode?: string;
  /**
   * Per-tool progress map, keyed by `toolCallId`. Populated by future
   * `tool.progress` events (daemon-side emission pending — the SDK is
   * ready to consume the field shape today).
   *
   * 日本語
   * ツールごとの進捗マップ（キーは `toolCallId`）。将来の `tool.progress` イベントで埋められる
   * （デーモン側の発行は未実装 — SDK 側は今の時点でこの形を受け取れるよう準備済み）。
   */
  toolProgress: Record<string, { ratio?: number; step?: string }>;
  /** True after daemon reports missed SSE events and before state is reloaded. （デーモンが SSE イベントの取りこぼしを報告してから、状態を読み直すまでの間 true） */
  awaitingResync: boolean;
  /** Count of resync-required frames observed by this transcript store. （このトランスクリプトストアが観測した再同期要求フレームの数） */
  resyncRequiredCount: number;
  /** Most recent daemon resync gap payload. （デーモンが直近に報告した、再同期が必要な欠落範囲の情報） */
  lastResyncRequired?: {
    reason: string;
    lastDeliveredId: number;
    earliestAvailableId: number;
  };
  /**
   * Daemon assist push: most recent `followup.suggestion` observed.
   * Adapters render the `suggestion` as ghost-text in the input
   * placeholder. `promptId` correlates with the turn that produced it
   * so consumers can correlate / suppress stale suggestions after a
   * fresh user prompt. Undefined until the daemon emits one for this
   * session. Self-invalidated by consumers on sendPrompt (no wire
   * round-trip).
   *
   * 日本語
   * デーモンからの入力支援プッシュ: 直近に観測した `followup.suggestion`。アダプターは `suggestion` を
   * 入力欄のプレースホルダーにゴーストテキストとして表示する。`promptId` はそれを生成したターンと
   * 対応するので、利用側は新しいプロンプトの後で古い提案を判別・抑止できる。デーモンがこのセッションで
   * 提案を発行するまでは undefined。利用側が sendPrompt 時に自分で無効化する（通信の往復は不要）。
   */
  lastFollowupSuggestion?: {
    suggestion: string;
    promptId: string;
  };
  /**
   * Bounded sidechannel for forward-compatibility diagnostics
   * (`unrecognized_event` / `unrecognized_session_update`). These never
   * enter `blocks[]`, so they cannot finalize a streaming assistant/thought
   * block (orphaning a subsequent `assistant.usage` frame) and cannot
   * consume the `maxBlocks` budget that real conversation content relies
   * on. Newest entries are kept; the array is capped at
   * `UNRECOGNIZED_DIAGNOSTICS_LIMIT`.
   *
   * 日本語
   * 前方互換性に関する診断情報（`unrecognized_event` / `unrecognized_session_update`）用の上限付き副経路。
   * これらは `blocks[]` に決して入らないので、ストリーミング中のアシスタント／思考ブロックを確定させて
   * しまう（後続の `assistant.usage` フレームを行き場のない状態にする）ことも、実際の会話内容が頼りに
   * している `maxBlocks` の枠を消費することもない。新しいものから保持し、配列の長さは
   * `UNRECOGNIZED_DIAGNOSTICS_LIMIT`（transcript.ts で 50）が上限。
   */
  unrecognizedDiagnostics: readonly DaemonUnrecognizedDiagnostic[];
  // 【補足】利用者が直接実行したシェルコマンドを、出力（user.shell.output）が届くまで一時的に覚えておく欄【推測】。
  pendingUserShellCommand?: {
    command: string;
    cwd?: string;
  };
}

// 【補足】トランスクリプトの状態全体。transcript.ts の reducer が「前の状態 + イベント → 次の状態」を
// 計算する（React / Redux と同じ不変データの考え方で、状態オブジェクトを直接書き換えずに新しく作る）。
// active*BlockId は「いま追記中のブロック」、*ByParent はサブエージェント（親ツール呼び出し ID）ごとの追記先、
// blockIndexById / toolBlockByCallId / permissionBlockByRequestId は ID から素早くブロックを引く索引。
// maxBlocks / maxRetainedBytes を超えると古いブロックから捨てる（長時間セッションでのメモリ肥大の防止）。
export interface DaemonTranscriptState
  extends DaemonTranscriptSidechannelState {
  // wenshao R5 (deepseek-v4-pro): `blocks` is frozen at the dispatch
  // boundary in `reduceDaemonTranscriptEvents` (defense against
  // consumer in-place mutation poisoning the shared snapshot under
  // lazy COW). Match the runtime contract at the type level so
  // consumers get a compile-time error for `state.blocks.sort()` /
  // `.push()` instead of a runtime `TypeError`. Internal reducer
  // mutation goes through the ownership helpers which cast away readonly after
  // copying — the only place that's allowed. The block index follows the same
  // COW contract.
  //
  // 日本語
  // wenshao R5（deepseek-v4-pro）のレビュー: `blocks` は `reduceDaemonTranscriptEvents` の dispatch の
  // 境界で凍結（freeze）される（遅延コピーオンライト（lazy COW）の下で、利用側がその場で書き換えて
  // 共有スナップショットを汚染するのを防ぐため）。型レベルでも実行時の約束に合わせることで、利用側が
  // `state.blocks.sort()` / `.push()` を書くと実行時の `TypeError` ではなくコンパイルエラーになる。
  // reducer 内部での変更は、コピーした後に readonly を外す所有権ヘルパー経由で行う — それが許される
  // 唯一の場所である。ブロック索引も同じ COW の約束に従う。
  // 【補足】COW（Copy-On-Write）= 変更が必要になった時点で初めてコピーを作る手法。
  blocks: readonly DaemonTranscriptBlock[];
  lastEventId?: number;
  activeUserBlockId?: string;
  activeAssistantBlockId?: string;
  activeThoughtBlockId?: string;
  activeAssistantBlockByParent: Record<string, string>;
  activeThoughtBlockByParent: Record<string, string>;
  blockIndexById: Readonly<Record<string, number>>;
  toolBlockByCallId: Record<string, string>;
  /**
   * Late tool name keyed by call id, for lifecycle frames that arrive before
   * the block they name (mid-run attach). The create path consumes its entry;
   * the oldest entry is evicted past `MAX_PENDING_TOOL_NAMES`. #16301
   *
   * 日本語
   * 呼び出し ID をキーにした、遅れて判明したツール名。名前を付ける対象のブロックより先に届いた
   * ライフサイクルフレーム（実行途中からの接続時）のためのもの。ブロック生成処理がそのエントリーを消費し、
   * `MAX_PENDING_TOOL_NAMES` を超えると最も古いエントリーから追い出す。#16301
   */
  pendingToolNameByCallId: Record<string, string>;
  trimmedToolNotificationByCallId: Record<string, true>;
  permissionBlockByRequestId: Record<string, string>;
  nextOrdinal: number;
  now: number;
  maxBlocks: number;
  retainSubagentBlocks: boolean;
  /**
   * Running estimate (bytes) of what `blocks` retains. Blocks carry raw tool
   * payloads, so a block-count cap alone is not a memory ceiling; trimming
   * also evicts until the estimate is back under `maxRetainedBytes`.
   *
   * 日本語
   * `blocks` が保持しているデータ量の推定値（バイト）を随時更新したもの。ブロックは生のツール
   * ペイロードを抱えているので、ブロック数の上限だけではメモリの上限にならない。切り詰め処理は、
   * 推定値が `maxRetainedBytes` を下回るまで追い出しも続ける。
   */
  retainedBytes: number;
  maxRetainedBytes: number;
}

// 【補足】reducer（createDaemonTranscriptState 等）に渡すオプション。onTruncation は古いブロックを
// 捨てたときに呼ばれるコールバックで、Web UI が「さらに古い履歴を読み込む」ページングを調整するのに使う。
export interface DaemonTranscriptReducerOptions {
  maxBlocks?: number;
  maxRetainedBytes?: number;
  now?: number;
  retainSubagentBlocks?: boolean;
  onTruncation?: (detail: DaemonTranscriptTruncationDetail) => void;
}

export interface DaemonTranscriptBlockChangeSummary {
  /** Opaque identity of the transcript store that produced this summary. （この要約を作ったトランスクリプトストアを表す、中身を見ない前提の識別子） */
  source: object;
  /** Monotonic version of the store's block projection state. （ストアのブロック状態の、単調増加するバージョン番号） */
  revision: number;
  /**
   * The latest revision that was not a pure append to one streaming tail
   * block. For summaries from the same source, equal values therefore prove
   * that every intervening revision was such an append. Passive Mod log lines
   * can follow the streaming block without ending it.
   *
   * 日本語
   * ストリーミング中の末尾ブロック 1 つへの純粋な追記「ではなかった」直近のリビジョン。同じ source から
   * 来た要約同士でこの値が等しければ、その間のリビジョンはすべてそうした追記だったことが証明できる。
   * Mod の受動的なログ行は、ストリーミング中のブロックを終わらせずにその後ろに続けられる。
   * 【補足】描画側が「末尾ブロックの文字列だけ更新すればよいか、全体を再描画すべきか」を安く判定するための値。
   */
  tailAppendBarrierRevision: number;
  /** The streaming tail block changed at this revision, when eligible. （条件を満たす場合、このリビジョンで変化したストリーミング中の末尾ブロック） */
  tailBlockId?: string;
}

// 【補足】ブロックやテキストを切り詰めたときに onTruncation へ渡される詳細。
// kind 'blocks' はブロック単位の追い出し、'text' は 1 ブロック内のテキストの切り詰め。
export interface DaemonTranscriptTruncationDetail {
  kind: 'blocks' | 'text';
  blockId?: string;
  sourceRecordIds?: readonly string[];
  /**
   * Set for `kind: 'blocks'`: the oldest recordId still retained after the
   * eviction, from the oldest retained block that carries one. Undefined when
   * no retained block carries a recordId. Lets consumers reconcile exclusive
   * pagination anchors with retention trimming.
   *
   * 日本語
   * `kind: 'blocks'` のときに設定される: 追い出し後もまだ保持されている最も古い recordId
   * （recordId を持つ保持中ブロックのうち最も古いものから取る）。recordId を持つブロックが残っていなければ
   * undefined。利用側が、排他的なページング基点（anchor）と保持上限による切り詰めとの整合を取れるようにする。
   */
  oldestRetainedRecordId?: string;
  /**
   * Set for `kind: 'blocks'`: whether the eviction removed blocks from the
   * OLDEST end of the record-bearing history. True when retention trims the
   * history prefix, false for Mod-log-only eviction or a tail-only rewind.
   * Replay replacement can also change the oldest retained anchor.
   * Consumers should only re-anchor pagination when this is true.
   *
   * 日本語
   * `kind: 'blocks'` のときに設定される: 追い出しによって、レコードを持つ履歴の「最も古い側」から
   * ブロックが取り除かれたかどうか。保持上限で履歴の先頭を削った場合は true、Mod ログだけの追い出しや
   * 末尾だけの巻き戻しでは false。再送による置き換えでも、保持中の最古の基点は変わり得る。
   * 利用側は、これが true のときだけページングの基点を付け直すこと。
   */
  evictedOldest?: boolean;
  /** True when an authoritative rewind installs a replacement replay. （正式な巻き戻しによって、置き換え用の再送データが設定されたとき true） */
  replacedReplay?: boolean;
  /**
   * Set for `kind: 'blocks'`: the post-trim window occupancy. Lets consumers
   * decide whether a previously rejected history page would now be admitted,
   * without reading a snapshot that may lag the in-flight dispatch.
   *
   * 日本語
   * `kind: 'blocks'` のときに設定される: 切り詰め後の保持枠の使用状況。処理中の dispatch より遅れている
   * かもしれないスナップショットを読まなくても、以前は受け入れを断った履歴ページが今なら入るかどうかを
   * 利用側が判断できる。
   */
  blockCount?: number;
  retainedBytes?: number;
  maxBlocks?: number;
  maxRetainedBytes?: number;
}

// 【補足】トランスクリプトの状態を保持するストア（store.ts の実装が返すオブジェクトの型）。
// React の useSyncExternalStore と組み合わせやすい形になっている:
// - getSnapshot(): 現在の状態（不変オブジェクト）を返す
// - subscribe(listener): 状態が変わったら listener を呼ぶ。戻り値の関数を呼ぶと購読解除
// - dispatch(event): UI イベントを 1 件または複数件流し込み、reducer で状態を更新する
// - appendLocalUserMessage(): 送信直後に利用者のメッセージを楽観的に表示する
// - reset(seed): 状態を初期化する（seed で一部の初期値を指定可能。Partial<T> は全プロパティを任意にした型）
export interface DaemonTranscriptStore {
  getSnapshot(): DaemonTranscriptState;
  getBlockChangeSummary?(): DaemonTranscriptBlockChangeSummary;
  subscribe(listener: () => void): () => void;
  dispatch(event: DaemonUiEvent | DaemonUiEvent[]): void;
  appendLocalUserMessage(
    text: string,
    images?: Array<{ data: string; mimeType: string }>,
    meta?: DaemonTextDeltaMeta,
    files?: Array<{
      name: string;
      mimeType: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
    }>,
  ): void;
  reset(seed?: Partial<DaemonTranscriptState>): void;
  /**
   * Clear the `awaitingResync` latch that gets set when the daemon emits
   * `session.state_resync_required`.
   *
   * **Recovery flow (call BEFORE the new SSE stream starts):**
   * 1. Receive `session.state_resync_required` event → latch sets
   * 2. Call `clearAwaitingResync()` (keep blocks) OR `reset()` (clean slate)
   * 3. Re-subscribe to SSE (optionally with `Last-Event-ID: 0` for replay)
   *
   * (R6 review caught a flow bug — the earlier JSDoc said "after replay
   * drains" but while the latch is set every replay event is dropped.
   * Clear FIRST, then stream events.)
   *
   * 日本語
   * デーモンが `session.state_resync_required` を発行したときに立つ `awaitingResync` のラッチ（フラグ）を
   * 解除する。
   *
   * **復旧の手順（新しい SSE ストリームを開始する「前」に呼ぶこと）:**
   * 1. `session.state_resync_required` イベントを受け取る → ラッチが立つ
   * 2. `clearAwaitingResync()`（ブロックは残す）または `reset()`（白紙に戻す）を呼ぶ
   * 3. SSE に再購読する（必要なら再送のために `Last-Event-ID: 0` を付ける）
   *
   * （R6 のレビューで手順の不具合が見つかった — 以前の JSDoc は「再送を流し終えてから」と書いていたが、
   * ラッチが立っている間は再送イベントがすべて捨てられる。先に解除し、それからイベントを流すこと。）
   */
  clearAwaitingResync(): void;
  /**
   * Clear `lastFollowupSuggestion` from sidechannel state. Adapters call
   * this on sendPrompt so the prior turn's ghost-text suggestion stops
   * rendering immediately (no wire round-trip — server-side
   * invalidation would waste a ring slot per prompt). Idempotent: no-op
   * when no suggestion is set.
   *
   * 日本語
   * 副経路の状態から `lastFollowupSuggestion` を消す。アダプターは sendPrompt のときにこれを呼び、
   * 前のターンのゴーストテキストの提案をすぐに表示しないようにする（通信の往復はしない — サーバー側で
   * 無効化するとプロンプトごとにリングの枠を 1 つ無駄にするため）。冪等（idempotent）: 提案が無ければ何もしない。
   */
  clearFollowupSuggestion(): void;
}

// 【補足】UI から 1 セッションに対して行う操作の最小セット（プロンプト送信、キャンセル、モデル変更、
// 許可確認への回答）。DaemonSessionClient などをこの形に合わせて UI 部品に渡す想定【推測】。
export interface DaemonUiSessionActions {
  sendPrompt(text: string): Promise<unknown>;
  cancel(): Promise<void>;
  setModel(modelId: string): Promise<unknown>;
  respondToPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean>;
}
