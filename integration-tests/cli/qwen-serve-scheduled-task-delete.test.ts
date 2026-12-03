/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { spawnDaemon } from './_daemon-harness.js';

// 【補足】このファイルの役割: `qwen serve`（HTTP daemon）上の定期実行タスク（scheduled task）で
// sessionMode: 'per_run'（発火ごとに子セッションを作るモード）を使ったとき、親セッションの
// データを削除しても、子セッション（実行ごとのセッション）の履歴が欠けずに再オープンできることを検証する。
// - モデルは startFakeOpenAIServer（integration-tests/fake-openai-server.ts）の偽 OpenAI 互換サーバーで、
//   常に固定の reply を返す（実 LLM に依存しない決定的なテスト）。
// - daemon は spawnDaemon（./_daemon-harness.ts）で HOME / QWEN_HOME / QWEN_RUNTIME_DIR を一時ディレクトリに
//   隔離して起動し、client（@qwen-code/sdk の DaemonClient）経由で操作する。
// - サーバー側の実装は packages/cli/src/serve/routes/scheduled-tasks.ts。

it('reopens a per-run session with complete history after deleting its parent', async ({
  skip,
}) => {
  // 【補足】Windows では POSIX 前提の daemon ハーネスが使えず、サンドボックス（QWEN_SANDBOX）内では
  // ローカルの偽モデルサーバーに到達できないためスキップする。vitest の skip(条件, 理由) は条件が真のときだけ飛ばす。
  skip(process.platform === 'win32', 'requires the POSIX daemon harness');
  skip(
    Boolean(
      process.env['QWEN_SANDBOX'] && process.env['QWEN_SANDBOX'] !== 'false',
    ),
    'requires access to a local fake model',
  );
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'qwen-per-run-delete-')),
  );
  const workspace = join(root, 'workspace');
  const configHome = join(root, 'home');
  mkdirSync(workspace);
  mkdirSync(configHome);
  const prompt = 'Run the independent scheduled check';
  const reply = 'Independent scheduled check completed';
  const model = await startFakeOpenAIServer(() => ({ content: reply }));
  // 【補足】Awaited<ReturnType<typeof spawnDaemon>> は「spawnDaemon が返す Promise の中身の型」を取り出す
  // TypeScript の型演算（Java にはない、関数の型から戻り値型を導出する仕組み）。
  let daemon: Awaited<ReturnType<typeof spawnDaemon>> | undefined;
  try {
    daemon = await spawnDaemon({
      workspaceCwd: workspace,
      bootTimeoutMs: 60_000,
      env: {
        HOME: configHome,
        QWEN_HOME: join(configHome, '.qwen'),
        QWEN_RUNTIME_DIR: join(root, 'runtime'),
        QWEN_SANDBOX: 'false',
        QWEN_CODE_NO_RELAUNCH: 'true',
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: model.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    });
    const { base, token, client } = daemon;
    // 【補足】Bearer トークン付きで JSON を POST し、期待ステータスを検証してボディを返す小さなヘルパー。
    // <T> はレスポンスの型を呼び出し側で指定するジェネリクス（実行時の検証はしない点に注意）。
    const post = async <T>(route: string, status: number, body?: object) => {
      const response = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(60_000),
      });
      const payload = (await response.json()) as T;
      expect(response.status, JSON.stringify(payload)).toBe(status);
      return payload;
    };
    // 【補足】手順 1: cron '0 0 1 1 *'（毎年 1/1 0:00。テスト中に自然発火しない値）で per_run タスクを作る。
    // per_run タスクも親となるセッション（task.sessionId）を持つ。
    const task = await post<{ id: string; sessionId: string }>(
      '/scheduled-tasks',
      201,
      { cron: '0 0 1 1 *', prompt, sessionMode: 'per_run' },
    );
    expect(task.sessionId).toBeTruthy();
    // 【補足】手順 2: /run で手動発火させ、作成された子セッション ID（runs の最後の要素）を取得する。
    // 子セッションは親セッションとは別 ID であるべき。
    const run = await post<{ runs: Array<{ sessionId: string }> }>(
      `/scheduled-tasks/${task.id}/run`,
      200,
    );
    const childId = run.runs.at(-1)!.sessionId;
    expect(childId).toBeTruthy();
    expect(childId).not.toBe(task.sessionId);
    const transcript = () => client.getSessionTranscriptPage(childId);
    // 【補足】expect.poll は条件を満たすまで関数を繰り返し評価する（最大 30 秒）。
    // 子セッションのトランスクリプトに偽モデルの返答が現れる＝ターンが完了したことの確認。
    await expect
      .poll(async () => JSON.stringify((await transcript()).events), {
        timeout: 30_000,
      })
      .toContain(reply);

    // 【補足】手順 3: 子セッションを閉じ、永続化された履歴が完全であること（プロンプト→返答の順、
    // 履歴欠落の通知 'History gap' が無い、ページングの続きが無い、partial でない）を確認して基準値とする。
    await client.closeSession(childId);
    const before = await transcript();
    const history = JSON.stringify(before.events);
    expect(history).toContain(prompt);
    expect(history.indexOf(reply)).toBeGreaterThan(history.indexOf(prompt));
    expect(history).not.toContain('History gap');
    expect(before.hasMore).toBe(false);
    expect(before.partial).toBeUndefined();

    // 【補足】手順 4: 親セッションのデータだけを削除し、削除結果が親 1 件のみであることを確認する。
    // その後、子セッションを再ロードしても履歴（compactedReplay とトランスクリプト）が削除前と完全一致することを検証する。
    // 親を消すと子の履歴まで巻き添えで欠ける、という退行を防ぐのが目的。
    expect(await client.deleteSessionsData([task.sessionId])).toEqual({
      removed: [task.sessionId],
      notFound: [],
      errors: [],
    });
    const reopened = await client.loadSession(childId);
    expect(reopened.sessionId).toBe(childId);
    expect(reopened.partial).toBeUndefined();
    expect(JSON.stringify(reopened.compactedReplay)).toContain(reply);
    const after = await transcript();
    expect(after.events).toEqual(before.events);
    expect(after.hasMore).toBe(false);
    expect(after.partial).toBeUndefined();
  } finally {
    // 【補足】成否にかかわらず daemon 停止・偽モデル停止・一時ディレクトリ削除を行う。
    await daemon?.dispose();
    await model.close();
    rmSync(root, { recursive: true, force: true });
  }
});
