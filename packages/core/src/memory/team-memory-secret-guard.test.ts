/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkTeamMemorySecrets,
  checkWorkspaceTeamMemorySecrets,
} from './team-memory-secret-guard.js';
import { getTeamAutoMemoryRoot } from './paths.js';

// 【補足】このファイルの役割: ./team-memory-secret-guard.ts の checkTeamMemorySecrets() /
// checkWorkspaceTeamMemorySecrets() の単体テスト。これらは packages/core/src/tools/write-file.ts・
// edit.ts・notebook-edit.ts から呼ばれ、チームメモリ（.qwen/team-memory/、git で共有される）への
// シークレット書き込みを拒否する。検証の観点:
// (1) チームパスへのシークレットはブロックし、メッセージに秘密そのものを含めない
// (2) チームパス外や安全な内容は許可（null）
// (3) ワークスペース版はファイルシステム I/O をせず純粋なパス計算だけで判定する
// (4) シンボリックリンク経由の迂回も検出する

describe('checkTeamMemorySecrets', () => {
  let projectRoot: string;
  let teamFile: string;
  let outsideFile: string;
  // 【補足】github-pat ルールに一致するダミーのシークレット（ghp_ + 36 文字）。
  const secret = `ghp_${'a'.repeat(36)}`;

  // 【補足】各テストごとに一時ディレクトリを作り、`.git` を置いて git ルート扱いにする
  // （getTeamAutoMemoryRoot が git ルートを基準にチームメモリの位置を決めるため）。
  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-guard-'));
    fs.mkdirSync(path.join(projectRoot, '.git'));
    teamFile = path.join(getTeamAutoMemoryRoot(projectRoot), 'feedback/x.md');
    outsideFile = path.join(projectRoot, 'src/config.ts');
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  // 【補足】チームパスへのシークレット書き込みが、共有される旨と検出ルールのラベル（GitHub PAT）を含む
  // エラーメッセージでブロックされ、メッセージに秘密そのものが含まれないことを確認する。
  it('blocks a secret written to a team path', () => {
    const msg = checkTeamMemorySecrets(
      teamFile,
      `token=${secret}`,
      projectRoot,
    );
    expect(msg).toMatch(
      /team memory is shared with all repository collaborators/i,
    );
    expect(msg).toContain('GitHub PAT');
    expect(msg).not.toContain(secret);
  });

  // 【補足】チームパスでも内容が安全なら null（許可）を返すこと。
  it('allows clean content on a team path', () => {
    expect(
      checkTeamMemorySecrets(
        teamFile,
        'Use real DBs in integration tests.',
        projectRoot,
      ),
    ).toBeNull();
  });

  // 【補足】チームディレクトリ外への書き込みはこのガードの対象外（null）であること。
  // 通常のソースファイル編集まで止めないための確認。
  it('ignores secrets written outside the team directory', () => {
    expect(
      checkTeamMemorySecrets(outsideFile, `token=${secret}`, projectRoot),
    ).toBeNull();
  });

  // 【補足】checkWorkspaceTeamMemorySecrets は no-follow（シンボリックリンク非追従）バックエンド用で、
  // パス文字列の計算だけで判定すべき。fs.existsSync / fs.realpathSync をスパイし、一度も呼ばれない
  // ことを検証する。また `.qwen/team-memory-other`（接頭辞が同じ別ディレクトリ）や `..` で外に出るパスを
  // 誤ってチームパス扱いしないことも確認する。
  // syncBuiltinESMExports() は、vi.spyOn で差し替えた CommonJS 側の fs 関数を ESM の名前付き
  // export にも反映させる Node.js の API（ESM では import した束縛が読み取り専用のため必要）。
  it('classifies no-follow workspace paths without pathname I/O or a host git root', () => {
    const file = path.join(projectRoot, '.qwen/team-memory/note.md');
    const exists = vi.spyOn(fs, 'existsSync');
    const realpath = vi.spyOn(fs, 'realpathSync');
    syncBuiltinESMExports();
    try {
      expect(
        checkWorkspaceTeamMemorySecrets(file, secret, projectRoot),
      ).toMatch(/team memory is shared/i);
      expect(
        checkWorkspaceTeamMemorySecrets(file, 'safe note', projectRoot),
      ).toBeNull();
      for (const relative of [
        '.qwen/team-memory-other/note.md',
        '.qwen/team-memory/../outside.md',
        'src/note.md',
      ])
        expect(
          checkWorkspaceTeamMemorySecrets(
            path.join(projectRoot, relative),
            secret,
            projectRoot,
          ),
        ).toBeNull();
      expect(exists).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      exists.mockRestore();
      realpath.mockRestore();
      syncBuiltinESMExports();
    }
  });

  // 【補足】ワークスペースが git ルートの下位ディレクトリ（session/）の場合の差異を確認する。
  // checkTeamMemorySecrets は git ルート基準（projectRoot/.qwen/team-memory）で判定するため
  // session/.qwen/team-memory は対象外（null）。一方ワークスペース版はワークスペース直下の
  // .qwen/team-memory を基準にするのでブロックする。
  it('anchors private team memory inside a workspace below a git root', () => {
    const workspace = path.join(projectRoot, 'session');
    fs.mkdirSync(workspace);
    const file = path.join(workspace, '.qwen/team-memory/note.md');

    expect(getTeamAutoMemoryRoot(workspace)).toBe(
      path.join(projectRoot, '.qwen/team-memory'),
    );
    expect(checkTeamMemorySecrets(file, secret, workspace)).toBeNull();
    expect(checkWorkspaceTeamMemorySecrets(file, secret, workspace)).toMatch(
      /team memory is shared/i,
    );
  });

  // 【補足】チームメモリを指すシンボリックリンク（alias）経由の書き込みも、実体パスで判定して
  // ブロックすることを確認する（リンクで迂回して秘密を共有ディレクトリに書かれるのを防ぐ）。
  it('blocks secrets written through a symlink into team memory', () => {
    const root = getTeamAutoMemoryRoot(projectRoot);
    fs.mkdirSync(root, { recursive: true });
    const alias = path.join(projectRoot, 'alias');
    fs.symlinkSync(root, alias, 'dir');

    expect(
      checkTeamMemorySecrets(
        path.join(alias, 'leak.md'),
        `token=${secret}`,
        projectRoot,
      ),
    ).toMatch(/team memory is shared/i);
  });
});
