/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnDaemon, type SpawnedDaemon } from './_daemon-harness.js';

// 【補足】このファイルの役割: 別々のワークスペースで起動した 2 つの `qwen serve` daemon プロセスが、
// 同じ HOME（＝同じ ~/.qwen/conversations ルート）と同じ QWEN_RUNTIME_DIR を共有するとき、
// standalone セッション（ワークスペースに属さない会話）を互いに奪い合わないことを検証する。
// - 一方の daemon が作ったセッションを他方が load しようとすると 409 session_writer_conflict
//   （書き込み主体の競合）で拒否される＝同一セッションへの書き込みを排他（fence）していること。
// - 読み取り系ルートを叩いても runtime-owner.json（1 プロセスがルート全体を所有する方式の所有者ファイル）が
//   作られないこと＝ルート全体を 1 プロセスが占有せず共有していること。
// 所有権の実装は packages/cli/src/serve/conversations/conversation-runtime-ownership.ts。
// OPENAI_BASE_URL はポート 9（discard）を指しており、モデル呼び出しは行わない前提。

// 【補足】QWEN_SANDBOX が設定され 'false' 以外ならサンドボックス実行中とみなしてスキップする。

const sandboxed = Boolean(
  process.env['QWEN_SANDBOX'] &&
    process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
);

describe.skipIf(process.platform === 'win32' || sandboxed)(
  'standalone sessions across daemon processes',
  () => {
    let fixtureDirectory: string;
    let sharedRuntime: string;
    const daemons: SpawnedDaemon[] = [];

    beforeAll(async () => {
      fixtureDirectory = await fs.realpath(
        await fs.mkdtemp(path.join(tmpdir(), 'qwen-standalone-concurrency-')),
      );
      sharedRuntime = path.join(fixtureDirectory, 'shared-runtime');
      await fs.mkdir(sharedRuntime, { mode: 0o700 });
      for (const name of ['workspace-a', 'workspace-b']) {
        const workspaceCwd = path.join(fixtureDirectory, name);
        await fs.mkdir(workspaceCwd, { mode: 0o700 });
        daemons.push(
          await spawnDaemon({
            workspaceCwd,
            bootTimeoutMs: 60_000,
            env: {
              // Stable Live discovery uses the OS home, independently of QWEN_HOME.
              // 安定版（Stable）の Live 検出は QWEN_HOME とは無関係に OS のホームディレクトリを使う。
              // 【補足】そのため両 daemon で HOME を同じにし、QWEN_HOME（設定）だけを別々にしている。
              HOME: fixtureDirectory,
              QWEN_HOME: path.join(fixtureDirectory, `config-${name}`),
              QWEN_RUNTIME_DIR: sharedRuntime,
              OPENAI_API_KEY: 'fake-key',
              OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
              OPENAI_MODEL: 'fake-model',
              QWEN_MODEL: 'fake-model',
            },
          }),
        );
      }
    }, 120_000);

    afterAll(async () => {
      await Promise.all(daemons.map((daemon) => daemon.dispose()));
      if (fixtureDirectory) {
        await fs.rm(fixtureDirectory, { recursive: true, force: true });
      }
    });

    // 【補足】手順: (1) 2 つの daemon が別プロセスであることを確認、(2) 両方で一覧系ルートを並列に叩いて 200 を確認、
    // (3) その時点で runtime-owner.json が存在しない（ENOENT）こと、(4) それぞれがセッションを作成し、
    // 相手のセッションの load が 409 になること、(5) 最後まで runtime-owner.json が作られないことを検証する。
    it('shares one Conversations root while fencing the same session', async () => {
      const [first, second] = daemons;
      expect(first.daemon.pid).not.toBe(second.daemon.pid);
      const ownerPath = path.join(
        fixtureDirectory,
        '.qwen',
        'conversations',
        'runtime-owner.json',
      );
      await Promise.all(
        daemons.flatMap((daemon) =>
          ['/standalone/sessions', '/standalone/session-options'].map(
            async (route) => {
              const response = await fetch(`${daemon.base}${route}`, {
                headers: { Authorization: `Bearer ${daemon.token}` },
                signal: AbortSignal.timeout(60_000),
              });
              const body: unknown = await response.json();
              expect(response.status, JSON.stringify(body)).toBe(200);
            },
          ),
        ),
      );
      await expect(fs.lstat(ownerPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const firstSession = await first.client.createStandaloneSession();
      const secondSession = await second.client.createStandaloneSession();
      expect(secondSession.sessionId).not.toBe(firstSession.sessionId);
      await expect(
        second.client.loadStandaloneSession(firstSession.sessionId),
      ).rejects.toMatchObject({
        status: 409,
        body: { code: 'session_writer_conflict' },
      });
      await expect(
        first.client.loadStandaloneSession(secondSession.sessionId),
      ).rejects.toMatchObject({
        status: 409,
        body: { code: 'session_writer_conflict' },
      });
      await expect(fs.lstat(ownerPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  },
);
