/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * セッションを中心とした複数エージェント協働の共通仕様です。
 * 通常のチャットセッション一つが一つの会話です。会話内でユーザーやほかのエージェントが、ワークスペースのエージェントを @ でメンションします。各エージェントはチャットセッションとエージェントの組で決まる自身のネイティブセッションで一ターン実行します。非表示の Qwen ACP セッション、Claude Code セッション、Codex スレッドのいずれかです。応答は同じチャットセッションへ、発行元を明示したメッセージとして書き戻します。この協働の仕組み自体には、会話内のスレッド、チケット、状態、サブタスクはありません。
 * 責務の分担は docs/plans/2026-10-05-session-multi-agent-redesign.md を参照してください。デーモンの起動管理（cli/serve/session-agents）は待ち行列、要求の統合、進捗、状態、承認、リース、アダプターを担当します。ACP の子プロセス（cli/acp-integration の Session）は qwen/control/session/external_record の拡張メソッドで永続記録とモデル履歴を管理します。acp-bridge の transcript-replay は再読み込み、/resume、エクスポートで同じ方式を使って記録を変換します。
 * web-shell から core を読み込めないので、ブラウザーが読む通信上の型 QwenAgentMessageMeta と SessionAgentRunFrame は packages/sdk-typescript/src/daemon/session-agents.ts にも定義します。両方を同期させてください。
 * @fileoverview Shared contract for session-centric multi-agent collaboration.
 *
 * The model: an ordinary chat session is the conversation. The user (and other
 * agents) @-mention workspace agents inside it; each mentioned agent runs one
 * turn in its OWN native session (a hidden Qwen ACP session, a Claude Code
 * session, or a Codex thread), keyed by (chat session, agent), and its reply is
 * written back into the same chat session as an authored message. There are no
 * threads, tickets, statuses or sub-tasks.
 *
 * Layer ownership (see docs/plans/2026-10-05-session-multi-agent-redesign.md):
 * - daemon orchestrator (cli/serve/session-agents): queueing, coalescing, live
 *   progress, status, approvals, leases, adapters;
 * - ACP child (cli/acp-integration Session): durable record + model history,
 *   via the `qwen/control/session/external_record` ext method;
 * - transcript-replay (acp-bridge): projects the records for reload, /resume
 *   and export, so the three restore paths share one projection.
 *
 * Cross-package copies: web-shell cannot import core, so the wire shapes the
 * browser reads (`QwenAgentMessageMeta`, `SessionAgentRunFrame`) are mirrored
 * in `packages/sdk-typescript/src/daemon/session-agents.ts`. Keep both in
 * sync.
 */

/** Programs an agent can run with. Mirrors `AgentProgram` in workspace-agents/types.ts. （エージェントを実行できるプログラムです。workspace-agents/types.ts の AgentProgram と対応します。） */
export type SessionAgentProgram = 'qwen' | 'claude' | 'codex';

/* ------------------------------------------------------------------------ */
/* Records: written by the ACP child, projected by transcript-replay.        （ACP の子プロセスが記録を書き、transcript-replay が表示用に変換します。） */
/* ------------------------------------------------------------------------ */

/**
 * `ChatRecord.subtype` values introduced by this feature.
 *
 * - `agent_mention`: a user message that @-mentions agents. It is recorded as a
 *   user message (so it shows up and the main model sees it next turn) but it
 *   does NOT start a main-model turn — the mentioned agents answer instead.
 * - `agent_message`: one agent's finished reply (or its failure), authored.
 *
 * Both are `type: 'user'` records so the main model reads them as input rather
 * than as its own words. Every subtype allow/deny list that classifies user
 * records (turn boundaries, title, recovery trim, export) must handle both.
 *
 * 日本語
 * この機能が使う ChatRecord.subtype の値です。
 * agent_mention はエージェントを @ で指名するユーザーメッセージです。ユーザーメッセージとして記録するので画面に表示され、次のターンでメインのモデルも読みます。このメッセージ自体はメインのモデルのターンを始めず、メンションされたエージェントが応答します。agent_message は発行元を明示した各エージェントの最終応答、または失敗です。
 * 両方とも type: 'user' の記録です。メインのモデルが自分の発言ではなく入力として読むためです。ユーザー記録を分類するターン境界、タイトル、復旧時の切り詰め、エクスポートの各許可・拒否リストは両方の種類を扱う必要があります。
 */
export const AGENT_MENTION_SUBTYPE = 'agent_mention' as const;
export const AGENT_MESSAGE_SUBTYPE = 'agent_message' as const;

export type SessionAgentRunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'offline';

export type SessionAgentTerminalStatus = Extract<
  SessionAgentRunStatus,
  'completed' | 'failed' | 'cancelled' | 'offline'
>;

export interface SessionAgentStep {
  /** Stable id within the run (tool call id when the program has one). （実行内で変わらない ID です。プログラムにツール呼び出し ID があれば、その値を使います。） */
  id: string;
  title: string;
  status: 'running' | 'completed' | 'failed';
}

/** Author identity carried on records, live frames and rendered messages. （記録、実行中のフレーム、画面に表示するメッセージに付く発行元の情報です。） */
export interface SessionAgentAuthor {
  agentId: string;
  name: string;
  color?: string;
  program?: SessionAgentProgram;
  /** Runtime the agent ran on: 'local' or a host id. （エージェントが動いたランタイムです。'local' またはホストの ID です。） */
  runtimeId?: string;
  /** Set when the agent ran as the leader of this squad. （エージェントがこのチームのリーダーとして動いた場合に設定します。） */
  squadName?: string;
  /**
   * Set on a member's reply its squad's leader was waiting on: the squad it
   * answered for. Display only; leader logic keys on `squadName`.
   *
   * 日本語
   * チームのリーダーが待っていたメンバーの応答に設定し、どのチームのために応答したかを示します。表示専用で、リーダーの処理は squadName をキーにします。
   */
  memberSquadName?: string;
}

/**
 * Outcome of a squad leader's turn. `no_action`: the leader replied with
 * nothing (it decided nothing was needed); rendered as a muted line.
 *
 * 日本語
 * チームリーダーのターンの結果です。no_action は対応が不要と判断して何も返さなかった状態で、目立たない行として表示します。
 */
export type SessionSquadOutcome = 'no_action';

/**
 * Whitespace plus the invisible characters a model may answer with when it
 * means "nothing": every default-ignorable code point (zero-width space /
 * non-joiner / joiner, word joiner, U+FEFF, soft hyphen, the bidi marks and
 * isolates, variation selectors, ...). Matched by Unicode property rather
 * than a hand-kept list so no invisible character is missed; visible format
 * characters (e.g. the Arabic number signs, which are `Cf`) are not in it.
 * `String.prototype.trim()` keeps all of these but U+FEFF.
 *
 * 日本語
 * モデルが「何もない」という意味で返すことのある、空白と不可視の文字です。ゼロ幅スペース、ゼロ幅の非接合子や接合子、ワードジョイナー、U+FEFF、ソフトハイフン、双方向テキストの制御文字、異体字セレクターなど、既定で無視できるすべてのコードポイントを含みます。一覧を手で管理せず Unicode のプロパティで照合するため、不可視の文字を見落としません。たとえば Cf に属するアラビア数字用の記号など、字形を表示する書式文字は含みません。String.prototype.trim() では、このうち U+FEFF 以外の不可視文字は残ります。
 */
const BLANK_AGENT_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u;

/**
 * True when an agent's text shows nothing: empty, or only whitespace and
 * invisible characters (see {@link BLANK_AGENT_TEXT}). Such a reply counts as
 * no reply (a squad leader's `no_action`), never as a blank message.
 * Mirrored in web-shell (`isBlankAgentText` in agent-message-details.tsx).
 *
 * 日本語
 * エージェントのテキストが何も表示しないときに true です。空文字列、または空白と不可視文字だけのテキストが該当します。BLANK_AGENT_TEXT を参照してください。空のメッセージを記録せず、応答なし（チームリーダーなら no_action）として扱います。web-shell の agent-message-details.tsx にある isBlankAgentText でも同じ判定をします。
 */
export function isBlankAgentText(text: string): boolean {
  return BLANK_AGENT_TEXT.test(text);
}

/**
 * Longest `displayText` an `agent_message` record may carry, in characters.
 * The daemon must not send a longer reply, and the ACP child refuses one
 * (session-external-record-params.ts), so both read this one value.
 *
 * 日本語
 * agent_message の記録が持てる displayText の最大文字数です。デーモンはこれより長い応答を送らず、ACP の子プロセスも拒否するため（session-external-record-params.ts）、同じ値を参照します。
 */
export const MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS = 262_144;

/**
 * Most `steps` an `agent_message` record may carry. The daemon keeps the
 * latest ones; the ACP child refuses a longer list.
 *
 * 日本語
 * agent_message が持てる steps の最大件数です。デーモンは新しい項目から保持し、ACP の子プロセスは上限を超えた一覧を拒否します。
 */
export const MAX_AGENT_MESSAGE_STEPS = 64;

/** `systemPayload` of an `agent_message` record. （agent_message の記録の systemPayload です。） */
export interface AgentMessageRecordPayload {
  /** Markdown shown in the UI. （UI に表示する Markdown です。） */
  displayText: string;
  author: SessionAgentAuthor;
  runId: string;
  status: SessionAgentTerminalStatus;
  error?: string;
  steps?: SessionAgentStep[];
  /** Native session the reply came from (resume pointer), for diagnostics. （応答を返したネイティブセッションです。再開先の情報として診断に使います。） */
  nativeSessionId?: string;
  /** Tokens the run spent, when the program reports it. （実行で使用したトークン数です。プログラムから報告があった場合に記録します。） */
  totalTokens?: number;
  /** The record uuid that triggered this run (the mention or agent message). （この実行のきっかけになったメンションまたはエージェントメッセージの記録の UUID です。） */
  triggerRecordId?: string;
  /** Set on a squad leader's empty reply. （チームリーダーが空の応答を返した場合に設定します。） */
  squadOutcome?: SessionSquadOutcome;
}

/** `systemPayload` of an `agent_mention` record. （agent_mention の記録の systemPayload です。） */
export interface AgentMentionRecordPayload {
  displayText: string;
  /** Agent ids the message addressed. （メッセージが宛てられたエージェントの ID です。） */
  mentionedAgentIds: string[];
  /** Squad ids the message addressed (each runs its leader in squad mode). （メッセージが宛てられたチームの ID です。それぞれのリーダーをチームモードで動かします。） */
  mentionedSquadIds?: string[];
  /** Author when an agent (not the user) posted via `session_send`. （エージェントが session_send 経由で投稿した場合の発行元です。ユーザーが送った場合は設定しません。） */
  author?: SessionAgentAuthor;
  /** Why some addressed squads were not started (leader unavailable). （メンションされた一部のチームを起動できなかった理由です。リーダーが実行できない場合に設定します。） */
  error?: string;
  /**
   * Set when the person sent this message to another session (`/send`)
   * rather than to agents here: where it went.
   *
   * 日本語
   * ユーザーがこのセッションのエージェントではなく /send で別セッションへ送った場合の、送信先です。
   */
  sentTo?: SessionMessageTarget;
}

/** Another session a message in this one was sent to. （このセッションのメッセージの送信先となった別のセッションです。） */
export interface SessionMessageTarget {
  sessionId: string;
  workspaceCwd: string;
  title?: string;
}

/* ------------------------------------------------------------------------ */
/* Ext method: daemon -> ACP child.                                          （デーモンから ACP の子プロセスを呼び出す拡張メソッドです。） */
/* ------------------------------------------------------------------------ */

/** `qwen/control/session/external_record` (SERVE_CONTROL_EXT_METHODS.sessionExternalRecord). （拡張メソッド名は qwen/control/session/external_record です。SERVE_CONTROL_EXT_METHODS.sessionExternalRecord に対応します。） */
export const SESSION_EXTERNAL_RECORD_EXT_METHOD =
  'qwen/control/session/external_record' as const;

export type SessionExternalRecordRequest =
  | {
      sessionId: string;
      kind: 'agent_mention';
      /** Idempotency key; a repeated key returns the first result. （冪等性キーです。同じキーを送ると最初の結果を返します。） */
      recordKey: string;
      /** Text the main model reads (already enveloped by the daemon). （メインのモデルが読むテキストです。デーモンが必要な外側の形式を追加済みです。） */
      modelText: string;
      payload: AgentMentionRecordPayload;
    }
  | {
      sessionId: string;
      kind: 'agent_message';
      recordKey: string;
      modelText: string;
      payload: AgentMessageRecordPayload;
    };

export interface SessionExternalRecordResponse {
  sessionId: string;
  /** uuid of the written record (the read cursor anchor). （書き込んだ記録の UUID です。読み取りカーソルの基準になります。） */
  recordId: string;
  /** False when the record already existed for this recordKey. （この recordKey の記録がすでに存在した場合は false です。） */
  created: boolean;
  /**
   * True when a main-model turn was running: the child holds the record and
   * writes it once the turn settles; `recordId` is then empty, so the caller
   * must not advance a read cursor to it.
   *
   * 日本語
   * メインのモデルのターンが進行中だった場合は true です。子プロセスが記録を保留し、ターンの完了後に書き込みます。その時点では recordId が空なので、呼び出し元はそこまで読み取りカーソルを進めてはいけません。
   */
  deferred?: boolean;
}

/* ------------------------------------------------------------------------ */
/* Live meta: what the browser sees on the session event stream.            （セッションのイベントストリームでブラウザーが受け取る、リアルタイムのメタデータです。） */
/* ------------------------------------------------------------------------ */

/**
 * `_meta.qwenAgentMessage` on the `agent_message_chunk` / `user_message_chunk`
 * update that the ACP child emits when it writes an external record, and that
 * transcript-replay emits for the same record. The segment id is
 * `agent:<runId>` (or `mention:<record uuid>`), so live and replay reconcile.
 *
 * 日本語
 * ACP の子プロセスが外部記録を書いたときに送る agent_message_chunk または user_message_chunk の更新に付く _meta.qwenAgentMessage です。同じ記録は transcript-replay からも通知されます。セグメント ID は agent:<runId> または mention:<記録の UUID> を使うため、リアルタイムの更新と再生結果を突き合わせられます。
 */
export interface QwenAgentMessageMeta {
  kind: 'agent_message' | 'agent_mention';
  author?: SessionAgentAuthor;
  runId?: string;
  status?: SessionAgentTerminalStatus;
  error?: string;
  steps?: SessionAgentStep[];
  totalTokens?: number;
  mentionedAgentIds?: string[];
  mentionedSquadIds?: string[];
  /** On an `agent_mention`: the other session the message was sent to. （agent_mention で、メッセージを送った別セッションの情報です。） */
  sentTo?: SessionMessageTarget;
  /** `no_action`: a squad leader's empty reply (a muted one-line row). （no_action はチームリーダーの空の応答です。画面では目立たない一行として表示します。） */
  squadOutcome?: SessionSquadOutcome;
}

export const QWEN_AGENT_MESSAGE_META_KEY = 'qwenAgentMessage' as const;

/**
 * In-flight state is NOT in the transcript. The daemon publishes it on the
 * workspace agent event stream (`GET /workspaces/:ws/agent/session-events?sessionId=`) as `run`
 * frames, keyed by session. The browser renders these as live agent messages
 * at the bottom of the session and drops them once the terminal record lands.
 *
 * 日本語
 * 実行中の状態は会話記録に含めません。デーモンはワークスペースのエージェントイベントストリーム（GET /workspaces/:ws/agent/session-events?sessionId=）で、セッションごとに run フレームとして通知します。ブラウザーはセッションの末尾に実行中のエージェントメッセージを表示し、終了時の記録が到着したら取り除きます。
 */
export interface SessionAgentRunFrame {
  type: 'run';
  sessionId: string;
  runId: string;
  author: SessionAgentAuthor;
  status: SessionAgentRunStatus;
  /** 1-based position among this agent's queued runs, when queued. （待機中の場合の、このエージェントの待ち行列で 1 から数えた位置です。） */
  queuePosition?: number;
  outputText?: string;
  thoughtText?: string;
  steps?: SessionAgentStep[];
  /** Present while status === 'awaiting_approval'. （status === 'awaiting_approval' の間だけ含まれます。） */
  permission?: SessionAgentPermissionPrompt;
  error?: string;
  totalTokens?: number;
  /** Epoch ms of the last activity (for "no activity for N min"). （最後の操作時刻をエポックからのミリ秒で表します。「N 分間操作なし」の表示に使います。） */
  activityAt: number;
  /**
   * Record state of a terminal frame. The client rule:
   * - `true`: the run's `agent_message` record is in the transcript; drop the
   *   live card (the record renders instead).
   * - `false`: the record is pending (deferred while a main-model turn runs,
   *   or its write is being retried), or the run is `retryable`; keep the
   *   card. A later frame for the same run settles it.
   * - absent: no record will be written for this run (cancelled while
   *   queued, dismissed, or superseded by `retriedAsRunId`); drop the card.
   * Non-terminal frames never carry it.
   *
   * 日本語
   * 終了フレームの記録状態です。クライアントは次のように扱います。
   * true は実行の agent_message が会話記録にあることを示します。その記録を表示するので、実行中のカードは取り除きます。
   * false は記録が保留中か、実行が retryable であることを示します。メインのモデルのターンによる保留や書き込み再試行が該当します。カードを保持し、同じ実行の後続フレームで確定します。
   * 値がない場合は記録を書きません。待機中のキャンセル、破棄、retriedAsRunId による置き換えなどが該当するため、カードを取り除きます。終了前のフレームはこの値を持ちません。
   */
  recorded?: boolean;
  /** uuid of that record, when known. （分かっている場合の、その記録の UUID です。） */
  recordId?: string;
  /**
   * A finished run with no record in the transcript that can run again:
   * interrupted by a daemon restart (`failed`, error "daemon restarted") or
   * another stop of the daemon's agents (error "stopped: …", e.g. agent
   * collaboration turned off),
   * stopped because its runtime went `offline`, or finished before a restart
   * with its record never written. Offer "Retry"
   * (`POST .../runs/:runId/retry`) and "Dismiss"
   * (`POST .../runs/:runId/cancel`). Always sent with `recorded: false`.
   *
   * 日本語
   * 終了済みで会話記録への書き込みがなく、再実行できる実行です。デーモンの再起動による中断（failed でエラーが "daemon restarted"）、協働を無効にした場合などのデーモン側の停止（エラーが "stopped: …"）、ランタイムが offline になったことによる停止、または終了したが再起動前に記録できなかった場合です。「再試行」（POST .../runs/:runId/retry）と「破棄」（POST .../runs/:runId/cancel）を表示します。必ず recorded: false とともに送ります。
   */
  retryable?: boolean;
  /** Set on the final frame of a retried run: the run that replaces it. （再試行された実行の最終フレームに設定する、置き換え先の実行です。） */
  retriedAsRunId?: string;
  /**
   * The squad engagement this run belongs to: the leader's squad-mode run,
   * or a member run the leader delegated and is waiting on.
   *
   * 日本語
   * この実行が属するチームの協働です。リーダーによるチームモードの実行、またはリーダーが依頼して結果を待つメンバーの実行に設定します。
   */
  squadId?: string;
  /** That squad's name, for the session's engagement bar. （セッションの協働状況の表示に使う、チームの名前です。） */
  squadName?: string;
}

export interface SessionAgentPermissionPrompt {
  requestId: string;
  title: string;
  /** Tool kind / name, when known. （ツールの種類または名前です。分かっている場合に設定します。） */
  toolName?: string;
  /** Raw input preview, bounded. （文字数を制限した、生の入力のプレビューです。） */
  inputPreview?: string;
  options: Array<{
    optionId: string;
    name: string;
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  }>;
}

/** Signal frame: roster or runtime presence changed; clients refetch. （エージェントの一覧やランタイムの接続状況が変わったことを知らせるフレームです。クライアントはデータを再取得します。） */
export interface SessionAgentChangedFrame {
  type: 'changed';
  scope: 'agents' | 'runtimes' | 'squads';
}

export type SessionAgentEventFrame =
  | SessionAgentRunFrame
  | SessionAgentChangedFrame;

/* ------------------------------------------------------------------------ */
/* Bindings: daemon-owned state per chat session.                            （チャットセッションごとにデーモンが管理する、エージェントとの対応付けです。） */
/* ------------------------------------------------------------------------ */

export const SESSION_AGENTS_SCHEMA_VERSION = 1 as const;

/** One (chat session, agent) pair. （チャットセッションとエージェントの一組です。） */
export interface SessionAgentBinding {
  agentId: string;
  /** Program-native session id to resume (Qwen session id / Claude session_id / Codex threadId). （再開するプログラム固有のセッション ID です。Qwen のセッション ID、Claude の session_id、Codex の threadId が該当します。） */
  nativeSessionId?: string;
  /** Runtime the native session lives on; a resume is only valid there. （ネイティブセッションがあるランタイムです。そのランタイムでだけ再開できます。） */
  runtimeId?: string;
  /**
   * Program that created the native session. A different runtime or program
   * means a fresh native session, and the agent is then given the
   * conversation from the start (bounded), not the delta after the cursor.
   *
   * 日本語
   * ネイティブセッションを作ったプログラムです。ランタイムかプログラムが異なる場合は新規のネイティブセッションを開始し、カーソルからの差分ではなく、上限の範囲で会話を最初から渡します。
   */
  program?: SessionAgentProgram;
  /** Last chat-session record uuid this agent has been given (read cursor). （このエージェントへ渡した、最後のチャットセッションの記録の UUID です。読み取りカーソルとして使います。） */
  readThroughRecordId?: string;
  /**
   * Set only on a remote Host, for a turn it runs on behalf of a coordinator:
   * the agent is not in this Host's roster, so the persona travels with the
   * assignment and this binding is what authorizes the hidden `agent` session.
   *
   * 日本語
   * リモートホストがコーディネーターに代わってターンを実行する場合だけ設定します。エージェントはこのホストの名簿にないので、役割の指示を割り当てとともに渡し、この対応付けを根拠に非表示の agent セッションを許可します。
   */
  remotePersona?: { name: string; instructions?: string; model?: string };
}

export interface SessionAgentRun {
  id: string;
  agentId: string;
  status: SessionAgentRunStatus;
  /** Record uuids that triggered this run (coalesced while queued). （この実行のきっかけになった記録の UUID の一覧です。待機中に複数のきっかけをまとめます。） */
  triggerRecordIds: string[];
  /** Agent-to-agent hop count of the chain this run belongs to. （この実行が属する、エージェント間の連鎖の段数です。） */
  chainDepth: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
  /**
   * Remote runs: lease fencing (see host protocol below). Kept on a run
   * cancelled while a Host executed it, so a restarted daemon can still tell
   * that Host the run was cancelled.
   *
   * 日本語
   * リモート実行のリースを検証する情報です。下のホストプロトコルを参照してください。ホストが実行中の処理をキャンセルした場合も保持し、再起動したデーモンからホストへキャンセルを伝えられるようにします。
   */
  lease?: {
    hostId: string;
    leaseId: string;
    attempt: number;
    expiresAt: number;
    /** Highest `HostTurnEventBatch.sequence` accepted for this attempt. （この試行で受理済みの HostTurnEventBatch.sequence の最大値です。） */
    lastSequence?: number;
  };
  attempts: number;
  totalTokens?: number;
  /** The run this one retries (see `retryable` on the run frame). （この実行が再試行する元の実行です。実行フレームの retryable を参照してください。） */
  retryOf?: string;
  /** Set on a squad leader's run: it runs in squad mode for this squad. （チームリーダーの実行に設定します。このチームのためにチームモードで動きます。） */
  squadId?: string;
  /**
   * Record state of a terminal run, persisted so a restarted daemon can
   * offer the run again: `true` once its `agent_message` record is in the
   * transcript; `false` while no record is there (its write is deferred or
   * failed, or the run is offered for retry: interrupted by a restart, or
   * offline); absent when none is expected (cancelled while queued,
   * dismissed, retried, or a refused write).
   *
   * 日本語
   * 終了した実行の記録状態です。デーモンの再起動後も実行を提示できるよう永続化します。agent_message が会話記録に入ったら true です。書き込み待ちや失敗、再起動による中断やオフラインで再試行を案内する場合など、記録がなければ false です。待機中のキャンセル、破棄、再試行、書き込み拒否などで記録を作らない場合は値がありません。
   */
  recorded?: boolean;
}

/**
 * One squad engagement in a chat session: a person @-mentioned the squad, its
 * leader runs in squad mode, delegates to members by @-mention, and is woken
 * each time one of them finishes. Ends (`active: false`) when a leader turn
 * finishes with nothing outstanding and no further leader turn queued.
 *
 * 日本語
 * チャットセッションで一回のチーム協働を表します。ユーザーがチームを @ で指名すると、リーダーがチームモードで動き、メンバーを @ で指名して委任します。メンバーが終わるたびにリーダーが再び起動します。保留中の作業も待機中のリーダーのターンもなくリーダーが完了すると、協働を終了して active: false にします。
 */
export interface SessionSquadEngagement {
  leaderAgentId: string;
  /** The record (or `pending:` trigger id) that started it. （協働を開始した記録、または pending: の付いた起動理由の ID です。） */
  startedByRecordId: string;
  /** Member runs the leader delegated and has not yet been woken for. （リーダーが委任し、まだ完了を受けて起動していないメンバーの実行です。） */
  outstandingRunIds: string[];
  /**
   * Member runs that finished while their reply's record was still pending:
   * each owes the leader a wake once the record lands (or the reply is given
   * up on). Persisted so a restarted daemon still wakes the leader. Absent
   * when none.
   *
   * 日本語
   * 応答の記録が保留中に完了したメンバーの実行です。記録が到着したか応答の記録を断念した時点で、各実行についてリーダーを起動します。デーモンを再起動しても起動できるよう永続化します。該当する実行がなければ値はありません。
   */
  pendingWakeRunIds?: string[];
  active: boolean;
}

/** On disk: `<agentsDir>/sessions/<sessionId>.json`, mode 0600. （ディスク上の配置は <agentsDir>/sessions/<sessionId>.json で、モードは 0600 です。） */
export interface SessionAgentsFile {
  schemaVersion: typeof SESSION_AGENTS_SCHEMA_VERSION;
  sessionId: string;
  bindings: Record<string, SessionAgentBinding>;
  /** Live and recent runs; terminal runs are trimmed to the newest 50. （実行中と最近の実行です。終了済みの実行は新しい 50 件まで保持します。） */
  runs: SessionAgentRun[];
  /**
   * Tokens agent runs in this chat session have spent since the last human
   * message (reset by a human mention). Bounded by the token budget.
   *
   * 日本語
   * 直近のユーザーのメッセージ以降、このチャットセッションのエージェント実行が使用したトークンが対象です。ユーザーによるメンションでリセットし、トークン予算で制限します。
   */
  chainTokens?: number;
  /** Squad engagements in this session, by squad id. （このセッションのチームの協働を、チーム ID ごとに保持します。） */
  squads?: Record<string, SessionSquadEngagement>;
}

/* ------------------------------------------------------------------------ */
/* Squads: daemon-owned, per workspace (`<agentsDir>/squads.json`).          （チームはデーモンがワークスペースごとに管理します。保存先は <agentsDir>/squads.json です。） */
/* ------------------------------------------------------------------------ */

export const SESSION_SQUADS_SCHEMA_VERSION = 1 as const;

export interface SessionSquadMember {
  agentId: string;
  /** What the leader should use this member for (shown in the roster). （リーダーがこのメンバーにどのような作業を依頼するかを示します。名簿に表示します。） */
  role?: string;
}

/**
 * A named group of agents with a leader. `@name` wakes only the leader, which
 * coordinates: it delegates to members by @-mention and is woken when they
 * reply. Names share the agents' namespace (no agent and squad share one).
 *
 * 日本語
 * リーダーを持つ、名前付きのエージェントのグループです。@name で起動するのは調整役のリーダーだけです。リーダーはメンバーを @ で指名して委任し、メンバーの応答で再び起動します。チームと個々のエージェントの名前は同じ名前空間にあり、重複できません。
 */
export interface SessionSquad {
  id: string;
  name: string;
  description?: string;
  /** Standing instructions for the leader, shown in its squad briefing. （リーダーへ継続して適用する指示です。チームの説明に表示します。） */
  instructions?: string;
  leaderAgentId: string;
  /** Agents only; the leader need not be one of them. （メンバーはエージェントに限ります。リーダーがメンバーに含まれる必要はありません。） */
  members: SessionSquadMember[];
  createdAt: number;
  updatedAt: number;
  /** Set when a person retires the squad; it then takes no new work. （ユーザーがチームを廃止した場合に設定し、新しい作業を受け付けません。） */
  retiredAt?: number;
}

export interface SessionSquadsFile {
  schemaVersion: typeof SESSION_SQUADS_SCHEMA_VERSION;
  squads: SessionSquad[];
}

/**
 * Why a squad cannot be activated: its leader agent no longer exists, was
 * retired, or is disabled. A missing or retired leader needs a new leader.
 *
 * 日本語
 * チームを起動できない理由です。リーダーのエージェントが存在しない、廃止された、または無効である場合です。存在しない場合や廃止済みの場合は、新しいリーダーが必要です。
 */
export type SessionSquadLeaderIssue = 'missing' | 'retired' | 'disabled';

/** A squad as the routes return it: names resolved against the roster. （ルートが返す形式のチームです。名前を名簿の情報から解決します。） */
export interface SessionSquadView extends SessionSquad {
  leaderName?: string;
  /** Set when the squad cannot be activated (see {@link SessionSquadLeaderIssue}). （チームを起動できない場合に設定します。SessionSquadLeaderIssue を参照してください。） */
  leaderIssue?: SessionSquadLeaderIssue;
  members: Array<SessionSquadMember & { name: string }>;
}

/* ------------------------------------------------------------------------ */
/* Adapters: one per program, shared by local and remote execution.          （プログラムごとに一つのアダプターを使用し、ローカル実行とリモート実行で共有します。） */
/* ------------------------------------------------------------------------ */

export type AgentAdapterEvent =
  | { type: 'native_session'; nativeSessionId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'step'; step: SessionAgentStep }
  | { type: 'permission_request'; prompt: SessionAgentPermissionPrompt }
  | { type: 'permission_resolved'; requestId: string }
  | { type: 'usage'; totalTokens: number }
  /** An outbound message the agent posted with the `session_send` tool. （エージェントが session_send ツールから投稿した外向きのメッセージです。） */
  | { type: 'session_send'; text: string };

export interface AgentAdapterTurnInput {
  /**
   * Text sent as the user turn: the chat session since the agent's read
   * cursor (the delta) when `nativeSessionId` is resumed, else the
   * conversation from the start (bounded by the budget).
   *
   * 日本語
   * ユーザーターンとして渡すテキストです。nativeSessionId で再開する場合は、エージェントの読み取りカーソル以降の会話の差分を渡します。それ以外は入力予算の範囲で最初から渡します。
   */
  prompt: string;
  /**
   * Set only with `nativeSessionId`: the turn built without the read cursor
   * (the conversation from the start, bounded by the budget). Sent instead of
   * `prompt` when the resume is refused and a fresh native session is
   * started, so that session gets the history in the same turn.
   *
   * 日本語
   * nativeSessionId がある場合だけ、読み取りカーソルを適用せずに組み立てたターンを設定します。予算の範囲で会話全体を含みます。再開が拒否され新規ネイティブセッションになった場合は、prompt の代わりに送るため、同じターンで会話履歴が届きます。
   */
  freshPrompt?: string;
  /** System / developer instructions (persona). Applied on a fresh session. （システムまたは開発者の指示で、エージェントの役割を定めます。新規セッションに適用します。） */
  instructions?: string;
  model?: string;
  /** Resume this native session when set. （指定した場合は、このネイティブセッションを再開します。） */
  nativeSessionId?: string;
  /** Working directory on the machine that executes the program. （プログラムを実行するマシンでの作業ディレクトリです。） */
  cwd: string;
  /**
   * The `session_send` MCP server to expose to the program for this turn
   * (stdio command). Undefined when the runtime cannot offer it.
   *
   * 日本語
   * このターンでプログラムに公開する session_send の MCP サーバーです。標準入出力で接続するコマンドを渡します。ランタイムが提供できなければ undefined です。
   */
  sessionSendServer?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
  signal: AbortSignal;
  onEvent(event: AgentAdapterEvent): void;
  /** Resolves with the chosen optionId; the adapter answers the program. （選択された optionId で完了し、アダプターがプログラムへ回答します。） */
  awaitPermission(prompt: SessionAgentPermissionPrompt): Promise<string>;
}

export interface AgentAdapterTurnResult {
  status: 'completed' | 'failed' | 'cancelled';
  /** Final answer text (the deliverable). （成果となる最終回答のテキストです。） */
  outputText: string;
  error?: string;
  nativeSessionId?: string;
  /** True when the requested resume was refused and a fresh session was used. （指定されたセッションを再開できず、新規セッションを使った場合は true です。） */
  resumeRejected?: boolean;
  totalTokens?: number;
}

export interface AgentAdapter {
  readonly program: SessionAgentProgram;
  runTurn(input: AgentAdapterTurnInput): Promise<AgentAdapterTurnResult>;
}

/* ------------------------------------------------------------------------ */
/* Host protocol v2 (coordinator <-> remote `qwen serve`).                   （コーディネーターとリモートの qwen serve の間で使う、ホストプロトコルの v2 です。） */
/* ------------------------------------------------------------------------ */

/**
 * Transport is unchanged (outbound HTTP from the Host: enroll, heartbeat,
 * pickup, events, result). What changes is the payload: work is a session
 * turn, progress is an ordered event batch, permissions round-trip, and the
 * result returns the native session id.
 *
 * 日本語
 * 通信は従来のとおり、ホストからの登録、ハートビート、作業取得、イベント、結果の HTTP リクエストです。内容は、作業がセッションのターン、進捗が順序付きイベントの一括送信になり、権限の確認を往復し、結果でネイティブセッション ID を返します。
 */
export const HOST_PROTOCOL_VERSION = 2 as const;

export interface HostTurnAssignment {
  protocol: typeof HOST_PROTOCOL_VERSION;
  sessionId: string;
  runId: string;
  attempt: number;
  leaseId: string;
  leaseExpiresAt: number;
  agent: SessionAgentAuthor & { instructions?: string; model?: string };
  program: SessionAgentProgram;
  prompt: string;
  /** See {@link AgentAdapterTurnInput.freshPrompt}; set only with `nativeSessionId`. （AgentAdapterTurnInput.freshPrompt を参照してください。nativeSessionId がある場合だけ設定します。） */
  freshPrompt?: string;
  nativeSessionId?: string;
}

export interface HostTurnEventBatch {
  sessionId: string;
  runId: string;
  attempt: number;
  leaseId: string;
  /** Monotonic per (runId, attempt); the coordinator drops replays. （runId と attempt の組ごとに単調増加します。コーディネーターは再送分を破棄します。） */
  sequence: number;
  events: AgentAdapterEvent[];
}

/**
 * Per-run answer to a lease renewal in the heartbeat response. `cancelled`
 * means the person stopped the run on the coordinator: the Host aborts the
 * turn and does not post a result.
 *
 * 日本語
 * ハートビート応答に含まれる、実行ごとのリース更新の返答です。cancelled はユーザーがコーディネーター側で実行を停止したことを示します。ホストはターンを中止し、結果は投稿しません。
 */
export interface HostLeaseStatus {
  runId: string;
  ok: boolean;
  cancelled?: boolean;
}

/** Returned in heartbeat / pickup responses. （ハートビートまたは作業取得の応答で返します。） */
export interface HostPermissionDecision {
  runId: string;
  attempt: number;
  requestId: string;
  optionId: string;
  /**
   * Unique per decision. A person may answer the same `requestId` again;
   * the newest decision replaces the earlier one, and the Host applies each
   * `decisionId` at most once.
   *
   * 日本語
   * 判断ごとに一意です。ユーザーは同じ requestId に再度回答できます。最新の判断で以前の判断を置き換え、ホストは各 decisionId を一度まで適用します。
   */
  decisionId?: string;
}

export interface HostTurnResult {
  sessionId: string;
  runId: string;
  attempt: number;
  leaseId: string;
  result: AgentAdapterTurnResult;
}

/** Programs a Host advertises after probing its PATH. （ホストが PATH を調べた後に利用可能と通知するプログラムです。） */
export interface HostProgramProbe {
  program: SessionAgentProgram;
  version?: string;
  available: boolean;
  /** Why it is unavailable (missing, below minimum version, ...). （プログラムが使えない理由です。見つからない、最小バージョンを満たさない場合などです。） */
  reason?: string;
}

/** Minimum CLI versions, following Multica's floors (server/pkg/agent/version.go). （CLI の最小バージョンです。Multica の下限（server/pkg/agent/version.go）に合わせています。） */
export const MIN_PROGRAM_VERSIONS: Readonly<
  Record<'claude' | 'codex', string>
> = {
  claude: '2.0.0',
  // `codex app-server --listen stdio://` arrived in 0.100.0.
  //
  // 日本語
  // codex app-server --listen stdio:// は 0.100.0 で追加されました。
  codex: '0.100.0',
};

/* ------------------------------------------------------------------------ */
/* Limits.                                                                   （各種の上限です。） */
/* ------------------------------------------------------------------------ */

/**
 * Agent-to-agent chain limit. 0 means unlimited (the default, per product
 * decision 2026-10-05); the UI always offers "stop all agents" and shows token
 * usage per agent message. A human post resets the chain.
 *
 * 日本語
 * エージェント間の連鎖の上限です。2026-10-05 の製品判断により、既定値の 0 は無制限です。UI は常に全エージェントの停止操作を提供し、エージェントメッセージごとにトークン使用量を表示します。ユーザーの投稿で連鎖をリセットします。
 */
export const DEFAULT_AGENT_CHAIN_LIMIT = 0;

/**
 * Cumulative token budget for agent runs in one chat session between two
 * human messages (`experimental.agentTokenBudget`). Once spent, agents may
 * still answer what they were asked but cannot wake other agents until a
 * person posts again. 0 means unlimited. The default matches the thread-era
 * per-tree budget.
 *
 * 日本語
 * 一つのチャットセッションで、二つのユーザーメッセージの間のエージェント実行に適用する累積トークン予算です（experimental.agentTokenBudget）。使い切っても依頼への応答はできますが、ユーザーが次に投稿するまでは別のエージェントを起動できません。0 は無制限を意味します。既定値はスレッドを使っていた頃のツリー単位の予算と同じです。
 */
export const DEFAULT_AGENT_TOKEN_BUDGET = 1_000_000;

/** Budget for the conversation delta handed to an agent, in characters. （エージェントに渡す会話の差分の予算です。単位は文字数です。） */
export const AGENT_INPUT_CHAR_BUDGET = 48_000;
