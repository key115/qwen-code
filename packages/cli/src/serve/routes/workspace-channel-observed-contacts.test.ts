/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-channel-observed-contacts.ts の registerWorkspaceChannelObservedContactRoutes() が登録する
// 「観測済みチャネル連絡先」API（GET /workspace/channel/observed-contacts と GET /workspaces/:workspace/channel/observed-contacts）のテスト。
// チャネル（DingTalk・Telegram 等）でデーモンが実際に見かけたユーザー・グループ・トピックを ObservedChannelContactStore が
// ワークスペースごとのファイルに記録しており、このルートはそれを UI（宛先選択など【推測】）向けに返す。
// QWEN_HOME を一時ディレクトリに向けて本物のストアでファイルを書き、ワークスペースの選択・信頼・世代（generation）・
// 鮮度フィルター・壊れたファイル時のエラー応答を検証する。本番の登録元は packages/cli/src/serve/server.ts。
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonObservedContactsPath } from '../../commands/channel/runtime.js';
import { ObservedChannelContactStore } from '../../commands/channel/observed-contact-store.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceChannelObservedContactRoutes } from './workspace-channel-observed-contacts.js';

// 【補足】テスト用の偽ランタイム（workspaceId が 'primary' ならプライマリ）。ルートが使う項目だけを持つ。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted = true,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
  } as WorkspaceRuntime;
}

// 【補足】偽ランタイム一覧から本物のワークスペースレジストリを作る。
function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

describe('workspace observed channel contact routes', () => {
  let qwenHome: string;
  let previousQwenHome: string | undefined;

  // 【補足】各テストで QWEN_HOME を一時ディレクトリに切り替え、afterEach でモックと環境変数を戻して一時ディレクトリを削除する。
  beforeEach(async () => {
    previousQwenHome = process.env['QWEN_HOME'];
    qwenHome = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-observed-contact-routes-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    await fsp.rm(qwenHome, { recursive: true, force: true });
  });

  // 【補足】直接やり取りしたユーザー（グループに属さない観測）は users に、グループ/トピック内で観測したユーザーは
  // groups[].users と groups[].topics[].users に入る階層構造で返し、別ワークスペース（secondary）の連絡先は含めないことを検証。
  it('returns complete direct users and observed group/topic membership', async () => {
    const primary = runtime('primary', '/work/main');
    const secondary = runtime('secondary', '/work/secondary');
    new ObservedChannelContactStore(
      daemonObservedContactsPath(primary.workspaceCwd),
    ).observe('dingtalk-main', {
      user: { id: 'direct-primary', label: 'Direct Primary' },
    });
    new ObservedChannelContactStore(
      daemonObservedContactsPath(primary.workspaceCwd),
    ).observe('dingtalk-main', {
      user: { id: 'user-primary', label: 'Primary User' },
      group: { id: 'group-primary', label: 'group-primary' },
      topic: { id: 'topic-primary', label: 'topic-primary' },
    });
    new ObservedChannelContactStore(
      daemonObservedContactsPath(secondary.workspaceCwd),
    ).observe('dingtalk-main', {
      user: { id: 'user-secondary', label: 'Secondary User' },
    });
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary, secondary]),
    });

    const response = await request(app).get(
      '/workspace/channel/observed-contacts',
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      users: [
        {
          channelName: 'dingtalk-main',
          id: 'direct-primary',
          label: 'Direct Primary',
          lastObservedAt: expect.any(String),
        },
      ],
      groups: [
        {
          channelName: 'dingtalk-main',
          id: 'group-primary',
          label: 'group-primary',
          lastObservedAt: expect.any(String),
          users: [
            {
              id: 'user-primary',
              label: 'Primary User',
              lastObservedAt: expect.any(String),
            },
          ],
          topics: [
            {
              id: 'topic-primary',
              label: 'topic-primary',
              lastObservedAt: expect.any(String),
              users: [
                {
                  id: 'user-primary',
                  label: 'Primary User',
                  lastObservedAt: expect.any(String),
                },
              ],
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(response.body)).not.toContain('user-secondary');
  });

  // 【補足】/workspaces/secondary/... は信頼済みの secondary のファイルだけを読み、連絡先ファイルが存在しない primary では
  // エラーではなく空のグラフ（users: [], groups: []）を返すことを検証。
  it('selects an exact trusted workspace and returns an empty graph for no file', async () => {
    const primary = runtime('primary', '/work/main');
    const secondary = runtime('secondary', '/work/secondary');
    new ObservedChannelContactStore(
      daemonObservedContactsPath(secondary.workspaceCwd),
    ).observe('telegram-team', {
      user: { id: '42', label: 'Ada' },
    });
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary, secondary]),
    });

    const selected = await request(app).get(
      '/workspaces/secondary/channel/observed-contacts',
    );
    const empty = await request(app).get(
      '/workspace/channel/observed-contacts',
    );

    expect(selected.status).toBe(200);
    expect(selected.body.users[0]).toMatchObject({
      channelName: 'telegram-team',
      label: 'Ada',
      id: '42',
    });
    expect(empty.body).toEqual({ users: [], groups: [] });
  });

  // 【補足】Conversations 用ランタイム（provenance: 'live-conversation'）では、稼働確認のゲートが無いので安全側に倒し、
  // 内部の連絡先を読まずに 503 conversation_runtime_unavailable を返すことを検証。
  it('fails closed before internal contact reads when the activity gate is absent', async () => {
    const primary = runtime('primary', '/work/main');
    const live = {
      ...runtime('conversations', '/work/Conversations'),
      provenance: 'live-conversation' as const,
    };
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary, live]),
    });

    const response = await request(app).get(
      '/workspaces/conversations/channel/observed-contacts',
    );

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('conversation_runtime_unavailable');
  });

  // 【補足】従来形式のルート（/workspace/...）でも、現在のプライマリワークスペースが未信頼（isWorkspaceTrusted が false）なら
  // 403 untrusted_workspace で拒否することを検証。
  it('rejects legacy reads when the live primary workspace is untrusted', async () => {
    const primary = runtime('primary', '/work/main');
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary]),
      isWorkspaceTrusted: () => false,
    });

    const response = await request(app).get(
      '/workspace/channel/observed-contacts',
    );

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
  });

  // 【補足】ランタイムの世代が既に閉じている場合（再起動や置き換え後の古い世代）、従来形式・ワークスペース指定のどちらのルートも
  // 503 workspace_runtime_unavailable を返すことを検証。captureGenerationAssertion はリクエスト受付時点の世代確認関数を捕まえる仕組み。
  it('rejects reads captured from closed runtime generations', async () => {
    const primaryGuard = createWorkspaceGenerationGuard();
    const secondaryGuard = createWorkspaceGenerationGuard();
    primaryGuard.close();
    secondaryGuard.close();
    const primary = runtime('primary', '/work/main');
    const secondary = {
      ...runtime('secondary', '/work/secondary'),
      generationGuard: secondaryGuard,
    };
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary, secondary]),
      captureGenerationAssertion: () => () => primaryGuard.assertOpen(),
    });

    const [legacy, qualified] = await Promise.all([
      request(app).get('/workspace/channel/observed-contacts'),
      request(app).get('/workspaces/secondary/channel/observed-contacts'),
    ]);

    for (const response of [legacy, qualified]) {
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('workspace_runtime_unavailable');
    }
  });

  // 【補足】鮮度クエリ freshWithinSeconds の検証: 正の整数で上限（1 年 = 31,536,000 秒）以内なら有効、
  // 0・数値以外・複数指定・上限超えは 400 invalid_freshness で拒否することを検証。
  it('validates freshness bounds and query shape', async () => {
    const primary = runtime('primary', '/work/main');
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary]),
    });

    const valid = await request(app).get(
      '/workspace/channel/observed-contacts?freshWithinSeconds=60',
    );
    const zero = await request(app).get(
      '/workspace/channel/observed-contacts?freshWithinSeconds=0',
    );
    const nonNumeric = await request(app).get(
      '/workspace/channel/observed-contacts?freshWithinSeconds=recent',
    );
    const repeated = await request(app).get(
      '/workspace/channel/observed-contacts?freshWithinSeconds=60&freshWithinSeconds=120',
    );
    const tooLarge = await request(app).get(
      '/workspace/channel/observed-contacts?freshWithinSeconds=31536001',
    );

    expect(valid.status).toBe(200);
    for (const invalid of [zero, nonNumeric, repeated, tooLarge]) {
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_freshness');
    }
  });

  // 【補足】鮮度の既定値は 7 日で、8 日前に観測した連絡先は既定では返らず、9 日（777,600 秒）の窓を指定すると返ることを検証。
  // ストアの now を差し替えて「8 日前に観測した」記録を作っている。
  it('defaults freshness to seven days', async () => {
    const primary = runtime('primary', '/work/main');
    new ObservedChannelContactStore(
      daemonObservedContactsPath(primary.workspaceCwd),
      { now: () => new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) },
    ).observe('telegram', {
      user: { id: 'stale-default-user', label: 'Stale Default User' },
    });
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary]),
    });

    const defaultWindow = await request(app).get(
      '/workspace/channel/observed-contacts',
    );
    const widerWindow = await request(app).get(
      '/workspace/channel/observed-contacts?freshWithinSeconds=777600',
    );

    expect(defaultWindow.body.users).toEqual([]);
    expect(widerWindow.body.users[0]?.id).toBe('stale-default-user');
  });

  // 【補足】未知のワークスペース指定は 400 workspace_mismatch、未信頼のワークスペースは 403 untrusted_workspace とし、
  // どちらもプライマリへフォールバックしないことを検証。
  it('does not fall back for unknown or untrusted workspace selectors', async () => {
    const primary = runtime('primary', '/work/main');
    const untrusted = runtime('untrusted', '/work/untrusted', false);
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary, untrusted]),
    });

    const unknown = await request(app).get(
      '/workspaces/missing/channel/observed-contacts',
    );
    const denied = await request(app).get(
      '/workspaces/untrusted/channel/observed-contacts',
    );

    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('workspace_mismatch');
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('untrusted_workspace');
  });

  // 【補足】連絡先ファイルが壊れている（不正な JSON）場合、500 と固定の汎用メッセージを返し、ファイルパスなどの内部情報を
  // 応答に含めないこと、stderr にも汎用メッセージだけを出すことを検証（情報漏洩の防止）。
  it('returns a sanitized error for malformed registry data', async () => {
    const primary = runtime('primary', '/work/main');
    const filePath = daemonObservedContactsPath(primary.workspaceCwd);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, '{invalid-json', 'utf8');
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const app = express();
    registerWorkspaceChannelObservedContactRoutes(app, {
      primaryWorkspace: primary.workspaceCwd,
      workspaceRegistry: registry([primary]),
    });

    const response = await request(app).get(
      '/workspace/channel/observed-contacts',
    );

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'Observed channel contacts are unavailable.',
      code: 'channel_observed_contacts_unavailable',
    });
    expect(JSON.stringify(response.body)).not.toContain(filePath);
    expect(stderr).toHaveBeenCalledWith(
      'qwen serve: observed channel contacts unavailable.\n',
    );
  });
});
