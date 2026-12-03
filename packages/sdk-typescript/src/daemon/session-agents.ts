/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Browser-facing wire shapes for session-centric multi-agent collaboration.
 *
 * Mirror of the shapes in
 * `packages/core/src/agents/session-agents/contract.ts` (web-shell cannot
 * import core). Keep both in sync; the core file is the source of truth.
 *
 * 日本語
 * セッション中心のマルチエージェント協調機能で、ブラウザ（web-shell）とやり取りする
 * ワイヤ形式（wire shape = JSON の形）の型定義。
 *
 * `packages/core/src/agents/session-agents/contract.ts` の型の写し（web-shell は core を
 * import できないため）。両方を同期させること。正（source of truth）は core 側。
 */

// 【補足】このファイルの役割:
// 1 つのチャットセッションの中で複数のエージェント（qwen / claude / codex）や
// 「スクワッド（squad = リーダー＋メンバーのエージェント集団）」が発言する機能の型を定義する。
// - SessionAgentRunFrame: デーモンの SSE（session-events）から届く「実行中カード」の更新フレーム
// - QwenAgentMessageMeta: トランスクリプト（会話履歴）の各更新の `_meta.qwenAgentMessage` に付く情報
// - parseQwenAgentMessageMeta(): 未知の JSON を安全に QwenAgentMessageMeta に変換する関数
// 主な利用元: packages/sdk-typescript/src/daemon/ui/transcript.ts、
// packages/web-shell/client/components/workspace-agents/（use-session-agent-runs.ts など）。
// TypeScript の型（type/interface）は実行時には消えるため、Java のクラスと違い
// 受信データの検証は parseQwenAgentMessageMeta のような関数で手書きする必要がある。

// 【補足】エージェントの実行に使うプログラム（CLI）の種類。文字列リテラルのユニオン型は
// Java の enum に近いが、実体はただの文字列。
export type SessionAgentProgram = 'qwen' | 'claude' | 'codex';

// 【補足】エージェント実行（run）の状態。queued（待ち行列）→ running →
// awaiting_approval（ツール実行の許可待ち）→ 終端状態（completed/failed/cancelled/offline）と遷移する。

export type SessionAgentRunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'offline';

// 【補足】Extract<T, U> はユニオン型 T から U に当てはまるメンバーだけを取り出す組み込み型。
// ここでは「終端（これ以上変化しない）状態」だけの型を作っている。
export type SessionAgentTerminalStatus = Extract<
  SessionAgentRunStatus,
  'completed' | 'failed' | 'cancelled' | 'offline'
>;

// 【補足】エージェント実行中の 1 ステップ（例: ツール呼び出し 1 回）。UI の進捗表示に使う。
export interface SessionAgentStep {
  id: string;
  title: string;
  status: 'running' | 'completed' | 'failed';
}

// 【補足】発言したエージェントの情報（表示名・色・実行プログラムなど）。`?` 付きは省略可能なプロパティ。
export interface SessionAgentAuthor {
  agentId: string;
  name: string;
  color?: string;
  program?: SessionAgentProgram;
  runtimeId?: string;
  /** Set when the agent ran as the leader of this squad. （このスクワッドのリーダーとして実行されたときに設定される） */
  squadName?: string;
  /**
   * Set on a member's reply its squad's leader was waiting on: the squad it
   * answered for. Display only; leader logic keys on `squadName`.
   *
   * 日本語
   * スクワッドのリーダーが返答を待っていたメンバーの返信に設定され、そのメンバーが
   * どのスクワッドのために答えたかを示す。表示専用で、リーダー判定のロジックは `squadName` を使う。
   */
  memberSquadName?: string;
}

/** `no_action`: a squad leader's empty reply, rendered as a muted line. （スクワッドリーダーの空の返答。控えめな 1 行として表示される） */
export type SessionSquadOutcome = 'no_action';

// 【補足】kind が 'agent_message' ならエージェントの発言、'agent_mention' なら
// ユーザーがエージェント/スクワッドを @メンションしたメッセージ（または /send で他セッションへ送ったもの）。
/** `_meta.qwenAgentMessage` on a transcript update (live or replayed). （トランスクリプト更新（ライブ・再生どちらも）に付く `_meta.qwenAgentMessage`） */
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
  /** On an `agent_mention`: the other session the message was sent to. （`agent_mention` の場合: メッセージの送り先となった別セッション） */
  sentTo?: SessionMessageTarget;
  squadOutcome?: SessionSquadOutcome;
}

/** Another session a message in this one was sent to (`/send`). （このセッションのメッセージが `/send` で送られた先の別セッション） */
export interface SessionMessageTarget {
  sessionId: string;
  workspaceCwd: string;
  title?: string;
}

// 【補足】`_meta` オブジェクト内のキー名。文字列を各所に直書きしないための定数。
export const QWEN_AGENT_MESSAGE_META_KEY = 'qwenAgentMessage';

// 【補足】エージェントがツール実行の許可を求めているときの確認ダイアログ情報。
// options の kind は「今回だけ許可 / 常に許可 / 今回だけ拒否 / 常に拒否」。
// UI はユーザーの選択した optionId をデーモンに返す。
export interface SessionAgentPermissionPrompt {
  requestId: string;
  title: string;
  toolName?: string;
  inputPreview?: string;
  options: Array<{
    optionId: string;
    name: string;
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  }>;
}

// 【補足】実行（run）の状態が変わるたびに SSE で届く「スナップショット」。差分ではなく
// その時点の全体像なので、UI は runId ごとに最新フレームで置き換えればよい。
/** Live run frame from `GET /workspaces/:ws/agent/session-events?sessionId=`. （`GET /workspaces/:ws/agent/session-events?sessionId=` から届くライブ実行フレーム） */
export interface SessionAgentRunFrame {
  type: 'run';
  sessionId: string;
  runId: string;
  author: SessionAgentAuthor;
  status: SessionAgentRunStatus;
  queuePosition?: number;
  outputText?: string;
  thoughtText?: string;
  steps?: SessionAgentStep[];
  permission?: SessionAgentPermissionPrompt;
  error?: string;
  totalTokens?: number;
  activityAt: number;
  /**
   * Record state of a terminal frame (never on a non-terminal one):
   * `true` the `agent_message` record is in the transcript, drop the card;
   * `false` the record is pending, or the run is `retryable`, keep the card;
   * absent no record will be written (cancelled while queued, dismissed,
   * retried), drop the card.
   *
   * 日本語
   * 終端フレームの記録状態（非終端フレームには付かない）:
   * - `true`: `agent_message` の記録がトランスクリプトに入った → 実行中カードを消す
   *   （以後はトランスクリプト側のメッセージとして表示される）
   * - `false`: 記録が保留中、または実行が `retryable` → カードを残す
   * - 未設定: 記録は書かれない（待ち行列中にキャンセル、却下、再試行された）→ カードを消す
   */
  recorded?: boolean;
  recordId?: string;
  /**
   * A finished run with no record that can run again (interrupted by a
   * daemon restart, its runtime went offline, or its record was lost in a
   * restart): offer Retry (`POST …/runs/:runId/retry`) and Dismiss
   * (`POST …/runs/:runId/cancel`).
   *
   * 日本語
   * 記録が残らずに終わったが再実行できる run（デーモン再起動で中断された、ランタイムが
   * オフラインになった、再起動で記録が失われた）。UI は「再試行」（`POST …/runs/:runId/retry`）と
   * 「破棄」（`POST …/runs/:runId/cancel`）を提示する。
   */
  retryable?: boolean;
  /** Set on the final frame of a retried run: the run that replaces it. （再試行された run の最終フレームに付く: 置き換え先の run の ID） */
  retriedAsRunId?: string;
  /** The squad engagement this run belongs to (leader or delegated member). （この run が属するスクワッドの取り組み（リーダーまたは委任されたメンバー）） */
  squadId?: string;
  squadName?: string;
}

// 【補足】エージェント・ランタイム・スクワッドの一覧が変わったことだけを知らせる通知。
// 中身は含まないので、受け取った UI は該当の一覧 API を再取得する。
export interface SessionAgentChangedFrame {
  type: 'changed';
  scope: 'agents' | 'runtimes' | 'squads';
}

// 【補足】`type` フィールドで種類を見分ける判別共用体（discriminated union）。
// `if (frame.type === 'run')` と書くと TypeScript が frame を SessionAgentRunFrame に絞り込む。
export type SessionAgentEventFrame =
  | SessionAgentRunFrame
  | SessionAgentChangedFrame;

export interface SessionSquadMember {
  agentId: string;
  role?: string;
}

export interface SessionSquad {
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  leaderAgentId: string;
  members: SessionSquadMember[];
  createdAt: number;
  updatedAt: number;
  retiredAt?: number;
}

// 【補足】スクワッドのリーダーに問題があるときの理由（存在しない / 引退済み / 無効化）。
export type SessionSquadLeaderIssue = 'missing' | 'retired' | 'disabled';

/** `GET /workspaces/:ws/agent/squads` entry: names resolved on the daemon. （`GET /workspaces/:ws/agent/squads` の各要素。名前はデーモン側で解決済み） */
export interface SessionSquadView extends SessionSquad {
  leaderName?: string;
  /** Set when the squad cannot be activated until its leader is fixed. （リーダーを直すまでスクワッドを有効化できないときに設定される） */
  leaderIssue?: SessionSquadLeaderIssue;
  // 【補足】`A & { name: string }` は交差型（intersection type）。A のプロパティに name を足した型。
  members: Array<SessionSquadMember & { name: string }>;
}

// 【補足】終端状態の集合。受信した status が終端状態かどうかの判定に使う。
const AGENT_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'offline']);

// 【補足】ネットワークや保存データから来た値は型が保証されないため、各フィールドを
// typeof などで 1 つずつ検査し、正しいものだけを残して QwenAgentMessageMeta を組み立てる。
// 手順:
//   1. オブジェクトでない、または kind が想定外なら undefined（＝このメタは無い扱い）
//   2. author は agentId と name が文字列のときだけ採用し、他の任意項目は型が合うものだけ足す
//   3. status は終端状態のときだけ採用
//   4. steps は id/title が文字列の要素だけ残す（status 不正なら 'completed' とみなす）
//   5. メンション ID 配列は文字列要素だけ残す
// `...(cond ? { x } : {})` は「条件が真のときだけプロパティ x を付ける」定番の書き方。
// 呼び出し元: packages/sdk-typescript/src/daemon/ui/transcript.ts など。
/** Narrow an unknown `_meta.qwenAgentMessage` value. （未知の `_meta.qwenAgentMessage` の値を型付きに絞り込む） */
export function parseQwenAgentMessageMeta(
  value: unknown,
): QwenAgentMessageMeta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record['kind'] !== 'agent_message' &&
    record['kind'] !== 'agent_mention'
  ) {
    return undefined;
  }
  const authorRaw = record['author'];
  let author: SessionAgentAuthor | undefined;
  if (authorRaw && typeof authorRaw === 'object' && !Array.isArray(authorRaw)) {
    const a = authorRaw as Record<string, unknown>;
    if (typeof a['agentId'] === 'string' && typeof a['name'] === 'string') {
      author = {
        agentId: a['agentId'],
        name: a['name'],
        ...(typeof a['color'] === 'string' ? { color: a['color'] } : {}),
        ...(a['program'] === 'qwen' ||
        a['program'] === 'claude' ||
        a['program'] === 'codex'
          ? { program: a['program'] }
          : {}),
        ...(typeof a['runtimeId'] === 'string'
          ? { runtimeId: a['runtimeId'] }
          : {}),
        ...(typeof a['squadName'] === 'string' && a['squadName']
          ? { squadName: a['squadName'] }
          : {}),
        ...(typeof a['memberSquadName'] === 'string' && a['memberSquadName']
          ? { memberSquadName: a['memberSquadName'] }
          : {}),
      };
    }
  }
  const status =
    typeof record['status'] === 'string' && AGENT_TERMINAL.has(record['status'])
      ? (record['status'] as SessionAgentTerminalStatus)
      : undefined;
  const steps = Array.isArray(record['steps'])
    ? (record['steps'] as unknown[]).flatMap((step) => {
        if (!step || typeof step !== 'object') return [];
        const s = step as Record<string, unknown>;
        if (typeof s['id'] !== 'string' || typeof s['title'] !== 'string') {
          return [];
        }
        const stepStatus: SessionAgentStep['status'] =
          s['status'] === 'running' ||
          s['status'] === 'completed' ||
          s['status'] === 'failed'
            ? s['status']
            : 'completed';
        return [{ id: s['id'], title: s['title'], status: stepStatus }];
      })
    : undefined;
  const mentioned = Array.isArray(record['mentionedAgentIds'])
    ? (record['mentionedAgentIds'] as unknown[]).filter(
        (id): id is string => typeof id === 'string',
      )
    : undefined;
  const mentionedSquads = Array.isArray(record['mentionedSquadIds'])
    ? (record['mentionedSquadIds'] as unknown[]).filter(
        (id): id is string => typeof id === 'string',
      )
    : undefined;
  const sentTo = record['sentTo'] as Record<string, unknown> | undefined;
  return {
    kind: record['kind'],
    ...(sentTo &&
    typeof sentTo === 'object' &&
    typeof sentTo['sessionId'] === 'string' &&
    typeof sentTo['workspaceCwd'] === 'string'
      ? {
          sentTo: {
            sessionId: sentTo['sessionId'],
            workspaceCwd: sentTo['workspaceCwd'],
            ...(typeof sentTo['title'] === 'string'
              ? { title: sentTo['title'] }
              : {}),
          },
        }
      : {}),
    ...(author ? { author } : {}),
    ...(typeof record['runId'] === 'string' ? { runId: record['runId'] } : {}),
    ...(status ? { status } : {}),
    ...(typeof record['error'] === 'string' ? { error: record['error'] } : {}),
    ...(steps ? { steps } : {}),
    ...(typeof record['totalTokens'] === 'number'
      ? { totalTokens: record['totalTokens'] }
      : {}),
    ...(mentioned ? { mentionedAgentIds: mentioned } : {}),
    ...(mentionedSquads && mentionedSquads.length > 0
      ? { mentionedSquadIds: mentionedSquads }
      : {}),
    ...(record['squadOutcome'] === 'no_action'
      ? { squadOutcome: 'no_action' as const }
      : {}),
  };
}
