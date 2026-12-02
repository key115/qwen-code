/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: managed-workspace-files.ts の readWorkspaceFiles()（SSH ランタイム上の
// マネージドワークスペースで、小さなテキストファイルの読み取り 'read' とファイル名検索/一覧 'query' を
// 安全に行う関数。managed-runtime-bootstrap.ts 等から使われる）の単体テスト。
// パストラバーサル、シンボリックリンク、ルートの同一性（デバイス番号/inode）不一致、特殊ファイル、
// 非対応コンテンツ（空・不正 UTF-8・NUL 含み・24 KiB 超）をすべて拒否し、結果件数やサイズに上限が
// あることを検証する。
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readWorkspaceFiles,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';

describe('Managed Workspace file snapshots', () => {
  let root: string;
  let identity: { device: string; inode: string };
  // 【補足】一時ディレクトリをワークスペースルートにし、その実パスと（dev, ino）を同一性として記録する。
  // stat の bigint: true は 64bit の inode 番号を精度を落とさず BigInt で得るための指定。
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-reference-unit-')),
    );
    const stat = await fs.stat(root, { bigint: true });
    identity = { device: String(stat.dev), inode: String(stat.ino) };
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  // 【補足】readWorkspaceFiles をプロトコル v1 のリクエストで呼ぶヘルパー（cwd は既定でルート）。
  const request = (
    operation: string,
    fields: Record<string, unknown> = {},
    cwd = '.',
  ) =>
    readWorkspaceFiles(
      root,
      cwd,
      { protocolVersion: 1, operation, ...fields },
      identity,
    );

  // 【補足】query（引数なし）でディレクトリ一覧、query: 'same.ts' で再帰的なファイル名検索ができること、
  // read は cwd 相対でパスを解決し、BOM や CRLF を含む UTF-8 テキストをそのまま返し、バイト長と
  // SHA-256 も返すことを検証。
  it('browses directories, searches paths and preserves exact UTF-8 including BOM', async () => {
    await fs.mkdir(path.join(root, 'folder with spaces'));
    const text = '\uFEFF你好\r\n  exact\n';
    await fs.writeFile(path.join(root, 'folder with spaces', 'same.ts'), text);
    await fs.writeFile(path.join(root, 'same.ts'), 'different');
    const listing = await request('query');
    expect(listing['entries']).toEqual(
      expect.arrayContaining([
        {
          path: 'folder with spaces',
          name: 'folder with spaces',
          kind: 'directory',
        },
      ]),
    );
    const search = await request('query', { query: 'same.ts' });
    expect(
      (search['entries'] as Array<{ path: string }>)
        .map((entry) => entry.path)
        .sort(),
    ).toEqual(['folder with spaces/same.ts', 'same.ts']);
    const read = await request(
      'read',
      { path: 'same.ts' },
      'folder with spaces',
    );
    expect(read['text']).toBe(text);
    expect(read['byteLength']).toBe(Buffer.byteLength(text));
    expect(read['sha256']).toMatch(/^[a-f0-9]{64}$/);
  });

  // 【補足】親ディレクトリへの脱出、絶対パス、途中の ..、連続スラッシュ、バックスラッシュ、.git 配下、
  // 内部管理ファイル（.qwen-managed-storage.json）、NUL 文字を含むパスはすべて拒否される。
  it.each([
    '../secret',
    '/etc/passwd',
    'a/../secret',
    'a//b',
    'a\\b',
    '.git/config',
    '.qwen-managed-storage.json',
    '\u0000',
  ])('refuses %s', async (relative) => {
    await expect(request('read', { path: relative })).rejects.toThrow();
  });

  // 【補足】セッション専用 worktree（.qwen-managed-worktrees/owned）のスコープ証明（scope）の検証:
  //   - スコープなしでは内部ディレクトリ配下の cwd を拒否、スコープありなら読める
  //   - スコープありでも ../、.git、他の worktree へのパスは拒否
  //   - worktreeId が一致しないスコープは拒否
  //   - worktree ルートを rename で差し替えると（inode が変わり）ssh_runtime_file_changed で拒否
  it('permits only the internally resolved Session base and still blocks private relative paths', async () => {
    const cwd = '.qwen-managed-worktrees/owned/src';
    const target = path.join(root, '.qwen-managed-worktrees/owned');
    await fs.mkdir(path.join(root, cwd), { recursive: true });
    await fs.writeFile(path.join(root, cwd, 'a.txt'), 'owned');
    const stat = await fs.stat(target, { bigint: true });
    const scope: SessionWorkspaceFileScope = {
      sessionId: 'session-a',
      contextDigest: `sha256:${'a'.repeat(64)}`,
      worktreeId: 'owned',
      worktreeRevision: 2,
      cwdRelative: cwd,
      worktreeRootIdentity: {
        device: String(stat.dev),
        inode: String(stat.ino),
      },
    };
    const read = (relative: string, proof = scope) =>
      readWorkspaceFiles(
        root,
        cwd,
        { protocolVersion: 1, operation: 'read', path: relative },
        identity,
        proof,
      );
    await expect(request('read', { path: 'a.txt' }, cwd)).rejects.toThrow();
    expect((await read('a.txt'))['text']).toBe('owned');
    for (const relative of [
      '../a.txt',
      '.git/config',
      '.qwen-managed-worktrees/other/a.txt',
    ]) {
      await expect(read(relative)).rejects.toThrow();
    }
    await expect(
      read('a.txt', { ...scope, worktreeId: 'other' }),
    ).rejects.toThrow();
    await fs.rename(target, `${target}-moved`);
    await fs.mkdir(path.join(root, cwd), { recursive: true });
    await fs.writeFile(path.join(root, cwd, 'a.txt'), 'replacement');
    await expect(read('a.txt')).rejects.toMatchObject({
      code: 'ssh_runtime_file_changed',
    });
  });

  // 【補足】シンボリックリンクのファイル、リンクを経由した祖先ディレクトリ、ディレクトリ自身（'.'）の
  // 読み取りを拒否し、ルートの同一性（inode）が記録と異なれば query も拒否することを検証。
  it('refuses symlink files, symlink ancestors, wrong root identity and special files', async () => {
    await fs.writeFile(path.join(root, 'real'), 'text');
    await fs.symlink(path.join(root, 'real'), path.join(root, 'link'));
    await fs.symlink(root, path.join(root, 'alias'));
    await expect(request('read', { path: 'link' })).rejects.toThrow();
    await expect(request('read', { path: 'alias/real' })).rejects.toThrow();
    await expect(request('read', { path: '.' })).rejects.toThrow();
    identity = { ...identity, inode: '0' };
    await expect(request('query')).rejects.toThrow();
  });

  // 【補足】非対応コンテンツ: 空ファイル、不正な UTF-8（0xff）、NUL を含むバイナリ風データ、
  // 24 KiB（24576 バイト）を 1 バイト超えるファイルは読み取りを拒否する。`%#` はケース番号。
  it.each([
    Buffer.alloc(0),
    Buffer.from([0xff]),
    Buffer.from('a\0b'),
    Buffer.alloc(24577, 97),
  ])('refuses unsupported content %#', async (bytes) => {
    await fs.writeFile(path.join(root, 'input'), bytes);
    await expect(request('read', { path: 'input' })).rejects.toThrow();
  });

  // 【補足】上限の検証: 60 ファイルあっても一覧は 50 件で打ち切られ truncated: true になること、
  // 制御文字だらけで JSON エスケープ後に応答上限を超えるファイルは 'unavailable' で拒否されること。
  // 最後に readdir で、読み取り操作がワークスペースにファイルを作ったり消したりしていないことも確認する。
  it('bounds both directory results and escaped snapshot bytes', async () => {
    await Promise.all(
      Array.from({ length: 60 }, (_, n) =>
        fs.writeFile(path.join(root, `${n}.txt`), 'text'),
      ),
    );
    const listing = await request('query');
    expect(listing['truncated']).toBe(true);
    expect(listing['entries']).toHaveLength(50);
    await fs.writeFile(path.join(root, 'escaped.txt'), '\u0001'.repeat(10000));
    await expect(request('read', { path: 'escaped.txt' })).rejects.toThrow(
      'unavailable',
    );
    expect(await fs.readdir(root)).toHaveLength(61);
  });
});
