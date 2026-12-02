/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-scenario pin for the disconnect Critical (R1-1): the real route wired to
 * the real connections store over a real temporary filesystem. Only the Agent
 * Host client (which needs a live coordinator) and the program probe are
 * substituted; the read/lock/remove path and the unreadable-vs-absent decision
 * run for real.
 *
 * 日本語
 * 切断処理の重大指摘（R1-1）を実環境に近い形で固定するテスト: 本物のルートを、本物の一時ファイルシステム上の
 * 本物の接続ストア（connections store）につないで動かす。差し替えるのは Agent Host クライアント（稼働中の
 * コーディネーターが必要なため）とプログラム検出（program probe）だけで、読み込み/ロック/削除の経路と
 * 「読めない（unreadable）」か「存在しない（absent）」かの判定は本物が実行される。
 *
 * 【補足】このファイルの役割: packages/cli/src/serve/routes/agent-host-connection.ts の
 * registerAgentHostRuntimeRoutes() が登録する `DELETE <prefix>/hosts/connect`（Agent Host 接続の切断）を、
 * packages/cli/src/serve/agent-host-connections.ts の保存ファイルが壊れている/読めない状況で検証する。
 * 背景: 接続レコードがディスクに残ったまま接続だけ止めると、起動時/定期の復元ループ（restore loop）が
 * レコードを読んで再接続してしまい、切断が無かったことになる。そのため「レコードが確実に消えた」と
 * 確認できない限り、接続を止めずに 400 で拒否するのが正しい挙動になる。
 * モックを使う通常の単体テストは agent-host-connection.test.ts 側にある。
 */

import express from 'express';
import request from 'supertest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerAgentHostRuntimeRoutes } from './agent-host-connection.js';
import {
  agentHostConnectionsPath,
  findAgentHostConnectionChecked,
  saveAgentHostConnection,
} from '../agent-host-connections.js';

// Passed through; one case makes a write fail.
// 基本は本物をそのまま通す。1 つのケースだけ書き込みを失敗させる。
// 【補足】importOriginal() で本物の node:fs/promises を取得し、writeFile だけを本物を呼ぶ vi.fn で包む。
// こうすると通常は実ファイルに書き込みつつ、テストから mockRejectedValueOnce で 1 回だけ失敗させられる。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

// 【補足】Agent Host クライアント（コーディネーターへの実接続）とプログラム検出、stderr 出力、
// コアのエンロール発行を偽物に差し替える。stopConnection は「接続を止めたか」を検証するための監視用モック。
// vi.hoisted() で定義しているのは、巻き上げられる vi.mock のファクトリー内から参照するため。
const { stopConnection, startConnection } = vi.hoisted(() => ({
  stopConnection: vi.fn(),
  startConnection: vi.fn(),
}));
vi.mock('../agent-host-client.js', () => ({
  normalizeServerUrl: (value: string) => value.replace(/\/$/, ''),
  stopAgentHostConnection: stopConnection,
  startAgentHostConnection: startConnection,
}));
vi.mock('../agent-host-programs.js', () => ({
  getHostProgramProbe: async () => [{ program: 'qwen', available: true }],
  availablePrograms: (probes: Array<{ program: string; available: boolean }>) =>
    probes.filter((probe) => probe.available).map((probe) => probe.program),
}));
vi.mock('../../utils/stdioHelpers.js', () => ({ writeStderrLine: vi.fn() }));
vi.mock('@qwen-code/qwen-code-core/agents/workspace-agents/store.js', () => ({
  issueAgentHostEnrollment: vi.fn(),
}));

// 【補足】home は各テストの一時 QWEN_HOME（接続ファイルの保存先）。record は切断対象の保存済み接続レコード。
let home: string;
const record = {
  serverUrl: 'https://coordinator.example',
  workspaceId: 'ws_1',
  workspaceCwd: '/selected',
  allowHttp: false,
};

// 【補足】ルートを '/agent' 配下に登録した express アプリを毎回作り、record と同じ
// serverUrl / workspaceId で `DELETE /agent/hosts/connect` を送る。ランタイムは世代ガード
// （generationGuard: ワークスペースの入れ替わり検出）だけを本物で持つ最小構成。認証ミドルウェアは素通し。
function disconnect() {
  const runtime = {
    workspaceId: 'ws_1',
    workspaceCwd: '/selected',
    generationGuard: createWorkspaceGenerationGuard(),
  } as unknown as WorkspaceRuntime;
  const app = express();
  app.use(express.json());
  registerAgentHostRuntimeRoutes(
    app,
    '/agent',
    () => runtime,
    () => (_req, _res, next) => next(),
  );
  return request(app)
    .delete('/agent/hosts/connect')
    .send({ serverUrl: 'https://coordinator.example', workspaceId: 'ws_1' });
}

// 【補足】QWEN_HOME 環境変数を一時ディレクトリに向け（vi.stubEnv）、実ユーザーの設定ファイルに触れないようにする。
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'host-conn-int-'));
  vi.stubEnv('QWEN_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

// 【補足】正常系: ファイルが読める場合は対象レコードだけを削除して接続を止め、200 { disconnected: true } を返す。
// 同じファイル内の別ワークスペース（ws_2）のレコードは残ることも確認する。
it('forgets and stops a connection whose record is readable', async () => {
  const another = { ...record, workspaceId: 'ws_2', workspaceCwd: '/other' };
  await saveAgentHostConnection(another);
  await saveAgentHostConnection(record);
  stopConnection.mockReturnValue(true);

  const response = await disconnect();

  expect(response.status).toBe(200);
  expect(response.body).toEqual({ disconnected: true });
  expect(stopConnection).toHaveBeenCalledTimes(1);
  // Gone from a file that still reads, or the restore loop would bring it
  // back; the other workspace's record stays.
  // 読めるファイルからは確実に消えていること（でないと復元ループが接続を復活させる）。
  // 別ワークスペースのレコードは残っていること。
  expect(await findAgentHostConnectionChecked(record)).toEqual({
    kind: 'absent',
  });
  expect(await findAgentHostConnectionChecked(another)).toEqual({
    kind: 'found',
    record: another,
  });
});

// 【補足】接続ファイルが壊れており（'{not json'）、さらに置き換え（書き込み）も EROFS で失敗するケース。
// 1. 接続を止めずに 400 を返し、エラー文で「そのファイルを修正または削除して再試行」と回避策を示すこと
// 2. ファイル内容は書き換わらず残っていること
// 3. 利用者がファイルを削除した後の再試行では 200 になり、接続が 1 回止められること
// を順に検証する。
it('refuses for a corrupt file it cannot replace, says how to get past it, and stops once it is gone', async () => {
  // A file that reads as corrupt now may read whole later, and the restore
  // loop would then reconnect: not "no record". Removing it is.
  // 今は壊れて読めるファイルも、後で完全な内容として読めるかもしれず、そのとき復元ループが再接続してしまう:
  // つまり壊れている状態は「レコード無し」ではない。ファイルが削除された状態こそが「レコード無し」である。
  await fs.mkdir(path.dirname(agentHostConnectionsPath()), { recursive: true });
  await fs.writeFile(agentHostConnectionsPath(), '{not json');
  vi.mocked(fs.writeFile).mockRejectedValueOnce(
    Object.assign(new Error('EROFS: read-only file system'), {
      code: 'EROFS',
    }),
  );
  stopConnection.mockReturnValue(true);

  const refused = await disconnect();

  expect(refused.status).toBe(400);
  expect(refused.body).toEqual({
    error: `Could not read the saved Agent Host connections, so nothing was stopped: unexpected content in ${agentHostConnectionsPath()}. Fix or remove that file, then retry. Forgetting the connection failed with: EROFS: read-only file system`,
  });
  expect(stopConnection).not.toHaveBeenCalled();
  expect(await fs.readFile(agentHostConnectionsPath(), 'utf8')).toBe(
    '{not json',
  );

  await fs.rm(agentHostConnectionsPath());
  const retried = await disconnect();

  expect(retried.status).toBe(200);
  expect(stopConnection).toHaveBeenCalledTimes(1);
});

// 【補足】接続ファイルそのものが読めない（EISDIR）ケースで、接続を止めずに 400 で拒否することを検証する。
it('refuses the disconnect when the connections file is unreadable', async () => {
  // The record exists, but the file becomes unreadable — a directory stands in
  // for a transient EMFILE/EIO or a mode change. Removal cannot complete and
  // the lookup cannot confirm the record is gone, so the route must refuse
  // rather than stop: stopping would abort the turns and the restore loop
  // would reconnect the record still on disk, undoing the disconnect.
  //
  // 日本語
  // レコードは存在するが、ファイルが読めなくなる — 一時的な EMFILE/EIO やパーミッション変更の代わりに、
  // 同じパスにディレクトリを置いて再現する。削除は完了できず、検索でもレコードが消えたと確認できないので、
  // ルートは接続を止めずに拒否しなければならない: 止めてしまうと実行中のターンが中断され、しかも
  // ディスクに残ったレコードを復元ループが再接続して、切断が取り消されてしまう。
  await saveAgentHostConnection(record);
  await fs.rm(agentHostConnectionsPath(), { force: true });
  await fs.mkdir(agentHostConnectionsPath());

  const response = await disconnect();

  expect(response.status).toBe(400);
  expect(response.body).toEqual({
    error: expect.stringMatching(
      /^Could not read the saved Agent Host connections, so nothing was stopped: EISDIR/,
    ),
  });
  expect(stopConnection).not.toHaveBeenCalled();
});
