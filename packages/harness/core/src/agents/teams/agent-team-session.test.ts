/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config が持つ「セッション単位のエージェントチーム」のライフサイクル
// （config/config.ts の initializeAgentTeamSession / waitForAgentTeamSession / cleanupAgentTeamSessions）を、
// 実際の名簿ファイルを使って検証する結合寄りのテスト。
// チームメイトを起動する前にチームが作られていること、終了時にチームが削除されることを保証する。
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_AGENT_TEAMS } from '../../config/brand.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { _resetConfigHomeDirCache } from '../../utils/paths.js';
import { deriveSessionTeamName } from './agent-teams-feature.js';
import { readAgentTeamConfig } from './agent-team-runtime.js';

describe('Agent Team session lifecycle', () => {
  let tempDir: string;

  // 【補足】一時ディレクトリを設定ディレクトリにし、ENV_AGENT_TEAMS=1 でエージェントチーム機能を有効化する。
  // 機能が無効だと initialize/wait は何もせず undefined を返すため、ライフサイクルを検証できない。
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-team-session-'));
    vi.stubEnv(ENV_CONFIG_DIR, tempDir);
    vi.stubEnv(ENV_AGENT_TEAMS, '1');
    _resetConfigHomeDirCache();
  });

  // 【補足】環境変数を元に戻し、パスのキャッシュをクリアし、一時ディレクトリを削除する。
  afterEach(async () => {
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】チームのライフサイクル全体を順に検証する:
  //   1. チーム名はセッション ID から導出され（'session-' + 英数字の先頭 8 文字）、タスクリスト ID と一致する
  //      （チームとタスクリストを同じ名前で共有するため）
  //   2. 初期化前に waitForAgentTeamSession() を呼ぶと 'is not initialized' で失敗する
  //      （チームメイトの起動はチーム作成後でなければならない）
  //   3. 初期化後は wait がチーム名で解決し、名簿にはリーダー（team-lead）だけが running で登録されている
  //   4. cleanupAgentTeamSessions() でチームの名簿が削除される（読むと null）
  it('creates the team before teammate registration and removes it on cleanup', async () => {
    const config = makeFakeConfig({ sessionId: 'session-root-1234' });
    const teamName = deriveSessionTeamName(config.getSessionId());

    expect(config.getTaskStore().taskListId).toBe(teamName);

    await expect(config.waitForAgentTeamSession()).rejects.toThrow(
      'is not initialized',
    );
    await expect(config.initializeAgentTeamSession()).resolves.toBe(teamName);
    await expect(config.waitForAgentTeamSession()).resolves.toBe(teamName);
    await expect(readAgentTeamConfig(teamName)).resolves.toMatchObject({
      name: teamName,
      leadSessionId: config.getSessionId(),
      members: [
        expect.objectContaining({
          name: 'team-lead',
          status: 'running',
        }),
      ],
    });

    await config.cleanupAgentTeamSessions();
    await expect(readAgentTeamConfig(teamName)).resolves.toBeNull();
  });
});
