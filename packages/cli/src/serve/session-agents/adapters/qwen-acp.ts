/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview The `qwen` program adapter: one hidden ACP session per
 * (chat session, agent) on this daemon's own bridge.
 *
 * Creates or resumes a hidden `sourceType: 'agent'` session under a
 * deterministic id, sends the turn with `sendPrompt`, follows it on
 * `subscribeEvents`, and waits for the bridge's turn terminal. The child
 * resolves the agent's persona itself (from `sourceId`) and authorizes the
 * session against the session-agents binding the orchestrator persisted
 * before calling this adapter, so `instructions` / `model` on the turn input
 * are not used here.
 *
 * `session_send`: the hidden session outlives a run, and an ACP session's
 * MCP servers are fixed when it is created (`mcpServers` on the bridge's
 * spawn / resume request), so the tool's bearer token belongs to the
 * (chat session, agent) binding, not the run. The orchestrator hands
 * {@link QwenAcpAdapterOptions.sessionSend}: `rotate()` mints a fresh token
 * whenever this adapter (re)creates the session, and `isCurrent()` reports
 * whether the orchestrator still holds the binding's token; a live session
 * whose token is gone (the orchestrator was rebuilt on the same bridge) is
 * closed and reloaded so its server carries a valid one. The send route
 * then resolves the post to the agent's CURRENT live run. The turn input's
 * per-run `sessionSendServer` is not used here.
 *
 * Stop: `sendPrompt` resolves only when the turn ends, so the run's signal
 * is handed to it (the bridge then forwards the cancel to the child) and
 * raced against it. On abort the adapter cancels the session, refuses every
 * permission request still open or arriving later (an unanswered request
 * would keep the native turn from winding down), and waits a bounded time
 * for the turn's terminal before it reports `cancelled`.
 *
 * Hidden sessions are closed after {@link QWEN_AGENT_SESSION_IDLE_CLOSE_MS}
 * idle so they do not exhaust the bridge's `maxSessions`.
 *
 * 日本語
 * `qwen` プログラム用アダプター: このデーモン自身のブリッジ上で、（チャットセッション, エージェント）の
 * 組ごとに隠し ACP セッションを 1 つ使う。
 *
 * 決定的な（毎回同じになる）ID で、`sourceType: 'agent'` の隠しセッションを作成または再開し、
 * `sendPrompt` でターンを送り、`subscribeEvents` でその進行を追い、ブリッジのターン終端を待つ。
 * 子プロセスはエージェントのペルソナを自分で（`sourceId` から）解決し、このアダプターを呼ぶ前に
 * オーケストレーターが永続化したセッションエージェントの紐付け（binding）に照らしてセッションを
 * 認可する。そのためターン入力の `instructions` / `model` はここでは使わない。
 *
 * `session_send`: 隠しセッションはラン（実行）より長生きし、ACP セッションの MCP サーバーは
 * 作成時に固定される（ブリッジの spawn / resume リクエストの `mcpServers`）。そのためツールの
 * ベアラートークンはランではなく（チャットセッション, エージェント）の紐付けに属する。
 * オーケストレーターは {@link QwenAcpAdapterOptions.sessionSend} を渡す: `rotate()` はこの
 * アダプターがセッションを（再）作成するたびに新しいトークンを発行し、`isCurrent()` は
 * オーケストレーターがまだその紐付けのトークンを保持しているかを報告する。トークンが失われた
 * 生きているセッション（同じブリッジ上でオーケストレーターが再構築された）は、閉じて読み込み直し、
 * サーバーが有効なトークンを持つようにする。送信ルートは投稿をエージェントの「現在の」生きている
 * ランに解決する。ターン入力のラン単位の `sessionSendServer` はここでは使わない。
 *
 * 停止: `sendPrompt` はターンが終わったときにだけ解決するので、ランのシグナルをそれに渡し
 * （ブリッジがキャンセルを子に転送する）、かつそれと競争させる。中断時、アダプターはセッションを
 * キャンセルし、まだ開いている、または後から届く権限リクエストをすべて拒否し（未回答のリクエストが
 * あるとネイティブのターンが終息できない）、ターンの終端を上限付きの時間だけ待ってから
 * `cancelled` を報告する。
 *
 * 隠しセッションは {@link QWEN_AGENT_SESSION_IDLE_CLOSE_MS} の間アイドルだと閉じられ、
 * ブリッジの `maxSessions` を使い切らないようにする。
 */

// 【補足】このファイルの役割: セッションエージェントのプログラム 'qwen'（= Qwen Code 自身）を
// 実行するアダプター。外部 CLI を起動する claude / codex と違い、このデーモンが持つ
// ACP（Agent Client Protocol）ブリッジ上に「隠しセッション」を作り、そこでターンを実行する。
// - 生成元: ./index.ts の getAdapter('qwen')（orchestrator.ts 経由）。
// - 主な依存: ../../acp-session-bridge.ts（AcpSessionBridge: セッション生成・送信・イベント購読・
//   ターン状態・権限応答）、packages/core/src/services/sessionService.ts（ディスク上のセッション有無）。
// - 1 ターンの流れ（runTurn）:
//   1. ensureSession(): 隠しセッションへアタッチ / 再開 / 新規作成（新規なら freshPrompt を使う）。
//   2. subscribeEvents でイベントを購読し、テキスト・思考・ツール進捗・権限リクエストを変換して通知。
//   3. sendPrompt で送信し、getSessionTurnStatus をポーリングしてターンの終端を判定。
//   4. 中断時は cancel() でセッションをキャンセルし、上限時間内で終端を待つ。
//   5. 前後のトークン統計の差分を usage として報告し、アイドルクローズを予約する。
// - テスト: ./qwen-acp.test.ts。

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { extractErrorMessage } from '@qwen-code/acp-bridge/bridge';
import type {
  AgentAdapter,
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
  SessionAgentPermissionPrompt,
  SessionAgentStep,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type {
  AcpSessionBridge,
  BridgeClientRequestContext,
} from '../../acp-session-bridge.js';
import { AGENT_SESSION_SOURCE_TYPE } from '../../../runtime/agent-session-source.js';

/** Idle time after which a hidden agent session is closed. （隠しエージェントセッションを閉じるまでのアイドル時間。） */
export const QWEN_AGENT_SESSION_IDLE_CLOSE_MS = 10 * 60_000;
// 【補足】ターン状態（getSessionTurnStatus）をポーリングする間隔（ミリ秒）。
const TURN_POLL_MS = 250;
/** How long a stopped turn is given to reach its terminal. （停止したターンが終端に達するまで待つ時間。） */
export const QWEN_AGENT_CANCEL_SETTLE_MS = 5_000;
const MAX_INPUT_PREVIEW_CHARS = 2_000;
const MAX_STEP_TITLE_CHARS = 200;
/** A permission prompt's title, as the other adapters clip theirs. （権限プロンプトのタイトルの上限。他のアダプターと同様に切り詰める。） */
const MAX_PERMISSION_TITLE_CHARS = 200;

// 【補足】このアダプターが使う AcpSessionBridge のメソッドだけを Pick した型。
// テスト（qwen-acp.test.ts）ではこの形を満たす偽のブリッジを渡す。
export type QwenAcpAdapterBridge = Pick<
  AcpSessionBridge,
  | 'spawnOrAttach'
  | 'resumeSession'
  | 'sendPrompt'
  | 'listWorkspaceSessions'
  | 'cancelSession'
  | 'closeSession'
  | 'subscribeEvents'
  | 'getSessionTurnStatus'
  | 'respondToSessionPermission'
  | 'getSessionStatsStatus'
>;

export interface QwenAcpAdapterOptions {
  bridge: QwenAcpAdapterBridge;
  workspaceCwd: string;
  /** `WorkspaceAgent.id`; the hidden session's `sourceId`. （`WorkspaceAgent.id`。隠しセッションの `sourceId` になる。） */
  agentId: string;
  /**
   * Context for the vote the adapter casts on the user's behalf, so a
   * `local-only` permission policy sees the real voter's loopback bit rather
   * than a spoofed one. Returns undefined when unknown (the vote is then cast
   * without context, which `local-only` refuses).
   *
   * 日本語
   * アダプターがユーザーの代わりに投じる投票（権限応答）のコンテキスト。これにより `local-only` の
   * 権限ポリシーは、偽装されたものではなく実際の投票者のループバック判定ビットを見られる。
   * 不明なら undefined を返す（その場合はコンテキスト無しで投票され、`local-only` はそれを拒否する）。
   */
  permissionVoteContext?: (
    requestId: string,
  ) => BridgeClientRequestContext | undefined;
  idleCloseMs?: number;
  /** See {@link QWEN_AGENT_CANCEL_SETTLE_MS}. （{@link QWEN_AGENT_CANCEL_SETTLE_MS} を参照。） */
  cancelSettleMs?: number;
  /** See the file header. Absent means the session gets no `session_send`. （ファイル冒頭を参照。省略時はセッションに `session_send` を与えない。） */
  sessionSend?: QwenSessionSendBinding;
  /** Optional lazy resolver for the workspace's `worktree.root` setting (or fail-closed sentinel). （ワークスペースの `worktree.root` 設定（またはフェイルクローズ用の番兵値）を遅延解決する任意の関数。） */
  getWorktreeRoot?: () => string | undefined;
  /** Test seam. （テスト用の差し込み口。） */
  sessionExists?: (sessionId: string) => Promise<boolean>;
}

/** The `session_send` token of one (chat session, agent) binding. （1 つの（チャットセッション, エージェント）紐付けに属する `session_send` トークン。） */
export interface QwenSessionSendBinding {
  /** False when a live session may carry a token the daemon no longer holds. （生きているセッションが、デーモンがもう保持していないトークンを持っている可能性があるとき false。） */
  isCurrent(): boolean;
  /**
   * Mints the binding's next token and returns the stdio server that carries
   * it, or undefined when this daemon cannot offer the tool.
   *
   * 日本語
   * 紐付けの次のトークンを発行し、それを運ぶ stdio サーバー設定を返す。このデーモンがツールを
   * 提供できない場合は undefined。
   */
  rotate(): AgentAdapterTurnInput['sessionSendServer'];
}

/**
 * ACP `mcpServers[].name` of the `session_send` server (the tool prefix).
 * TODO(multi-agent): model-facing — offering `session_send` to qwen agents
 * (tool name and description) needs eval before release.
 *
 * 日本語
 * `session_send` サーバーの ACP `mcpServers[].name`（ツール名の接頭辞になる）。
 * TODO(multi-agent): モデルに見せる部分 — qwen エージェントに `session_send` を提供すること
 * （ツール名と説明）はリリース前に評価が必要。
 * 【補足】claude-cli.ts の同名定数は 'qwen-session'（ハイフン）だが、こちらは 'qwen_session'（アンダースコア）。
 */
export const SESSION_SEND_MCP_SERVER_NAME = 'qwen_session';

/** The contract's stdio server as an ACP `McpServerStdio` (env is required). （契約の stdio サーバーを ACP の `McpServerStdio` 形式に変換する（env は必須）。） */
// 【補足】契約側は env を `Record<string, string>`（オブジェクト）で持つが、ACP 側は
// `{ name, value }` の配列を要求するため Object.entries で変換する。
export function toAcpStdioServer(
  server: NonNullable<AgentAdapterTurnInput['sessionSendServer']>,
): {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
} {
  return {
    name: SESSION_SEND_MCP_SERVER_NAME,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env ?? {}).map(([name, value]) => ({
      name,
      value,
    })),
  };
}

/** Idle-close timers, shared by every adapter instance on one bridge. （アイドルクローズ用タイマー。同じブリッジ上のすべてのアダプターインスタンスで共有する。） */
// 【補足】getAdapter() はターンごとに新しいアダプターを作るので、タイマーはモジュールレベルで
// ブリッジ単位に保持する。WeakMap のキーにすることで、ブリッジが不要になれば（他から参照されなければ）
// GC でエントリごと回収される。
const idleTimers = new WeakMap<
  QwenAcpAdapterBridge,
  Map<string, ReturnType<typeof setTimeout>>
>();

function timersFor(
  bridge: QwenAcpAdapterBridge,
): Map<string, ReturnType<typeof setTimeout>> {
  let timers = idleTimers.get(bridge);
  if (!timers) {
    timers = new Map();
    idleTimers.set(bridge, timers);
  }
  return timers;
}

// 【補足】セッション統計のモデル別トークン合計を足し合わせる（reduce は Java Stream の reduce に相当）。
function sumTokens(stats: {
  models: Record<string, { tokens?: { total?: number } }>;
}): number {
  return Object.values(stats.models).reduce(
    (total, model) => total + (model.tokens?.total ?? 0),
    0,
  );
}

// 【補足】ACP のツール呼び出しステータスをステップのステータスに変換する。
// 不明な値なら直前のステータス（無ければ running）を維持する。
function stepStatus(
  status: string | null | undefined,
  previous: SessionAgentStep['status'] | undefined,
): SessionAgentStep['status'] {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'pending' || status === 'in_progress') return 'running';
  return previous ?? 'running';
}

/**
 * The options put to the person. `allow_always` is left out: a session
 * agent's hidden session is pinned to the default approval mode
 * (`Config.markSessionAgentSession`), so an "always" grant cannot take
 * effect there and the tool call it answers fails instead of running.
 *
 * 日本語
 * 人間に提示する選択肢。`allow_always` は除外する: セッションエージェントの隠しセッションは
 * 既定の承認モードに固定されている（`Config.markSessionAgentSession`）ので、「常に許可」は
 * そこでは効かず、それで答えたツール呼び出しは実行されずに失敗してしまう。
 */
const PERMISSION_KINDS = new Set([
  'allow_once',
  'reject_once',
  'reject_always',
]);

// 【補足】ブリッジの permission_request イベントのデータを、契約の権限プロンプトに変換する。
// requestId が無ければ undefined。選択肢は PERMISSION_KINDS に含まれるものだけに絞る。
// `option.optionId!` の `!` は非 null アサーション（直前の filter で文字列と確認済みであることを示す）。
function toPermissionPrompt(data: {
  requestId?: string;
  toolCall?: {
    title?: string | null;
    kind?: string | null;
    rawInput?: unknown;
  };
  options?: Array<{ optionId?: string; name?: string; kind?: string }>;
}): SessionAgentPermissionPrompt | undefined {
  if (!data.requestId) return undefined;
  let inputPreview: string | undefined;
  if (data.toolCall?.rawInput !== undefined) {
    try {
      inputPreview = JSON.stringify(data.toolCall.rawInput).slice(
        0,
        MAX_INPUT_PREVIEW_CHARS,
      );
    } catch {
      inputPreview = undefined;
    }
  }
  return {
    requestId: data.requestId,
    title: (data.toolCall?.title ?? '').slice(0, MAX_PERMISSION_TITLE_CHARS),
    ...(data.toolCall?.kind ? { toolName: data.toolCall.kind } : {}),
    ...(inputPreview ? { inputPreview } : {}),
    options: (data.options ?? [])
      .filter(
        (option) =>
          typeof option.optionId === 'string' &&
          typeof option.kind === 'string' &&
          PERMISSION_KINDS.has(option.kind),
      )
      .map((option) => ({
        optionId: option.optionId!,
        name: option.name ?? option.optionId!,
        kind: option.kind as SessionAgentPermissionPrompt['options'][number]['kind'],
      })),
  };
}

// 【補足】qwen アダプターを生成する。sessionExists は既定でディスク上のセッションファイルの
// 有無を SessionService で調べる（worktreeRoot が設定されていればそれも渡す）。
export function createQwenAcpAdapter(
  options: QwenAcpAdapterOptions,
): AgentAdapter {
  const { bridge, workspaceCwd, agentId } = options;
  const idleCloseMs = options.idleCloseMs ?? QWEN_AGENT_SESSION_IDLE_CLOSE_MS;
  const cancelSettleMs = options.cancelSettleMs ?? QWEN_AGENT_CANCEL_SETTLE_MS;
  const sessionExists =
    options.sessionExists ??
    ((sessionId: string) => {
      const worktreeRoot = options.getWorktreeRoot?.();
      return new SessionService(workspaceCwd, {
        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
      }).sessionExists(sessionId);
    });

  const findSession = (sessionId: string) =>
    bridge
      .listWorkspaceSessions(workspaceCwd)
      .find((session) => session.sessionId === sessionId);

  // 【補足】ターン終了後にアイドルクローズを予約する。既存のタイマーは置き換える。
  // 発火時、そのセッションがプロンプト実行中なら閉じない。
  const scheduleIdleClose = (sessionId: string) => {
    const timers = timersFor(bridge);
    const previous = timers.get(sessionId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      const session = findSession(sessionId);
      if (!session || session.hasActivePrompt) return;
      void bridge.closeSession(sessionId).catch(() => {});
    }, idleCloseMs);
    timer.unref?.();
    timers.set(sessionId, timer);
  };

  const cancelIdleClose = (sessionId: string) => {
    const timers = timersFor(bridge);
    const timer = timers.get(sessionId);
    if (timer) clearTimeout(timer);
    timers.delete(sessionId);
  };

  /**
   * Attaches to, resumes or creates this agent's hidden session. True when
   * it was created, so it holds none of the earlier conversation.
   *
   * 日本語
   * このエージェントの隠しセッションにアタッチする、再開する、または作成する。新規作成した場合は
   * true を返す（それ以前の会話を何も持っていないため）。
   *
   * 【補足】判定の順序:
   * 1. ブリッジ上に生きていて、sourceType/sourceId がこのエージェントのもので、トークンも有効 → そのまま使う。
   * 2. そうでない生きたセッションは閉じる。
   * 3. ディスクにあれば resumeSession で再開、無ければ spawnOrAttach で新規作成。
   *    どちらも rotate() で発行した新しい session_send トークン付きの MCP サーバーを渡す。
   * 4. `options.sessionSend?.isCurrent() !== false` は「sessionSend 未指定（undefined）なら有効扱い」の意。
   */
  const ensureSession = async (sessionId: string): Promise<boolean> => {
    const live = findSession(sessionId);
    if (
      live &&
      live.sourceType === AGENT_SESSION_SOURCE_TYPE &&
      live.sourceId === agentId &&
      options.sessionSend?.isCurrent() !== false
    ) {
      return false;
    }
    // Opened by a person as an ordinary session (no persona, no agent
    // surface), or carrying a dead `session_send` token: close it and reload
    // it as the agent's.
    // 人間が通常のセッションとして開いた（ペルソナもエージェント向けの機能も無い）、または
    // 無効な `session_send` トークンを持っている: 閉じて、エージェントのものとして読み込み直す。
    if (live) await bridge.closeSession(sessionId);
    const sendServer = options.sessionSend?.rotate();
    const request = {
      workspaceCwd,
      sessionId,
      sourceType: AGENT_SESSION_SOURCE_TYPE,
      sourceId: agentId,
      ...(sendServer ? { mcpServers: [toAcpStdioServer(sendServer)] } : {}),
    };
    if (await sessionExists(sessionId)) {
      await bridge.resumeSession(request);
      return false;
    }
    await bridge.spawnOrAttach({ ...request, sessionScope: 'thread' });
    return true;
  };

  return {
    program: 'qwen',
    // 【補足】AgentAdapter.runTurn の実装。qwen ではオーケストレーターが事前に決めたネイティブ
    // セッション ID（決定的 ID）が必須で、無ければ即座に失敗を返す。
    async runTurn(
      input: AgentAdapterTurnInput,
    ): Promise<AgentAdapterTurnResult> {
      const sessionId = input.nativeSessionId;
      if (!sessionId) {
        return {
          status: 'failed',
          outputText: '',
          error:
            'The qwen adapter needs the planned native session id (sessionAgentNativeSessionId).',
        };
      }
      cancelIdleClose(sessionId);
      let created: boolean;
      try {
        created = await ensureSession(sessionId);
      } catch (error) {
        scheduleIdleClose(sessionId);
        return {
          status: 'failed',
          outputText: '',
          error: extractErrorMessage(error),
          nativeSessionId: sessionId,
        };
      }
      input.onEvent({ type: 'native_session', nativeSessionId: sessionId });

      // 【補足】ターン前のトークン累計。ターン後の値との差をこのランの使用量として報告する。
      const tokensBefore = await bridge
        .getSessionStatsStatus(sessionId)
        .then(sumTokens)
        .catch(() => undefined);

      // 【補足】このターンのプロンプトを識別する ID。イベントやターン状態をこの ID で絞り込み、
      // 同じセッションの別プロンプトのものを混ぜないようにする。
      // streamController はイベント購読（subscribeEvents）を終了させるための AbortController。
      const promptId = `session-agent:${randomUUID()}`;
      const streamController = new AbortController();
      let fullText = '';
      // Text after the last tool call: the deliverable when the turn
      // narrated its way through tools before answering.
      // TODO(multi-agent): confirm against real transcripts that the last
      // segment is the answer and not, e.g., a trailing status line.
      // 最後のツール呼び出し以降のテキスト: ターンがツールを使いながら経過を語ってから答えた場合、
      // これが成果物になる。
      // TODO(multi-agent): 実際のトランスクリプトで、最後の区間が回答であり、例えば末尾の
      // ステータス行などではないことを確認する。
      let segmentText = '';
      const steps = new Map<string, SessionAgentStep>();

      /**
       * Answers a permission request the run no longer waits on (stopped, or
       * ended) with ACP's `cancelled` outcome, which the bridge accepts
       * whatever the permission policy.
       *
       * 日本語
       * ランがもう待っていない（停止した、または終了した）権限リクエストに、ACP の `cancelled` 結果で
       * 答える。ブリッジは権限ポリシーにかかわらずこれを受け付ける。
       */
      const withdrawPermission = (requestId: string) => {
        try {
          bridge.respondToSessionPermission(
            sessionId,
            requestId,
            { outcome: { outcome: 'cancelled' } },
            options.permissionVoteContext?.(requestId),
          );
        } catch {
          // Already resolved, or the session is gone.
          // 既に解決済みか、セッションが消えている。
        }
      };

      // The orchestrator shows one permission at a time (a run's frame has
      // one slot), so overlapping requests are put to the person in turn;
      // one resolved elsewhere while queued is skipped.
      // オーケストレーターは権限を一度に 1 つしか表示しない（ランのフレームには枠が 1 つ）ので、
      // 重なったリクエストは順番に人間へ提示する。待機中に別の場所で解決されたものは飛ばす。
      // 【補足】「別の場所」とは、所有者が WebShell からこのセッションの権限に直接答えた場合などを指す【推測】。
      let permissionChain: Promise<void> = Promise.resolve();
      const settledElsewhere = new Set<string>();

      // 【補足】イベント購読ループ。`for await ... of` は非同期イテレーター（AsyncIterable）を
      // 1 件ずつ await しながら回す構文。即時実行の async 関数で包み、その Promise を follow として保持し、
      // finally で streamController.abort() の後に完了を待つ。
      // 処理するイベント: permission_request / permission_resolved / session_update
      // （agent_message_chunk → text_delta、agent_thought_chunk → thought_delta、tool_call(_update) → step）。
      const follow = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId, {
          signal: streamController.signal,
        })) {
          if (event.promptId !== promptId) continue;
          if (event.type === 'permission_request') {
            const prompt = toPermissionPrompt(
              event.data as Parameters<typeof toPermissionPrompt>[0],
            );
            if (!prompt) continue;
            // The turn is winding down after a stop: refuse it unannounced.
            // 停止後にターンが終息しつつある: 告知せずに拒否する。
            if (input.signal.aborted) {
              withdrawPermission(prompt.requestId);
              continue;
            }
            permissionChain = permissionChain
              .then(async () => {
                if (settledElsewhere.delete(prompt.requestId)) return;
                if (input.signal.aborted) {
                  withdrawPermission(prompt.requestId);
                  return;
                }
                input.onEvent({ type: 'permission_request', prompt });
                // Until the bridge accepts a vote: a refused one (policy,
                // unknown option) re-arms `awaitPermission` so the person can
                // answer again instead of the run hanging on a dead prompt.
                // `awaitPermission` rejects when the run is stopped or ends:
                // the request is then refused, so the turn can wind down.
                // ブリッジが投票を受け付けるまで繰り返す: 拒否された投票（ポリシー、未知の選択肢）は
                // `awaitPermission` を再度待ち受け、ランが無効なプロンプトで固まらずに人間がもう一度
                // 答えられるようにする。`awaitPermission` はランが停止または終了すると reject する:
                // その場合リクエストは拒否され、ターンが終息できる。
                for (;;) {
                  let optionId: string;
                  try {
                    optionId = await input.awaitPermission(prompt);
                  } catch {
                    withdrawPermission(prompt.requestId);
                    return;
                  }
                  let accepted = false;
                  try {
                    accepted = bridge.respondToSessionPermission(
                      sessionId,
                      prompt.requestId,
                      { outcome: { outcome: 'selected', optionId } },
                      options.permissionVoteContext?.(prompt.requestId),
                    );
                  } catch {
                    accepted = false;
                  }
                  if (accepted) return;
                  if (input.signal.aborted) {
                    withdrawPermission(prompt.requestId);
                    return;
                  }
                }
              })
              .catch(() => {});
            continue;
          }
          if (event.type === 'permission_resolved') {
            const requestId = (event.data as { requestId?: string }).requestId;
            if (requestId) {
              settledElsewhere.add(requestId);
              input.onEvent({ type: 'permission_resolved', requestId });
            }
            continue;
          }
          if (event.type !== 'session_update') continue;
          const data = event.data as {
            update?: SessionUpdateLike;
          } & SessionUpdateLike;
          const update = data.update ?? data;
          if (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content?.type === 'text'
          ) {
            const text = update.content.text ?? '';
            fullText += text;
            segmentText += text;
            if (text) input.onEvent({ type: 'text_delta', text });
          } else if (
            update.sessionUpdate === 'agent_thought_chunk' &&
            update.content?.type === 'text'
          ) {
            const text = update.content.text ?? '';
            if (text) input.onEvent({ type: 'thought_delta', text });
          } else if (
            (update.sessionUpdate === 'tool_call' ||
              update.sessionUpdate === 'tool_call_update') &&
            update.toolCallId
          ) {
            // 【補足】【推測】_meta.toolLifecycle だけを伝える更新（status も content も無い）は
            // ステップ表示に影響しないので読み飛ばす。
            // tool_call（新しいツール呼び出しの開始）が来たら segmentText をリセットし、
            // 「最後のツール呼び出し以降のテキスト」を取り直す。
            if (
              update._meta?.['toolLifecycle'] !== undefined &&
              update.status === undefined &&
              update.content === undefined
            )
              continue;
            if (update.sessionUpdate === 'tool_call') segmentText = '';
            const previous = steps.get(update.toolCallId);
            const step: SessionAgentStep = {
              id: update.toolCallId,
              title: (update.title || previous?.title || '').slice(
                0,
                MAX_STEP_TITLE_CHARS,
              ),
              status: stepStatus(update.status, previous?.status),
            };
            steps.set(update.toolCallId, step);
            input.onEvent({ type: 'step', step });
          }
        }
      })().catch(() => {
        // Stream loss is not a turn failure: the turn terminal comes from
        // getSessionTurnStatus below.
        // ストリームの喪失はターンの失敗ではない: ターンの終端は下の getSessionTurnStatus から得る。
      });

      // 【補足】ターンが終わったか: 状態が無い、別プロンプトのものになっている、または
      // completed / cancelled / error のいずれか。`Awaited<ReturnType<...>>` は
      // 「メソッドの戻り値の Promise を解いた型」を取り出すユーティリティ型の組み合わせ。
      const isTurnOver = (
        status: Awaited<
          ReturnType<QwenAcpAdapterBridge['getSessionTurnStatus']>
        >,
      ) =>
        !status ||
        status.promptId !== promptId ||
        status.state === 'completed' ||
        status.state === 'cancelled' ||
        status.state === 'error';

      const cancel = async (): Promise<AgentAdapterTurnResult> => {
        // Bounded: a child that never acknowledges must not hold the run.
        // 上限付き: 応答しない子プロセスがランを引き留めてはならない。
        // 【補足】delay の `{ ref: false }` はタイマーがイベントループを生かし続けないようにする指定。
        const deadline = Date.now() + cancelSettleMs;
        await Promise.race([
          bridge.cancelSession(sessionId).catch(() => {}),
          delay(cancelSettleMs, undefined, { ref: false }),
        ]);
        // Wait for the turn's terminal, so nothing it emits on the way down
        // (a late permission request is refused above) outlives the run.
        // ターンの終端を待ち、終息途中で出るもの（遅れて届く権限リクエストは上で拒否される）が
        // ランより長生きしないようにする。
        while (Date.now() < deadline) {
          const status = await bridge
            .getSessionTurnStatus(sessionId, undefined, promptId)
            .catch(() => undefined);
          if (isTurnOver(status)) break;
          await delay(TURN_POLL_MS);
        }
        return {
          status: 'cancelled',
          outputText: segmentText.trim() ? segmentText : fullText,
          nativeSessionId: sessionId,
        };
      };

      let result: AgentAdapterTurnResult;
      // Removed when the turn ends: the run's signal outlives it.
      // ターン終了時に取り除く: ランのシグナルはターンより長生きするため。
      let onStop: (() => void) | undefined;
      try {
        if (input.signal.aborted) {
          result = await cancel();
        } else {
          // The bridge settles `sendPrompt` only when the turn ends: hand it
          // the stop signal (it forwards the cancel to the child) and stop
          // waiting on it as soon as the run is stopped.
          // ブリッジはターンが終わったときにだけ `sendPrompt` を決着させる: 停止シグナルを渡し
          // （ブリッジがキャンセルを子に転送する）、ランが停止したらすぐにそれを待つのをやめる。
          const stopped = new Promise<'stopped'>((resolve) => {
            onStop = () => resolve('stopped');
            input.signal.addEventListener('abort', onStop, { once: true });
          });
          const sent = bridge.sendPrompt(
            sessionId,
            {
              sessionId,
              prompt: [
                {
                  type: 'text',
                  // The id is planned, so "resume" means it is on disk. A
                  // session created now (the transcript is gone) gets the
                  // conversation from the start, not the delta. Not reported
                  // as `resumeRejected`: this prompt covers the history, so
                  // the read cursor may advance past it.
                  // ID は事前に決められているので、「再開」はディスク上にあることを意味する。
                  // 今作成されたセッション（トランスクリプトが消えている）には、差分ではなく会話を
                  // 最初から渡す。`resumeRejected` としては報告しない: このプロンプトが履歴を含むので、
                  // 読み取りカーソルはそれより先に進めてよい。
                  text: created
                    ? (input.freshPrompt ?? input.prompt)
                    : input.prompt,
                },
              ],
            } as Parameters<QwenAcpAdapterBridge['sendPrompt']>[1],
            input.signal,
            { promptId },
          );
          const first = await Promise.race([
            sent.then(() => 'sent' as const),
            stopped,
          ]);
          // 【補足】ポーリングループ: TURN_POLL_MS ごとにターン状態を確認し、このプロンプトの
          // completed / cancelled / error を結果に変換する。停止されたら cancel() に切り替える。
          result = await (async (): Promise<AgentAdapterTurnResult> => {
            for (;;) {
              if (first === 'stopped' || input.signal.aborted) return cancel();
              const status = await bridge.getSessionTurnStatus(
                sessionId,
                undefined,
                promptId,
              );
              if (status?.promptId === promptId) {
                if (status.state === 'completed') {
                  // TODO(multi-agent): `resultText` is assumed to be the
                  // turn's final assistant text; verify, else keep the
                  // streamed segment.
                  // TODO(multi-agent): `resultText` はターンの最終的なアシスタントテキストだと
                  // 仮定している。確認すること。違うならストリームで受けた区間を使い続ける。
                  // 【補足】resultText が切り詰められている（resultTruncated）場合もストリーム側を使う。
                  const streamed = segmentText.trim() ? segmentText : fullText;
                  return {
                    status: 'completed',
                    outputText:
                      status.resultText && !status.resultTruncated
                        ? status.resultText
                        : streamed,
                    nativeSessionId: sessionId,
                  };
                }
                if (status.state === 'cancelled') {
                  return {
                    status: 'cancelled',
                    outputText: segmentText.trim() ? segmentText : fullText,
                    nativeSessionId: sessionId,
                  };
                }
                if (status.state === 'error') {
                  return {
                    status: 'failed',
                    outputText: fullText,
                    error: status.error?.message ?? 'Agent turn failed.',
                    nativeSessionId: sessionId,
                  };
                }
              }
              await delay(TURN_POLL_MS);
            }
          })();
        }
      } catch (error) {
        // A stopped turn's `sendPrompt` rejects (AbortError): still cancel.
        // 停止したターンの `sendPrompt` は reject する（AbortError）: それでもキャンセル処理を行う。
        result = input.signal.aborted
          ? await cancel()
          : {
              status: 'failed',
              outputText: fullText,
              error: extractErrorMessage(error),
              nativeSessionId: sessionId,
            };
      } finally {
        if (onStop) input.signal.removeEventListener('abort', onStop);
        streamController.abort();
        await follow;
        scheduleIdleClose(sessionId);
      }

      // 【補足】ターン後のトークン累計との差分を usage として通知し、結果にも付ける。
      // 累計が減っている（統計がリセットされた等）場合は報告しない。
      if (tokensBefore !== undefined) {
        const tokensAfter = await bridge
          .getSessionStatsStatus(sessionId)
          .then(sumTokens)
          .catch(() => undefined);
        if (tokensAfter !== undefined && tokensAfter >= tokensBefore) {
          const totalTokens = tokensAfter - tokensBefore;
          input.onEvent({ type: 'usage', totalTokens });
          result = { ...result, totalTokens };
        }
      }
      return result;
    },
  };
}

// 【補足】ACP の session_update 通知のうち、このアダプターが読むフィールドだけを表した型。
// ブリッジのイベントは `data.update` に包まれている場合とそうでない場合があるため、上で両方を受ける。
interface SessionUpdateLike {
  _meta?: Record<string, unknown>;
  sessionUpdate?: string;
  content?: { type?: string; text?: string };
  title?: string | null;
  toolCallId?: string;
  status?: string | null;
}
