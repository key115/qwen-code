/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview A2A inbound on top of session multi-agent.
 *
 * Implements core's `A2ASessionPort` with the orchestrator's public API, the
 * bridge's session spawn and a read-only transcript read. An A2A task is one
 * agent run in a chat session created for the caller; the core A2A modules
 * own grants, idempotency and the caller-to-task mapping.
 *
 * The session is an ordinary chat session (`sourceType: 'default'`, like a
 * scheduled task's run session), so it is listed in WebShell as
 * "A2A · <caller>" and the workspace owner can read along and answer the
 * agent's tool approvals there — an A2A caller cannot. `sourceId` marks it
 * as A2A-created; it is attribution only, never what authorizes a caller
 * (that is the caller's mapping file). A session carrying a `sourceId` also
 * stays on the Legacy engine, which is the one that writes agent records.
 *
 * 日本語
 * セッション用マルチエージェント機能の上に載せた A2A（Agent-to-Agent）受信処理。
 *
 * core の `A2ASessionPort` を、オーケストレーターの公開 API、ブリッジのセッション生成、
 * 読み取り専用のトランスクリプト（会話記録）読み込みで実装する。A2A のタスク 1 件は、
 * 呼び出し元のために作られたチャットセッション内でのエージェント実行（ラン）1 回である。
 * 権限付与（grant）、冪等性、呼び出し元とタスクの対応付けは core 側の A2A モジュールが担う。
 *
 * セッションは通常のチャットセッション（`sourceType: 'default'`。スケジュールタスクの
 * 実行セッションと同様）なので、WebShell に "A2A · <caller>" として一覧表示され、
 * ワークスペースの所有者はそこで内容を読み、エージェントのツール承認に答えられる —
 * A2A の呼び出し元は承認できない。`sourceId` は A2A が作ったことを示す印だが、
 * 帰属表示のためだけのものであり、呼び出し元を認可する根拠には決してならない
 * （認可の根拠は呼び出し元のマッピングファイル）。`sourceId` を持つセッションは
 * Legacy エンジンに留まる。エージェントのレコードを書き込むのはそちらのエンジンだからである。
 */

// 【補足】このファイルの役割: core の A2A サーバー
// （packages/core/src/agents/workspace-agents/a2a-server.ts の A2ASessionPort）が要求する
// 「セッション操作の口（ポート）」を、CLI デーモン側の実装（AcpSessionBridge と
// SessionAgentOrchestrator）で満たすアダプター。いわゆるポート＆アダプター（ヘキサゴナル）構成で、
// core はデーモン実装に直接依存しない。
// - 主な呼び出し元: packages/cli/src/serve/routes/a2a.ts の defaultSessionPort()
//   （リクエストごとに createA2ASessionPort を呼んで生成する）。
// - 関連: ./orchestrator.ts（mention / snapshot / cancel）、
//   ../acp-session-bridge.ts（spawnOrAttach / killSession）、
//   packages/core/src/services/sessionService.ts（トランスクリプトの読み込み・削除）。

import { constants as fsConstants, promises as fsp } from 'node:fs';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  AGENT_MESSAGE_SUBTYPE,
  type AgentMessageRecordPayload,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  A2ASessionError,
  type A2ARecordedReply,
  type A2ASessionPort,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-server.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  SessionAgentError,
  type SessionAgentOrchestrator,
} from './orchestrator.js';

// 【補足】A2A 用セッションの sourceType / sourceId の接頭辞。sourceId は "a2a:<callerId>" になる。
export const A2A_SESSION_SOURCE_TYPE = 'default';
export const A2A_SESSION_SOURCE_ID_PREFIX = 'a2a:';

/**
 * Archived transcripts larger than this are refused, not read: the reply
 * lookup rejects (the poll fails) rather than take the run for unanswered.
 *
 * 日本語
 * これより大きいアーカイブ済みトランスクリプトは読まずに拒否する。返信の検索は
 * （ランを「未回答」と見なすのではなく）reject し、ポーリングが失敗する。
 */
const MAX_ARCHIVED_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export function a2aSessionSourceId(callerId: string): string {
  return `${A2A_SESSION_SOURCE_ID_PREFIX}${callerId}`;
}

/** The orchestrator surface A2A uses: public methods only. （A2A が使うオーケストレーターの面。公開メソッドのみ。） */
// 【補足】`Pick<T, K>` は型 T から K のプロパティだけを抜き出したユーティリティ型。
// 必要最小限の依存に絞ることで、テストでは小さな偽物を渡せる。
export type A2AOrchestrator = Pick<
  SessionAgentOrchestrator,
  'bridge' | 'mention' | 'snapshot' | 'cancel'
>;

export type A2ASessionBridge = Pick<
  AcpSessionBridge,
  'spawnOrAttach' | 'updateSessionMetadata' | 'killSession'
>;

/** The record fields a reply lookup reads. （返信の検索で読むレコードのフィールド。） */
export interface A2ATranscriptRecord {
  subtype?: string;
  timestamp?: string;
  systemPayload?: unknown;
}

export interface A2ASessionPortOptions {
  workspaceCwd: string;
  /**
   * The workspace's own session runtime dir (`sessionRuntimeBaseDir`), where
   * its transcripts are. Without it the process default is used, which is
   * the primary workspace's.
   *
   * 日本語
   * そのワークスペース固有のセッション実行時ディレクトリ（`sessionRuntimeBaseDir`）。
   * トランスクリプトはここにある。省略するとプロセスの既定値（プライマリワークスペースのもの）が使われる。
   */
  runtimeBaseDir?: string;
  /** The workspace runtime's current bridge. （ワークスペースランタイムの現在のブリッジ。） */
  bridge: A2ASessionBridge;
  /**
   * The workspace's orchestrator (`getSessionAgentOrchestrator`), never one
   * created here: `ensureSessionAgentOrchestrator` from a second caller would
   * build it without the session-agent routes' options. Undefined while
   * collaboration is starting or off.
   *
   * 日本語
   * ワークスペースのオーケストレーター（`getSessionAgentOrchestrator` で取得したもの）。
   * ここで生成してはならない: 2 つ目の呼び出し元から `ensureSessionAgentOrchestrator` を
   * 呼ぶと、セッションエージェント用ルートのオプション無しで構築されてしまう。
   * コラボレーション機能の起動中や無効時は undefined。
   */
  orchestrator: A2AOrchestrator | undefined;
  /** Test seam: a session's records, active or archived. （テスト用の差し込み口: アクティブまたはアーカイブ済みセッションのレコードを返す。） */
  loadRecords?: (
    sessionId: string,
  ) => Promise<readonly A2ATranscriptRecord[] | undefined>;
}

// 【補足】呼び出しごとに SessionService を生成するヘルパー。runtimeBaseDir が未指定なら
// オプションを空にして既定ディレクトリを使わせる。
function sessionService(workspaceCwd: string, runtimeBaseDir?: string) {
  return new SessionService(
    workspaceCwd,
    runtimeBaseDir !== undefined ? { runtimeBaseDir } : {},
  );
}

// 【補足】既定のレコード読み込み関数を返す（クロージャー）。手順:
// 1. アクティブなセッションを loadSession で読む。無ければアーカイブ済みを
//    サイズ上限付きで loadArchivedSession で読む（`??` は左辺が null/undefined のときだけ右辺を評価）。
// 2. どちらかで読めればメッセージ配列を返す。
// 3. 読めなかった場合、ファイルが「存在しない」のか「存在するが読めない」のかを
//    fsp.access で判別し、後者なら A2ASessionError('unavailable') を投げる。
function defaultLoadRecords(workspaceCwd: string, runtimeBaseDir?: string) {
  return async (
    sessionId: string,
  ): Promise<readonly A2ATranscriptRecord[] | undefined> => {
    const service = sessionService(workspaceCwd, runtimeBaseDir);
    const data =
      (await service.loadSession(sessionId)) ??
      (await service.loadArchivedSession(sessionId, {
        maxBytes: MAX_ARCHIVED_TRANSCRIPT_BYTES,
      }));
    if (data) return data.conversation.messages;
    // `loadSession` folds every non-ENOENT read error into "no records", so a
    // transcript that is there but unreadable would read as "no reply" and the
    // caller would settle a finished run on it. The port's contract is to
    // reject instead, so the distinction is made here; ENOENT stays "no
    // transcript yet" (the path helper's own documented reading of it).
    // `loadSession` は ENOENT 以外の読み込みエラーをすべて「レコード無し」に畳み込むため、
    // 存在するが読めないトランスクリプトが「返信無し」と読まれ、呼び出し元が完了済みのランを
    // それに基づいて確定させてしまう。ポートの契約は「その場合は reject する」なので、
    // ここで区別する。ENOENT は「まだトランスクリプトが無い」のまま扱う
    // （パスヘルパー自身が文書化している解釈）。
    try {
      await fsp.access(
        service.getSessionTranscriptPath(sessionId),
        fsConstants.R_OK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new A2ASessionError(
        'unavailable',
        `The transcript for session ${sessionId} could not be read.`,
      );
    }
    return undefined;
  };
}

// 【補足】型ガード（戻り値型 `value is ...`）。true を返した分岐内では TypeScript が
// value をオブジェクト（配列・null 以外）として扱える。Java の instanceof + キャストに近い。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `agent_message` payload of `record` when it is `runId`'s reply. （`record` が `runId` の返信である場合に、その `agent_message` ペイロードを返す。） */
// 【補足】subtype が agent_message で、payload の runId が一致し、displayText と status が
// 文字列であるものだけを返信と認める。`as unknown as T` は検証済みであることを前提とした
// 二段キャスト（直接キャストできない型同士でも通すための書き方）。
function replyPayload(
  record: A2ATranscriptRecord,
  runId: string,
): AgentMessageRecordPayload | undefined {
  if (record.subtype !== AGENT_MESSAGE_SUBTYPE) return undefined;
  const payload = record.systemPayload;
  if (
    !isRecord(payload) ||
    payload['runId'] !== runId ||
    typeof payload['displayText'] !== 'string' ||
    typeof payload['status'] !== 'string'
  ) {
    return undefined;
  }
  return payload as unknown as AgentMessageRecordPayload;
}

/**
 * Maps an orchestrator refusal: a 4xx is the request's fault (no such agent
 * to address, a managed session, a malformed post) and is a refusal to the
 * caller; a 503 is retryable. Anything else stays an internal failure, which
 * the transport logs without telling the caller.
 *
 * 日本語
 * オーケストレーターの拒否を変換する: 4xx はリクエスト側の落ち度（宛先のエージェントが無い、
 * 管理対象セッション、不正な投稿）であり呼び出し元への「拒否（refused）」とする。
 * 503 は再試行可能（unavailable）。それ以外は内部エラーのままにし、トランスポート層が
 * 呼び出し元には知らせずにログに記録する。
 */
function mapOrchestratorError(error: unknown): unknown {
  if (!(error instanceof SessionAgentError)) return error;
  if (error.status === 503) {
    return new A2ASessionError('unavailable', error.message);
  }
  if (error.status >= 400 && error.status < 500) {
    return new A2ASessionError('refused', error.message);
  }
  return error;
}

// 【補足】A2ASessionPort の実装オブジェクトを生成する。各メソッドは core の A2A サーバーから
// 呼ばれる（タスク作成 → createSession → mention、ポーリング → liveRun / recordedReply、
// キャンセル → cancel、失敗時の後始末 → discardSession）。
export function createA2ASessionPort(
  options: A2ASessionPortOptions,
): A2ASessionPort {
  const { workspaceCwd, bridge, orchestrator } = options;
  const loadRecords =
    options.loadRecords ??
    defaultLoadRecords(workspaceCwd, options.runtimeBaseDir);

  /** The orchestrator, when it runs on this runtime's bridge. （このランタイムのブリッジ上で動いている場合のオーケストレーター。） */
  // 【補足】Object.is で参照の同一性を比べ、ブリッジが置き換えられた（デーモン内でランタイムが
  // 再構築された）後の古いオーケストレーターを使わないようにする。条件を満たさなければ
  // 'unavailable'（再試行可能）として拒否する。
  const current = (): A2AOrchestrator => {
    if (!orchestrator || !Object.is(orchestrator.bridge, bridge)) {
      throw new A2ASessionError(
        'unavailable',
        'Workspace agents are not running.',
      );
    }
    return orchestrator;
  };

  return {
    async createSession({ callerId, title }) {
      current();
      // TODO(multi-agent): confirm on a live daemon that a session whose
      // first record is an `agent_mention` (no prompt has run in it) gets its
      // transcript written and shows up in the WebShell session list.
      // TODO(multi-agent): 最初のレコードが `agent_mention`（そのセッションでプロンプトが
      // 一度も実行されていない）であるセッションについて、トランスクリプトが書き込まれ
      // WebShell のセッション一覧に表示されることを、実際のデーモンで確認する。
      // 【補足】sessionScope: 'thread' で新しいセッションを生成し、sourceId で A2A 由来と記録する。
      const session = await bridge.spawnOrAttach({
        workspaceCwd,
        sessionScope: 'thread',
        sourceType: A2A_SESSION_SOURCE_TYPE,
        sourceId: a2aSessionSourceId(callerId),
      });
      try {
        bridge.updateSessionMetadata(session.sessionId, {
          displayName: title,
          titleSource: 'auto',
        });
      } catch {
        // The session still works under its generated id.
        // 表示名の設定に失敗しても、セッションは生成された ID のまま動作する。
      }
      return session.sessionId;
    },

    async discardSession(sessionId) {
      // Only a session nobody attached to; its transcript goes with it.
      // 誰もアタッチしていないセッションだけを対象とし、そのトランスクリプトも一緒に削除する。
      // 【補足】requireZeroAttaches: true により、所有者が WebShell で開いているセッションは消さない。
      if (await bridge.killSession(sessionId, { requireZeroAttaches: true })) {
        await sessionService(
          workspaceCwd,
          options.runtimeBaseDir,
        ).removeSession(sessionId);
      }
    },

    async mention(sessionId, input) {
      try {
        const result = await current().mention(sessionId, input);
        return {
          runs: result.runs.map((run) => ({
            runId: run.runId,
            agentId: run.agentId,
          })),
        };
      } catch (error) {
        throw mapOrchestratorError(error);
      }
    },

    async liveRun(sessionId, runId) {
      // Snapshot frames: live runs, and finished ones the orchestrator has
      // not settled (reply record pending, or retryable after a restart).
      // One left over from a replaced bridge no longer owns the session.
      // スナップショットのフレームに含まれるのは、実行中のランと、オーケストレーターがまだ
      // 確定させていない終了済みのラン（返信レコードの書き込み待ち、または再起動後に再試行可能）。
      // 置き換えられたブリッジの残りのオーケストレーターは、もはやセッションを所有していない。
      // 【補足】current() と違い、ここでは例外ではなく undefined を返す（ポーリング側は
      // 次に recordedReply を見に行く）。返却オブジェクトは値があるフィールドだけを含める。
      if (!orchestrator || !Object.is(orchestrator.bridge, bridge)) {
        return undefined;
      }
      const frame = (await orchestrator.snapshot(sessionId)).find(
        (candidate) => candidate.runId === runId,
      );
      if (!frame) return undefined;
      return {
        status: frame.status,
        activityAt: frame.activityAt,
        ...(frame.error ? { error: frame.error } : {}),
        ...(frame.totalTokens !== undefined
          ? { totalTokens: frame.totalTokens }
          : {}),
        ...(frame.recorded !== undefined ? { recorded: frame.recorded } : {}),
        ...(frame.retryable ? { retryable: true } : {}),
      };
    },

    async recordedReply(
      sessionId,
      runId,
    ): Promise<A2ARecordedReply | undefined> {
      // 【補足】最新の返信を得るため、レコード配列を末尾から逆順に走査する。
      // timestamp を解析できた場合のみ `at`（エポックミリ秒）を付ける。
      const records = await loadRecords(sessionId);
      if (!records) return undefined;
      for (let index = records.length - 1; index >= 0; index--) {
        const record = records[index]!;
        const payload = replyPayload(record, runId);
        if (!payload) continue;
        const at = record.timestamp ? Date.parse(record.timestamp) : NaN;
        return { payload, ...(Number.isFinite(at) ? { at } : {}) };
      }
      return undefined;
    },

    async cancel(sessionId, runId) {
      try {
        return await current().cancel(sessionId, runId);
      } catch (error) {
        throw mapOrchestratorError(error);
      }
    },
  };
}
