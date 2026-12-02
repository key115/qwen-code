/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: supervisor-dispatch.ts の dispatchAgentViewSession()（Agent View の
// バックグラウンドセッションを「作成」し、state/launch/activity/worker/roster のファイルを書き出す処理）の
// ユニットテスト。実ファイルシステム上の一時ディレクトリ（globalDir）を使い、
// 書き出された内容の正しさと、途中で失敗したときのロールバック（中途半端なセッションを残さない）を検証する。
// 本番の呼び出し元は supervisor-process.ts の dispatch()（'dispatch' RPC の処理）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchAgentViewSession } from './supervisor-dispatch.js';
import {
  getAgentViewStorePaths,
  readAgentViewLaunch,
  readAgentViewRoster,
  readAgentViewSessionState,
} from './supervisor-store.js';

// 【補足】故障注入（fault injection）用のフラグ。vi.mock のファクトリは import より先に巻き上げ（hoist）
// されて実行されるため、そこから参照する変数は vi.hoisted() で同じく先に初期化しておく必要がある。
const injected = vi.hoisted(() => ({ failActivityWrite: false }));

// 【補足】supervisor-store.js を部分モックする。importOriginal() で本物のモジュールを取得し、
// writeAgentViewActivity だけを「フラグが立っていれば失敗する」版に差し替え、それ以外は本物のまま使う。
// これにより、dispatch の途中（state と launch の書き込み後）で失敗する状況を再現できる。
// `typeof import('./supervisor-store.js')` はモジュール全体の型、`Parameters<...>` は関数の引数型のタプル。
vi.mock('./supervisor-store.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./supervisor-store.js')>();
  return {
    ...original,
    writeAgentViewActivity: (
      ...args: Parameters<typeof original.writeAgentViewActivity>
    ) =>
      injected.failActivityWrite
        ? Promise.reject(new Error('injected activity write failure'))
        : original.writeAgentViewActivity(...args),
  };
});

describe('dispatchAgentViewSession', () => {
  let tempDir: string;

  // 【補足】各テストごとに OS の一時ディレクトリ配下に専用ディレクトリを作り、終了後に削除する。
  // テスト間で状態ファイルが干渉せず、ユーザーの実際の ~/.qwen 配下も汚さない。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-agent-view-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】正常系。worktree を使わない（mode: 'none'）セッションで、プロジェクト・元の・現在の作業ディレクトリが
  // すべて同じ（共有 cwd）として state/launch/roster に記録されることを確認する。
  // launch.env にはワーカーが supervisor へ状態報告するためのサイドバンド情報
  // （作業ディレクトリとソケットのパス）が入る。path.resolve を使うのは OS ごとの絶対パス表記差を吸収するため。
  // toMatchObject は「指定したプロパティだけ一致すればよい」部分一致の比較。
  it('writes shared-cwd launch and roster metadata', async () => {
    const result = await dispatchAgentViewSession('write tests', '/repo/pkg', {
      globalDir: tempDir,
      token: 'token',
      sidebandEndpoint: '/tmp/agent-view.sock',
    });

    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir: tempDir,
    });
    const launch = await readAgentViewLaunch(result.sessionId, {
      globalDir: tempDir,
    });
    const roster = await readAgentViewRoster({ globalDir: tempDir });

    expect(state).toMatchObject({
      sessionId: result.sessionId,
      projectCwd: path.resolve('/repo/pkg'),
      originalCwd: path.resolve('/repo/pkg'),
      activeCwd: path.resolve('/repo/pkg'),
      worktree: { mode: 'none' },
    });
    expect(launch).toMatchObject({
      sessionId: result.sessionId,
      projectCwd: path.resolve('/repo/pkg'),
      activeCwd: path.resolve('/repo/pkg'),
      env: {
        QWEN_AGENT_VIEW_ACTIVE_CWD: path.resolve('/repo/pkg'),
        QWEN_AGENT_VIEW_SIDEBAND: '/tmp/agent-view.sock',
      },
    });
    expect(roster.sessions[0]).toMatchObject({
      sessionId: result.sessionId,
      projectCwd: path.resolve('/repo/pkg'),
      activeCwd: path.resolve('/repo/pkg'),
    });
  });

  it('rolls back session files and roster when a mid-dispatch write fails', async () => {
    // Fail the activity write: the session-state and launch writes have
    // already succeeded at that point, so rollback must actually remove the
    // partially written session directory. The roster upsert is the last
    // persistence step, so the roster must stay empty; this pins the
    // upsert-last ordering the rollback relies on.
    //
    // 日本語
    // アクティビティの書き込みを失敗させる。この時点ではセッション状態と起動情報の
    // 書き込みが済んでいるため、ロールバックでは一部だけ書き込まれた
    // セッションディレクトリを実際に削除する必要がある。一覧への追加・更新は
    // 永続化の最後に行うので、一覧は空のままでなければならない。
    // これにより、ロールバックが依存する書き込み順序を検証できる。
    //
    // 【補足】フラグは try/finally で必ず戻し、後続テストで書き込みが失敗し続けないようにしている。
    // 検証内容: 元のエラーがそのまま呼び出し元へ再 throw されること、jobs 配下にセッションディレクトリが
    // 残らないこと（cleanupFailedDispatchCreation による削除）、roster が空のままであること。
    injected.failActivityWrite = true;
    try {
      await expect(
        dispatchAgentViewSession('write tests', '/repo/pkg', {
          globalDir: tempDir,
          token: 'token',
          sidebandEndpoint: '/tmp/agent-view.sock',
        }),
      ).rejects.toThrow('injected activity write failure');
    } finally {
      injected.failActivityWrite = false;
    }

    const paths = getAgentViewStorePaths({ globalDir: tempDir });
    const jobs = await fs.readdir(paths.jobsDir);
    expect(jobs).toEqual([]);
    await expect(readAgentViewRoster({ globalDir: tempDir })).resolves.toEqual(
      expect.objectContaining({ sessions: [] }),
    );
  });

  // 【補足】最後の手順である roster（セッション一覧）への登録が失敗した場合もロールバックされること。
  // roster.json のパスに同名のディレクトリを先に作っておくことで、ファイル書き込みを確実に失敗させている
  // （モックを使わず実ファイルシステムで故障を起こす手法）。その結果、jobs 配下が空であることを確認する。
  it('removes session files when roster persistence fails', async () => {
    const paths = getAgentViewStorePaths({ globalDir: tempDir });
    await fs.mkdir(path.join(paths.daemonDir, 'roster.json'), {
      recursive: true,
    });

    await expect(
      dispatchAgentViewSession('write tests', '/repo/pkg', {
        globalDir: tempDir,
        token: 'token',
        sidebandEndpoint: '/tmp/agent-view.sock',
      }),
    ).rejects.toThrow();

    const jobs = await fs.readdir(paths.jobsDir);
    expect(jobs).toEqual([]);
  });

  // 【補足】プロンプトを起動引数（argv）に載せる場合の上限（16 KiB）を、文字数ではなく UTF-8 バイト数で
  // 判定していることを確認する。'你' は 3 バイトなので floor(16384/3)+1 = 5462 文字で 16386 バイトとなり、
  // 文字数（5462）は上限未満でもバイト数で超過する。
  // 検証は何も書き込む前に行われるため、jobs ディレクトリ自体が作られず（ENOENT）、roster も空であること。
  it('rejects oversized UTF-8 argv prompts before creating a session', async () => {
    const prompt = '你'.repeat(Math.floor((16 * 1024) / 3) + 1);

    await expect(
      dispatchAgentViewSession(prompt, '/repo/pkg', {
        globalDir: tempDir,
      }),
    ).rejects.toThrow('too large for argv');

    const paths = getAgentViewStorePaths({ globalDir: tempDir });
    await expect(fs.access(paths.jobsDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readAgentViewRoster({ globalDir: tempDir })).resolves.toEqual(
      expect.objectContaining({ sessions: [] }),
    );
  });
});
