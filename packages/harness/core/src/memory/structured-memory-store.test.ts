/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import {
  getScopedAutoMemoryDirs,
  getUserAutoMemoryDir,
  validateAutoMemoryWriteScope,
} from './structured-memory-store.js';

// 【補足】このファイルの役割: structured-memory-store.ts の「スコープ別の自動メモリ」を検証する。
// 自動メモリには USER スコープ（全プロジェクト共通、~/.qwen/memory など）と PROJECT スコープ（プロジェクト固有）があり、
// それぞれ個別に有効/無効を切り替えられる。検証対象:
// - getScopedAutoMemoryDirs(): 有効なスコープのディレクトリ一覧を返す
// - validateAutoMemoryWriteScope(): tools/edit.ts・tools/write-file.ts から呼ばれ、メモリファイルへの書き込みが
//   無効なスコープ宛てでないか、内容のフロントマター（metadata.type）が書き込み先スコープと矛盾しないかを検査する。
//   問題があればエラーメッセージ文字列、問題なければ null を返す。

// 【補足】必要なメソッドだけを持つ Config の偽物（スタブ）を作る。scopes で USER/PROJECT の有効状態を指定する。
function createConfig(scopes: { user: boolean; project: boolean }): Config {
  return {
    storage: {
      getProjectMemoryTempDir: () => '/tmp/project-memory',
    },
    isAutoMemoryUserScopeEnabled: () => scopes.user,
    isAutoMemoryProjectScopeEnabled: () => scopes.project,
  } as unknown as Config;
}

describe('independent auto-memory scopes', () => {
  // 【補足】4 通りの組み合わせで、有効なスコープだけが USER → PROJECT の順で返ることを確認する。
  // `as const` でタプル型に固定し、各ケースを (scopes, expected) として受け取れるようにしている。
  it.each([
    [{ user: true, project: true }, ['user', 'project']],
    [{ user: true, project: false }, ['user']],
    [{ user: false, project: true }, ['project']],
    [{ user: false, project: false }, []],
  ] as const)('selects enabled roots for %o', (scopes, expected) => {
    expect(getScopedAutoMemoryDirs(createConfig(scopes)).map(({ scope }) => scope))
      .toEqual(expected);
  });

  // 【補足】PROJECT スコープ無効時に、そのディレクトリ内の MEMORY.md へ書こうとすると拒否されることを確認する。
  it('rejects writes to a disabled PROJECT root in USER-only mode', () => {
    expect(
      validateAutoMemoryWriteScope(
        '/tmp/project-memory/MEMORY.md',
        '- [Item](item.md) — item',
        createConfig({ user: true, project: false }),
      ),
    ).toBe('The project-scope auto-memory directory is disabled.');
  });

  // 【補足】上の逆。USER スコープ無効時に USER ディレクトリへの書き込みが拒否される。
  it('rejects writes to a disabled USER root in PROJECT-only mode', () => {
    expect(
      validateAutoMemoryWriteScope(
        `${getUserAutoMemoryDir()}/MEMORY.md`,
        '- [Item](item.md) — item',
        createConfig({ user: false, project: true }),
      ),
    ).toBe('The user-scope auto-memory directory is disabled.');
  });

  // 【補足】書き込み先は有効な USER ディレクトリでも、内容のフロントマターが `type: project`（プロジェクト用の記憶）なら拒否する。
  // project 型のメモリはプロジェクトスコープに置くべきもので、そのスコープが無効なので保存先が無い、という扱い。
  it('rejects PROJECT-pinned content in the active USER root', () => {
    expect(
      validateAutoMemoryWriteScope(
        `${getUserAutoMemoryDir()}/project-context.md`,
        '---\nmetadata:\n  type: project\n---\nProject context',
        createConfig({ user: true, project: false }),
      ),
    ).toContain('The project-scope directory is not active.');
  });

  // 【補足】上の逆。`type: user`（ユーザー個人の好み等）を PROJECT ディレクトリに書こうとすると拒否される。
  it('rejects USER-pinned content in the active PROJECT root', () => {
    expect(
      validateAutoMemoryWriteScope(
        '/tmp/project-memory/user-preference.md',
        '---\nmetadata:\n  type: user\n---\nUser preference',
        createConfig({ user: false, project: true }),
      ),
    ).toContain('The user-scope directory is not active.');
  });
});
