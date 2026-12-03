/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ssh-workspace-store.ts（SSH 先のリモートディレクトリをワークスペースとして扱うための
// ローカル対応表。`<QWEN_HOME>/ssh-workspaces/<URL の SHA-256>/{workspace/, connection.json}` を作る）の単体テスト。
// - prepareSshWorkspace(): リモートへの probe で正規化したディレクトリから一意な識別（cwd）を作り永続化する
//   （routes/workspace-management.ts から呼ばれる）
// - readSshWorkspace(): cwd から接続情報を逆引きし、記述子の欠落・不一致・シンボリックリンクを拒否する
//   （config/config.ts、server/fs-factory.ts などから呼ばれる）
// 実際の SSH 接続はせず、core の SshWorkspaceClient を偽クラスに差し替えて probe の応答を制御する。
// QWEN_HOME 環境変数を一時ディレクトリに向け、実ファイルシステム上で書き込み結果を確認する。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as fsp from 'node:fs/promises';

// 【補足】SshWorkspaceClient の request（リモートへの RPC、ここでは 'probe'）と dispose（接続破棄）のモック。
const { request, dispose } = vi.hoisted(() => ({
  request: vi.fn(),
  dispose: vi.fn(),
}));
// 【補足】node:fs/promises は本物のまま、writeFile だけを本物に委譲するスパイ（vi.fn(actual.writeFile)）に包む。
// 最後のテストで「一時ファイル作成前に書き込みが失敗する」状況を 1 回だけ再現するため。
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});
// 【補足】URL の解析・整形関数は本物を使い、SshWorkspaceClient だけを上のモック関数を持つ偽クラスに差し替える。
vi.mock(
  '@qwen-code/qwen-code-core/services/ssh-workspace.js',
  async (original) => ({
    ...(await original<
      typeof import('@qwen-code/qwen-code-core/services/ssh-workspace.js')
    >()),
    SshWorkspaceClient: class {
      request = request;
      dispose = dispose;
    },
  }),
);
import {
  prepareSshWorkspace,
  readSshWorkspace,
} from './ssh-workspace-store.js';

describe('SSH workspace identity', () => {
  let root: string;
  // 【補足】一時ディレクトリの実パス（macOS の /var → /private/var のようなリンクを解決済み）を QWEN_HOME にし、
  // 実装側のシンボリックリンク検査に引っかからないようにする。probe の既定応答は '/srv/project'。
  beforeEach(async () => {
    root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'qwen-ssh-store-')),
    );
    vi.stubEnv('QWEN_HOME', root);
    request.mockReset().mockResolvedValue({ directory: '/srv/project' });
    dispose.mockClear();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】リモートで同じ実ディレクトリに解決される 2 つの URL（/srv/link と /srv/project）を同時に登録しても、
  // probe の正規化結果に基づく 1 つの識別（同じ cwd）になり、connection.json には正規化後の URL が書かれること。
  // 同時実行でも原子的作成（一時ファイル + link、EEXIST は無視）で衝突しない。クライアントは毎回破棄され、
  // ユーザー名が違う（bob）接続は別の cwd になること。
  it('persists one canonical identity across concurrent registration and reload', async () => {
    const [first, second] = await Promise.all([
      prepareSshWorkspace('ssh://alice@host/srv/link'),
      prepareSshWorkspace('ssh://alice@host/srv/project'),
    ]);
    expect(first.cwd).toBe(second.cwd);
    expect(readSshWorkspace(first.cwd)).toEqual({
      host: 'alice@host',
      directory: '/srv/project',
    });
    expect(
      JSON.parse(
        await readFile(path.join(first.cwd, '..', 'connection.json'), 'utf8'),
      ),
    ).toEqual({ url: 'ssh://alice@host/srv/project' });
    expect(dispose).toHaveBeenCalledTimes(2);
    const other = await prepareSshWorkspace('ssh://bob@host/srv/project');
    expect(other.cwd).not.toBe(first.cwd);
  });

  // 【補足】connection.json の内容がディレクトリ名（URL のハッシュ）と一致しなければ 'identity does not match' で
  // 拒否し、connection.json が無い場合も例外にする（fail-closed）。SSH ワークスペース配下でないパス（root）は
  // undefined（ローカルワークスペース扱い）。
  it('fails closed for missing or mismatched descriptors', async () => {
    const { cwd } = await prepareSshWorkspace('ssh://host/srv/project');
    const descriptor = path.join(cwd, '..', 'connection.json');
    await writeFile(
      descriptor,
      JSON.stringify({ url: 'ssh://elsewhere/srv/project' }),
    );
    expect(() => readSshWorkspace(cwd)).toThrow('identity does not match');
    await unlink(descriptor);
    expect(() => readSshWorkspace(cwd)).toThrow();
    expect(readSshWorkspace(root)).toBeUndefined();
  });

  // 【補足】SSH ワークスペースの cwd を指すローカルのシンボリックリンク経由のパスは、ローカルワークスペースと
  // 誤認せず 'must not be symlinks' で拒否すること（リンクで判定をすり抜ける攻撃の防止）。
  it('recognizes and rejects a local symlink alias instead of treating it as local', async () => {
    const { cwd } = await prepareSshWorkspace('ssh://host/srv/project');
    const alias = path.join(root, 'alias');
    await symlink(cwd, alias);
    expect(() => readSshWorkspace(alias)).toThrow('must not be symlinks');
  });

  // 【補足】probe が失敗（例: ホスト鍵検証の失敗）したらエラーを伝え、クライアントは finally で破棄されること。
  it('never persists a failed connection and disposes its client', async () => {
    request.mockRejectedValueOnce(new Error('Host key verification failed'));
    await expect(prepareSshWorkspace('ssh://host/srv/project')).rejects.toThrow(
      'Host key',
    );
    expect(dispose).toHaveBeenCalledOnce();
  });

  // 【補足】probe の応答が null・directory 無し・文字列でない場合は 'invalid workspace directory' で拒否し、
  // QWEN_HOME 配下に何も作らない（永続化前に検証する）こと。
  it.each([null, {}, { directory: 42 }])(
    'rejects an invalid probe reply %j before persistence',
    async (reply) => {
      request.mockResolvedValueOnce(reply);
      await expect(
        prepareSshWorkspace('ssh://host/srv/project'),
      ).rejects.toThrow('invalid workspace directory');
      expect(await fsp.readdir(root)).toEqual([]);
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  // 【補足】長いリモートパスでも表示名（displayName）を生成・保存せず、ディレクトリはそのまま保持されること。
  it('does not turn a long remote path into a persisted display name', async () => {
    const directory = '/srv/' + 'project/'.repeat(45) + 'app';
    request.mockResolvedValueOnce({ directory });
    const prepared = await prepareSshWorkspace('ssh://host/srv/project');
    expect(prepared).not.toHaveProperty('displayName');
    expect(readSshWorkspace(prepared.cwd)?.directory).toBe(directory);
  });

  // 【補足】一時ファイルの書き込み自体が失敗（ENOSPC: ディスクフル）して一時ファイルが作られなかった場合、
  // finally の後始末（unlink）が ENOENT になっても無視され、元のエラーオブジェクトがそのまま投げられること。
  // 後始末のエラーで本当の原因が隠れないことの検証。vi.mocked() はモック型として扱うための型ヘルパー。
  it('preserves a descriptor write error when no temporary file was created', async () => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    vi.mocked(fsp.writeFile).mockRejectedValueOnce(failure);
    await expect(prepareSshWorkspace('ssh://host/srv/project')).rejects.toBe(
      failure,
    );
  });
});
