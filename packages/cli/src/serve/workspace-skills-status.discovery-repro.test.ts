/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル設定カタログの自動検出（createWorkspaceSkillsStatusProvider の
// autoDiscover: true）を、モックではない本物の chokidar 監視と本物の HTTP ルートで再現・検証する
// 再現（repro）テスト。外部（エディタやシェル）でスキルを作成したときに、子プロセス（ACP）が
// 居なくても設定画面用 API に反映されるかを確かめる。
// - routes/workspace-skills.ts の registerWorkspaceSkillsRoutes（/workspace/config/skills）と
//   registerWorkspaceQualifiedSkillsRoutes（/workspaces/:id/config/skills）を express に登録し、
//   supertest で実際に GET する。
// 実時間で待つため、テストごとに 10 秒 / 45 秒のタイムアウトを指定している。
import express from 'express';
import request from 'supertest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { watch } from 'chokidar';
import { createWorkspaceSkillsStatusProvider } from './workspace-skills-status.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  registerWorkspaceQualifiedSkillsRoutes,
  registerWorkspaceSkillsRoutes,
} from './routes/workspace-skills.js';
import { sendBridgeError } from './server/error-response.js';
import { SkillInstallAttemptStore } from './skill-install-attempts.js';

// 【補足】chokidar は本物の watch をそのまま呼びつつ、vi.fn で包んで呼び出し引数と戻り値
// （作られた監視オブジェクト）を記録できるようにする。
vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  return { ...actual, watch: vi.fn(actual.watch) };
});

afterEach(() => vi.unstubAllEnvs());

// 【補足】起動時に存在しなかった親ディレクトリ（<workspace>/.qwen/skills）が後から作られた場合、
// 次の再検証（1 秒以上経過後の読み取り）で本物の監視が張られ、その後のスキル追加イベントを
// 実際に受け取れることを検証する。
// subscriptions() は watch の呼び出し履歴から、対象ディレクトリ向けに返された監視オブジェクトを抜き出す。
it('arms a real watcher after initially missing parent directories are created', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-missing-roots-'));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  await fs.mkdir(workspace);
  await fs.mkdir(home);
  vi.stubEnv('QWEN_HOME', home);
  const provider = createWorkspaceSkillsStatusProvider({ autoDiscover: true });
  const directory = path.join(workspace, '.qwen', 'skills');
  const subscriptions = () =>
    vi
      .mocked(watch)
      .mock.results.flatMap((result, index) =>
        vi.mocked(watch).mock.calls[index]?.[0] === directory &&
        result.type === 'return'
          ? [result.value]
          : [],
      );
  try {
    await provider(workspace);
    expect(subscriptions()).toHaveLength(0);
    await fs.mkdir(directory, { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await provider(workspace);
    await vi.waitFor(() => expect(subscriptions()).toHaveLength(1));
    const watcher = subscriptions()[0]!;
    await vi.waitFor(() => expect(watcher.getWatched()[directory]).toEqual([]));
    const event = new Promise<void>((resolve) =>
      watcher.once('all', () => resolve()),
    );
    const skill = path.join(directory, 'external');
    await fs.mkdir(skill);
    await fs.writeFile(
      path.join(skill, 'SKILL.md'),
      '---\nname: external\ndescription: external\n---\nInstructions\n',
    );
    await event;
  } finally {
    await provider.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 10000);

// 【補足】子プロセスが無い状態で、外部で作成したスキルが 2 つの設定ルート（ワークスペース無修飾版と
// ワークスペース ID 修飾版）の両方に、最大 35 秒以内に現れることを検証する。
// 1. 最初の GET では存在しない（initialized は true）。
// 2. ディスクにスキルを作成し、snapshot()（毎回新規列挙）では即座に見えることを確認。
// 3. 1 秒おきに両ルートを GET し、両方で見えるまで待つ（監視/定期再検証による反映）。
// deps の mutate は何もしないミドルウェア、install/delete は呼ばれない想定なので例外を投げるスタブ。
it('discovers externally created Skills through both config routes without a child', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-15645-routes-'));
  const workspace = path.join(root, 'workspace');
  const qwenHome = path.join(root, 'home');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(qwenHome, { recursive: true });
  await fs.writeFile(path.join(qwenHome, 'settings.json'), '{}');
  vi.stubEnv('QWEN_HOME', qwenHome);
  const provider = createWorkspaceSkillsStatusProvider({ autoDiscover: true });
  const runtime = {
    workspaceId: 'selected',
    workspaceCwd: workspace,
    primary: true,
    trusted: true,
  } as WorkspaceRuntime;
  const registry = createWorkspaceRegistry([runtime]);
  const app = express();
  const deps = {
    archiveInstalls: new SkillInstallAttemptStore(),
    workspaceRegistry: registry,
    getSkillsConfigStatus: (cwd: string) => provider(cwd),
    invalidateSkillsConfigStatus: (cwd: string) => provider.invalidate?.(cwd),
    sendBridgeError,
    mutate:
      () =>
      (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
      ) =>
        next(),
    safeBody: (req: express.Request) => req.body as Record<string, unknown>,
  };
  registerWorkspaceSkillsRoutes(app, {
    ...deps,
    workspaceRuntime: runtime,
    parseAndValidateClientId: () => null,
    installSkillConfig: async () => {
      throw new Error('unused mutation');
    },
    deleteSkillConfig: async () => {
      throw new Error('unused mutation');
    },
  });
  registerWorkspaceQualifiedSkillsRoutes(app, deps);
  const routes = [
    '/workspace/config/skills',
    '/workspaces/selected/config/skills',
  ];
  try {
    for (const route of routes) {
      const response = await request(app).get(route);
      expect(response.status).toBe(200);
      expect(response.body.initialized).toBe(true);
      expect(
        response.body.skills.some(
          (skill: { name: string }) => skill.name === 'external-project',
        ),
      ).toBe(false);
    }
    const skillDir = path.join(
      workspace,
      '.qwen',
      'skills',
      'external-project',
    );
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: external-project\ndescription: Created externally\n---\nInstructions\n',
    );
    expect(
      (await provider.snapshot(workspace)).skills.some(
        (skill) => skill.name === 'external-project',
      ),
    ).toBe(true);
    const started = Date.now();
    let seen = [false, false];
    do {
      seen = await Promise.all(
        routes.map(async (route) => {
          const response = await request(app).get(route);
          expect(response.status).toBe(200);
          expect(response.body.initialized).toBe(true);
          return response.body.skills.some(
            (skill: { name: string }) => skill.name === 'external-project',
          ) as boolean;
        }),
      );
      if (seen.every(Boolean)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } while (Date.now() - started < 35000);
    expect(
      seen,
      `Routes did not observe external creation after ${Date.now() - started} ms`,
    ).toEqual([true, true]);
  } finally {
    await provider.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 45000);
