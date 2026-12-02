/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { isNodeError } from '../../utils/errors.js';
import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import { uiTelemetryService } from '../../telemetry/uiTelemetry.js';
import type {
  ArenaAgentStats,
  ArenaControlSignal,
  ArenaStatusFile,
} from './types.js';
import { safeAgentId } from './types.js';
import { AgentStatus } from '../runtime/agent-types.js';

const debugLogger = createDebugLogger('ARENA_AGENT_CLIENT');

const AGENTS_SUBDIR = 'agents';
const CONTROL_SUBDIR = 'control';

/**
 * ArenaAgentClient is used by child agent processes to communicate
 * their status back to the main ArenaManager process via file-based IPC.
 *
 * Status files are written to a centralized arena session directory:
 *   `<arenaSessionDir>/agents/<safeAgentId>.json`
 *
 * Control signals are read from:
 *   `<arenaSessionDir>/control/<safeAgentId>.json`
 *
 * It self-activates based on the ARENA_AGENT_ID environment variable.
 * When running outside an Arena session, `ArenaAgentClient.create()`
 * returns null.
 *
 * 日本語
 * ArenaAgentClient は、子のエージェントプロセスから ArenaManager のメインプロセスへ状態を伝える、ファイルを使ったプロセス間通信を担います。
 * 状態ファイルはアリーナセッションの <arenaSessionDir>/agents/<safeAgentId>.json にまとめます。
 * 制御シグナルは <arenaSessionDir>/control/<safeAgentId>.json から読みます。
 * ARENA_AGENT_ID 環境変数が設定されていれば自動で有効になります。Arena セッションの外から呼んだ ArenaAgentClient.create() は null を返します。
 */
export class ArenaAgentClient {
  private readonly agentsDir: string;
  private readonly controlDir: string;
  private readonly statusFilePath: string;
  private readonly controlFilePath: string;
  private readonly startTimeMs: number;
  private initialized = false;

  /**
   * Static factory - returns an instance if ARENA_AGENT_ID, ARENA_SESSION_ID,
   * and ARENA_SESSION_DIR env vars are present, null otherwise.
   *
   * 日本語
   * 静的ファクトリーです。環境変数 ARENA_AGENT_ID、ARENA_SESSION_ID、ARENA_SESSION_DIR がそろっていればインスタンスを返し、そろっていなければ null を返します。
   */
  static create(): ArenaAgentClient | null {
    const agentId = process.env['ARENA_AGENT_ID'];
    const sessionId = process.env['ARENA_SESSION_ID'];
    const sessionDir = process.env['ARENA_SESSION_DIR'];

    if (!agentId || !sessionId || !sessionDir) {
      return null;
    }

    return new ArenaAgentClient(agentId, sessionDir);
  }

  constructor(
    private readonly agentId: string,
    arenaSessionDir: string,
  ) {
    const safe = safeAgentId(agentId);
    this.agentsDir = path.join(arenaSessionDir, AGENTS_SUBDIR);
    this.controlDir = path.join(arenaSessionDir, CONTROL_SUBDIR);
    this.statusFilePath = path.join(this.agentsDir, `${safe}.json`);
    this.controlFilePath = path.join(this.controlDir, `${safe}.json`);
    this.startTimeMs = Date.now();
  }

  /**
   * Initialize the agents/ and control/ directories under the arena session
   * dir. Called automatically on first use if not invoked explicitly.
   *
   * 日本語
   * アリーナのセッションディレクトリに agents/ と control/ を初期化します。明示的に呼ばなければ、最初に使うときに自動で呼びます。
   */
  async init(): Promise<void> {
    await fs.mkdir(this.agentsDir, { recursive: true });
    await fs.mkdir(this.controlDir, { recursive: true });
    this.initialized = true;
    debugLogger.info(
      `ArenaAgentClient initialized for agent ${this.agentId} at ${this.agentsDir}`,
    );
  }

  /**
   * Write current status to the per-agent status file using atomic write
   * (write to temp file then rename).
   *
   * Stats are derived automatically from uiTelemetryService which is the
   * canonical source for token counts, tool calls, and API request counts.
   *
   * 日本語
   * 現在の状態を、エージェントごとのファイルへ不可分に書き込みます。一時ファイルへ書いてから名前を変更します。
   * トークン数、ツール呼び出し数、API リクエスト数の正式な集計元である uiTelemetryService から統計を自動で取得します。
   */
  async updateStatus(currentActivity?: string): Promise<void> {
    await this.ensureInitialized();

    const stats = this.getStatsFromTelemetry();

    const statusFile: ArenaStatusFile = {
      agentId: this.agentId,
      status: AgentStatus.RUNNING,
      updatedAt: Date.now(),
      rounds: stats.rounds,
      currentActivity,
      stats,
      finalSummary: null,
      error: null,
    };

    await atomicWriteJSON(this.statusFilePath, statusFile);
  }

  /**
   * Read and delete control.json (consume-once pattern).
   * Returns null if no control signal is pending.
   *
   * 日本語
   * control.json を読み、一度だけ消費するため削除します。保留中の制御シグナルがなければ null を返します。
   */
  async checkControlSignal(): Promise<ArenaControlSignal | null> {
    await this.ensureInitialized();

    try {
      const content = await fs.readFile(this.controlFilePath, 'utf-8');
      // Parse before deleting so a corrupted file isn't silently consumed
      //
      // 日本語
      // 削除前に解析し、破損したファイルが通知なしに取り込まれないようにします。
      const signal = JSON.parse(content) as ArenaControlSignal;
      await fs.unlink(this.controlFilePath);
      return signal;
    } catch (error: unknown) {
      // File doesn't exist = no signal pending
      //
      // 日本語
      // ファイルが存在しなければ、保留中のシグナルはありません。
      if (isNodeError(error) && error.code === 'ENOENT') {
        return null;
      }
      // Re-throw permission errors so they surface immediately
      //
      // 日本語
      // 権限エラーは投げ直し、すぐに表面化させます。
      if (isNodeError(error) && error.code === 'EACCES') {
        throw error;
      }
      debugLogger.error('Error reading control signal:', error);
      return null;
    }
  }

  /**
   * Report that the agent has completed the current task successfully.
   * This is the primary signal to the main process that the agent is done working.
   *
   * 日本語
   * 現在のタスクが成功し、作業が完了したことを報告します。メインプロセスに完了を伝える主なシグナルです。
   */
  async reportCompleted(finalSummary?: string): Promise<void> {
    await this.ensureInitialized();

    const stats = this.getStatsFromTelemetry();

    const statusFile: ArenaStatusFile = {
      agentId: this.agentId,
      status: AgentStatus.COMPLETED,
      updatedAt: Date.now(),
      rounds: stats.rounds,
      stats,
      finalSummary: finalSummary ?? null,
      error: null,
    };

    await atomicWriteJSON(this.statusFilePath, statusFile);
  }

  /**
   * Report that the agent hit an error (API/auth/rate-limit, loop, etc.).
   *
   * 日本語
   * エージェントで API、認証、レート制限、ループなどのエラーが発生したことを報告します。
   */
  async reportError(errorMessage: string): Promise<void> {
    await this.ensureInitialized();

    const stats = this.getStatsFromTelemetry();

    const statusFile: ArenaStatusFile = {
      agentId: this.agentId,
      status: AgentStatus.FAILED,
      updatedAt: Date.now(),
      rounds: stats.rounds,
      stats,
      finalSummary: null,
      error: errorMessage,
    };

    await atomicWriteJSON(this.statusFilePath, statusFile);
  }

  /**
   * Report that the agent's current request was cancelled by the user.
   *
   * 日本語
   * ユーザーがエージェントの現在の要求をキャンセルしたことを報告します。
   */
  async reportCancelled(): Promise<void> {
    await this.ensureInitialized();

    const stats = this.getStatsFromTelemetry();

    const statusFile: ArenaStatusFile = {
      agentId: this.agentId,
      status: AgentStatus.CANCELLED,
      updatedAt: Date.now(),
      rounds: stats.rounds,
      stats,
      finalSummary: null,
      error: null,
    };

    await atomicWriteJSON(this.statusFilePath, statusFile);
  }

  /**
   * Build ArenaAgentStats from uiTelemetryService metrics
   *
   * 日本語
   * uiTelemetryService の計測値から ArenaAgentStats を組み立てます。
   */
  private getStatsFromTelemetry(): ArenaAgentStats {
    const metrics = uiTelemetryService.getMetrics();

    let rounds = 0;
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    for (const model of Object.values(metrics.models)) {
      rounds += model.api.totalRequests;
      totalTokens += model.tokens.total;
      inputTokens += model.tokens.prompt;
      outputTokens += model.tokens.candidates;
    }

    return {
      rounds,
      totalTokens,
      inputTokens,
      outputTokens,
      durationMs: Date.now() - this.startTimeMs,
      toolCalls: metrics.tools.totalCalls,
      successfulToolCalls: metrics.tools.totalSuccess,
      failedToolCalls: metrics.tools.totalFail,
    };
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.init();
    }
  }
}
