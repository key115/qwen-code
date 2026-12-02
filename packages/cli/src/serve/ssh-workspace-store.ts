/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH 先のリモートディレクトリを「ワークスペース」として扱うための
// ローカル側の対応表（ストア）。各 SSH 接続ごとに、ローカルに
//   ~/.qwen/ssh-workspaces/<接続 URL の SHA-256>/workspace/        … セッションの cwd に使う空ディレクトリ
//   ~/.qwen/ssh-workspaces/<接続 URL の SHA-256>/connection.json   … `{ "url": "ssh://..." }`
// を作り、cwd からどの SSH 接続かを逆引きできるようにする。
// - prepareSshWorkspace(): リモートへ probe して正規化されたディレクトリを得て、上記を作成する。
//   呼び出し元: routes/workspace-management.ts（SSH ワークスペース登録 API）。
// - readSshWorkspace(): cwd がこの配下なら接続情報を返す。配下でなければ undefined。
//   呼び出し元: config/config.ts（設定読み込み時）、server/fs-factory.ts（SSH 用ファイルシステムの選択）、
//   daemon-git-worktree-guard.ts、run-qwen-serve.ts、server.ts。
// シンボリックリンクを経由した差し替え攻撃を防ぐため、各所でリンク・実パスの検証を行う。

import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { link, mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  formatSshWorkspaceUrl,
  parseSshWorkspaceUrl,
  SshWorkspaceClient,
  type SshWorkspace,
} from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import { getGlobalQwenDirLite } from '../config/storage-paths-lite.js';

// 【補足】ストアのルート（`<グローバル qwen ディレクトリ>/ssh-workspaces`）。グローバルディレクトリの
// 実パス（シンボリックリンク解決後）を基準にする。まだ存在しない（ENOENT）場合は元のパスを使う。
function sshWorkspaceRoot(): string {
  const global = getGlobalQwenDirLite();
  try {
    return path.join(realpathSync(global), 'ssh-workspaces');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path.join(global, 'ssh-workspaces');
  }
}

// 【補足】接続を一意に識別する ID。正規化した ssh:// URL の SHA-256（16 進 64 文字）。
function connectionId(connection: SshWorkspace): string {
  return createHash('sha256')
    .update(formatSshWorkspaceUrl(connection))
    .digest('hex');
}

// 【補足】cwd が SSH ワークスペースなら接続情報を返す。手順:
// 1. cwd の実パスがストアルートの外なら undefined（通常のローカルワークスペース）。
// 2. 配下なのに `<64桁hex>/workspace` の形でなければ不正としてエラー。
// 3. 親ディレクトリと cwd がシンボリックリンクでないことを確認。
// 4. connection.json を O_NOFOLLOW で開き、通常ファイルで 16 KiB 以下か確認してから JSON として読む。
// 5. URL を解析し、その ID がディレクトリ名と一致するか確認（ファイル改ざん検出）。
// `value: unknown` から `'url' in value` と typeof で段階的に型を絞り込んでいる（型ガード）。
export function readSshWorkspace(cwd: string): SshWorkspace | undefined {
  let resolved = path.resolve(cwd);
  try {
    resolved = realpathSync(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const relative = path.relative(sshWorkspaceRoot(), resolved);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return undefined;
  }
  const parts = relative.split(path.sep);
  if (
    parts.length !== 2 ||
    !/^[a-f0-9]{64}$/.test(parts[0]!) ||
    parts[1] !== 'workspace'
  ) {
    throw new Error('Invalid SSH workspace session directory.');
  }
  const directory = path.dirname(cwd);
  if (
    lstatSync(directory).isSymbolicLink() ||
    lstatSync(cwd).isSymbolicLink() ||
    realpathSync(cwd) !== path.resolve(cwd)
  ) {
    throw new Error('SSH workspace session directories must not be symlinks.');
  }
  const fd = openSync(
    path.join(directory, 'connection.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024) {
      throw new Error('Invalid SSH workspace connection descriptor.');
    }
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (
      !value ||
      typeof value !== 'object' ||
      !('url' in value) ||
      typeof value.url !== 'string'
    ) {
      throw new Error('Invalid SSH workspace connection descriptor.');
    }
    const connection = parseSshWorkspaceUrl(value.url);
    if (connectionId(connection) !== parts[0]) {
      throw new Error('SSH workspace connection identity does not match.');
    }
    return connection;
  } finally {
    closeSync(fd);
  }
}

// 【補足】SSH ワークスペースを準備し、ローカルの cwd と接続情報を返す。手順:
// 1. URL を解析し、SshWorkspaceClient でリモートに 'probe' を送って、リモート側で解決された
//    ディレクトリの実パスを得る（クライアントは finally で必ず破棄）。
// 2. 正規化したディレクトリで接続情報を作り直し、ID を計算する。
// 3. ローカルに workspace ディレクトリを 0o700（所有者のみ）で作る。
// 4. connection.json を原子的に作成する: 一意な一時ファイルに 'wx'（新規作成のみ）で書いてから
//    link() でハードリンクを張る。既に存在すれば EEXIST を無視（同時実行でも上書きしない）。
//    一時ファイルは finally で削除。
// 5. readSshWorkspace(cwd) で書いた内容を検証してから返す。
export async function prepareSshWorkspace(
  url: string,
  signal?: AbortSignal,
): Promise<{ cwd: string; connection: SshWorkspace }> {
  const requested = parseSshWorkspaceUrl(url);
  const client = new SshWorkspaceClient(requested);
  let directory: unknown;
  try {
    const probe = await client.request<{ directory?: unknown } | null>(
      'probe',
      {},
      signal,
    );
    directory = probe?.directory;
  } finally {
    client.dispose();
  }
  if (typeof directory !== 'string') {
    throw new Error('The SSH host returned an invalid workspace directory.');
  }
  const connection = parseSshWorkspaceUrl(
    formatSshWorkspaceUrl({ ...requested, directory }),
  );
  await mkdir(getGlobalQwenDirLite(), { recursive: true, mode: 0o700 });
  const root = path.join(sshWorkspaceRoot(), connectionId(connection));
  const cwd = path.join(root, 'workspace');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  if (realpathSync(cwd) !== cwd) {
    throw new Error('SSH workspace session directories must not be symlinks.');
  }
  const temporary = path.join(root, `connection-${randomUUID()}.tmp`);
  try {
    await writeFile(
      temporary,
      JSON.stringify({ url: formatSshWorkspaceUrl(connection) }) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    await link(temporary, path.join(root, 'connection.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  readSshWorkspace(cwd);
  return {
    cwd,
    connection,
  };
}
