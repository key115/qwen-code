/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 実際の TeamManager と FakeBackend をつなぐ、テスト用の入り口 TeamCoordinationHarness です。
 * 台本どおりに動くエージェントを起動し、メッセージや状態を待ち、終了時に後片付けするための補助メソッドを提供します。
 * @fileoverview TeamCoordinationHarness — top-level test helper
 * that wires a real TeamManager with a FakeBackend.
 *
 * Provides convenience methods for spawning scripted agents,
 * waiting for messages/statuses, and clean teardown.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { FakeAgent } from './fake-agent.js';
import { type FakeAgentScript } from './fake-agent.js';
import { FakeBackend } from './fake-backend.js';
import { TeamManager } from '../TeamManager.js';
import type { TeamFile } from '../types.js';
import type { AgentStatus } from '../../runtime/agent-types.js';
import { formatAgentId, sanitizeName } from '../teamHelpers.js';

/**
 * Options for creating a harness.
 *
 * 日本語
 * ハーネスを作成する際のオプションです。
 */
export interface HarnessOptions {
  teamName?: string;
  maxTeammates?: number;
}

/**
 * TeamCoordinationHarness — wires real TeamManager + FakeBackend
 * for deterministic integration testing.
 *
 * 日本語
 * TeamCoordinationHarness は実際の TeamManager と FakeBackend をつなぎ、結果を再現できる統合テストを行います。
 */
export class TeamCoordinationHarness {
  readonly teamManager: TeamManager;
  readonly backend: FakeBackend;
  readonly teamName: string;

  /**
   * Temp dir used as the global qwen dir for this harness.
   * Team files, task files, and mailboxes live under here.
   *
   * 日本語
   * このハーネス用の一時ディレクトリを、グローバルの qwen ディレクトリとして使います。チームファイル、タスクファイル、受信箱をここに置きます。
   */
  readonly tmpDir: string;

  private constructor(
    teamManager: TeamManager,
    backend: FakeBackend,
    teamName: string,
    tmpDir: string,
  ) {
    this.teamManager = teamManager;
    this.backend = backend;
    this.teamName = teamName;
    this.tmpDir = tmpDir;
  }

  /**
   * Create a new harness with a fresh temp directory, backend,
   * team file, and TeamManager.
   *
   * 日本語
   * 新しい一時ディレクトリ、バックエンド、チームファイル、TeamManager を用意してハーネスを作ります。
   */
  static async create(
    options?: HarnessOptions,
  ): Promise<TeamCoordinationHarness> {
    const teamName = options?.teamName ?? 'test-team';

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-harness-'));

    // Create team directory structure.
    //
    // 日本語
    // チームのディレクトリ構造を作ります。
    const teamDir = path.join(tmpDir, 'teams', teamName);
    const tasksDir = path.join(tmpDir, 'tasks', teamName);
    const inboxesDir = path.join(teamDir, 'inboxes');
    await fs.mkdir(teamDir, { recursive: true });
    await fs.mkdir(tasksDir, { recursive: true });
    await fs.mkdir(inboxesDir, { recursive: true });

    const teamFile: TeamFile = {
      name: teamName,
      createdAt: Date.now(),
      leadAgentId: formatAgentId('leader', teamName),
      members: [],
    };

    // Write initial team file.
    //
    // 日本語
    // 最初のチームファイルを書き込みます。
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify(teamFile, null, 2) + '\n',
      'utf-8',
    );

    const backend = new FakeBackend();
    await backend.init();

    const manager = new TeamManager(backend, teamFile);

    return new TeamCoordinationHarness(manager, backend, teamName, tmpDir);
  }

  // ─── Agent management ─────────────────────────────────
  //
  // 日本語
  // エージェントの管理

  /**
   * Spawn a teammate with an optional script.
   * Returns after the agent is spawned and the event bridge
   * is wired.
   *
   * 日本語
   * 必要に応じて動作を指定するスクリプトを渡し、チームメンバーを起動します。メンバーを起動し、イベントブリッジを接続した後で戻ります。
   */
  async spawnTeammate(
    name: string,
    script?: FakeAgentScript,
  ): Promise<FakeAgent> {
    const sanitized = sanitizeName(name);
    const agentId = formatAgentId(sanitized, this.teamName);

    // Pre-register the script so FakeBackend uses it.
    //
    // 日本語
    // FakeBackend が使えるよう、スクリプトを事前に登録します。
    if (script) {
      this.backend.setScript(agentId, script);
    }

    await this.teamManager.spawnTeammate({
      name,
      cwd: this.tmpDir,
    });

    const agent = this.backend.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent "${name}" (${agentId}) not found after spawn.`);
    }
    return agent;
  }

  /**
   * Get a FakeAgent by teammate name.
   *
   * 日本語
   * チームメンバー名で FakeAgent を取得します。
   */
  getAgent(name: string): FakeAgent {
    const sanitized = sanitizeName(name);
    const agentId = formatAgentId(sanitized, this.teamName);
    const agent = this.backend.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent "${name}" not found.`);
    }
    return agent;
  }

  // ─── Assertions / waiters ─────────────────────────────
  //
  // 日本語
  // 検証と待機の補助処理

  /**
   * Wait until agent has received at least n messages.
   *
   * 日本語
   * エージェントが少なくとも n 件のメッセージを受け取るまで待ちます。
   */
  async waitForMessages(name: string, n: number): Promise<void> {
    const agent = this.getAgent(name);
    await agent.waitForMessageCount(n);
  }

  /**
   * Wait until agent reaches the given status.
   * Rejects after timeoutMs (default 5000).
   *
   * 日本語
   * エージェントが指定の状態になるまで待ちます。timeoutMs（既定で 5000 ms）を過ぎると拒否します。
   */
  async waitForStatus(
    name: string,
    status: AgentStatus,
    timeoutMs = 5000,
  ): Promise<void> {
    const agent = this.getAgent(name);
    if (agent.getStatus() === status) return;

    await Promise.race([
      agent.waitForStatus(status),
      new Promise<never>((_, reject) => {
        setTimeout(
          () =>
            reject(
              new Error(
                `Timeout waiting for "${name}" to reach ` +
                  `${status} (current: ${agent.getStatus()})`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  }

  // ─── Cleanup ──────────────────────────────────────────
  //
  // 日本語
  // 後片付け

  async cleanup(): Promise<void> {
    await this.teamManager.cleanup();
    await fs.rm(this.tmpDir, {
      recursive: true,
      force: true,
    });
  }
}
