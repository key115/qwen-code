/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dream-operations.ts の applyDreamOperations() を一時ディレクトリ上の実ファイルで検証するテスト。
// 「ドリーム」（自動メモリの定期整理）でエージェントが書いた操作マニフェスト（.dream-operations.json）に従い、
// 旧メモリファイルを削除する処理が、不正・危険な操作では一切削除せずに中止すること（全か無か）を重点的に確認する。
// - 呼び出し元は packages/core/src/memory/dream.ts と user-dream.ts。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';

// 【補足】大文字小文字を区別しないファイルシステム（macOS 既定など）を Linux 上で再現するための別名表。
// lstat / realpath だけを差し替え、登録された別名パスを実パスとして解決させる。
const pathAliases = vi.hoisted(() => new Map<string, string>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (filePath: Parameters<typeof actual.lstat>[0]) =>
      actual.lstat(pathAliases.get(String(filePath)) ?? filePath),
    realpath: (filePath: Parameters<typeof actual.realpath>[0]) =>
      actual.realpath(pathAliases.get(String(filePath)) ?? filePath),
  };
});

// 【補足】有効な構造化メモリ（YAML front matter に type/name/description/category/keywords/usage_scenarios を持つ
// Markdown）を生成するヘルパー。統合先・分割先が「有効なメモリ」と判定されるために必要な形式。
function memory(type: string, name: string): string {
  return `---\ntype: ${type}\nname: ${name}\ndescription: ${name}\ncategory: tool_experience\nkeywords:\n  - ${name}\n  - ${name} detail\nusage_scenarios:\n  - Applying ${name}\n---\n\n${name}\n`;
}

// 【補足】ドリーム実行前のスナップショット（相対パス → 内容）を作る。applyDreamOperations() はこれと現在の内容を比較し、
// 実行中に他から変更されたファイルや、スナップショットに無いファイルの削除を拒否する。
// `as const` でタプル型 [string, {content}] として扱わせ、Map のコンストラクタに渡せるようにしている。
async function snapshotDeletes(
  memoryRoot: string,
  ...relativePaths: string[]
): Promise<Map<string, { content: string }>> {
  return new Map(
    await Promise.all(
      relativePaths.map(
        async (relativePath) =>
          [
            relativePath,
            {
              content: await fs.readFile(
                path.join(memoryRoot, relativePath),
                'utf-8',
              ),
            },
          ] as const,
      ),
    ),
  );
}

describe('Dream operations', () => {
  let tempDir: string;
  let memoryRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-operations-'));
    memoryRoot = path.join(tempDir, 'memory');
    await fs.mkdir(path.join(memoryRoot, 'feedback'), { recursive: true });
  });

  afterEach(async () => {
    pathAliases.clear();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】正常系: 分割先 2 ファイルがともに有効なメモリなら、分割元が削除され、件数が結果に反映される。
  it('deletes a split source only after every target is valid', async () => {
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'long.md'),
      memory('feedback', 'Long'),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'rule-a.md'),
      memory('feedback', 'Rule A'),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'rule-b.md'),
      memory('feedback', 'Rule B'),
    );
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/long.md'],
        operations: [
          {
            type: 'split',
            source: 'feedback/long.md',
            targets: ['feedback/rule-a.md', 'feedback/rule-b.md'],
          },
        ],
      }),
    );

    const result = await applyDreamOperations(
      memoryRoot,
      await snapshotDeletes(memoryRoot, 'feedback/long.md'),
    );

    expect(result).toEqual({
      deletedPaths: ['feedback/long.md'],
      dedupedEntries: 0,
      splitEntries: 1,
    });
    await expect(
      fs.stat(path.join(memoryRoot, 'feedback', 'long.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】統合先が旧形式（必須フィールド不足）のメモリなら、内容が失われる恐れがあるため統合元を削除しない。
  it('keeps a dedupe source when its target is not structured', async () => {
    const source = path.join(memoryRoot, 'feedback', 'source.md');
    const target = path.join(memoryRoot, 'feedback', 'target.md');
    await fs.writeFile(source, memory('feedback', 'Source'));
    await fs.writeFile(
      target,
      '---\ntype: feedback\nname: Target\ndescription: Legacy\n---\nBody',
    );
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/source.md'],
        operations: [
          {
            type: 'dedupe',
            sources: ['feedback/source.md'],
            target: 'feedback/target.md',
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/source.md'),
      ),
    ).rejects.toThrow('target is not a valid memory');
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Source');
  });

  // 【補足】'../outside.md' のようなメモリルート外へのパスが 1 つでもあれば、正当な削除も含めて何も削除しない。
  // 処理後はマニフェスト自体が削除される（不正なマニフェストを次回再適用しないため）。
  it('rejects traversal before deleting any source and removes the manifest', async () => {
    const source = path.join(memoryRoot, 'feedback', 'source.md');
    const outside = path.join(tempDir, 'outside.md');
    await fs.writeFile(source, memory('feedback', 'Source'));
    await fs.writeFile(outside, 'outside');
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/source.md', '../outside.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/source.md'),
      ),
    ).rejects.toThrow('unsafe path');
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Source');
    await expect(fs.readFile(outside, 'utf-8')).resolves.toBe('outside');
    await expect(
      fs.stat(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】分割先が存在しない場合は例外になり、分割元は残る。
  it('keeps all sources when one replacement target is invalid', async () => {
    const source = path.join(memoryRoot, 'feedback', 'source.md');
    await fs.writeFile(source, memory('feedback', 'Source'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/source.md'],
        operations: [
          {
            type: 'split',
            source: 'feedback/source.md',
            targets: ['feedback/missing.md', 'feedback/also-missing.md'],
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/source.md'),
      ),
    ).rejects.toThrow();
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Source');
  });

  // 【補足】シンボリックリンクの削除指定は拒否する（リンク先の実体を誤って消す・ルート外を指す攻撃を防ぐため）。
  it('rejects a symlink alias instead of deleting its target', async () => {
    const target = path.join(memoryRoot, 'feedback', 'target.md');
    const alias = path.join(memoryRoot, 'feedback', 'alias.md');
    await fs.writeFile(target, memory('feedback', 'Target'));
    await fs.symlink(target, alias);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/alias.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/alias.md'),
      ),
    ).rejects.toThrow('symlink');
    await expect(fs.readFile(target, 'utf-8')).resolves.toContain('Target');
    await expect(fs.lstat(alias)).resolves.toBeDefined();
  });

  // 【補足】pinned/（ユーザーが固定した重要メモリ）は保護対象で、ドリームからは削除できない。
  it('rejects operations that delete pinned memory', async () => {
    const pinnedDir = path.join(memoryRoot, 'pinned');
    const pinnedFile = path.join(pinnedDir, 'important.md');
    await fs.mkdir(pinnedDir, { recursive: true });
    await fs.writeFile(pinnedFile, memory('project', 'Important'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['pinned/important.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'pinned/important.md'),
      ),
    ).rejects.toThrow('unsafe path');
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toContain(
      'Important',
    );
  });

  // 【補足】保護パス（pinned/ やインデックス MEMORY.md）は大文字小文字を変えた指定でも拒否する
  // （大文字小文字を区別しないファイルシステムでは同じファイルを指すため）。
  it.each(['Pinned/important.md', 'memory.md'])(
    'rejects case variants of protected path %s',
    async (protectedPath) => {
      await fs.writeFile(
        path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
        JSON.stringify({
          version: 1,
          delete: [protectedPath],
          operations: [],
        }),
      );

      await expect(applyDreamOperations(memoryRoot, new Map())).rejects.toThrow(
        'unsafe path',
      );
    },
  );

  // 【補足】統合先 'PREFS.md' が実ファイル解決後に削除対象 'prefs.md' と同一になる場合、
  // 「統合先を削除する」矛盾した操作として拒否する。pathAliases で大文字小文字の別名を再現している。
  it('compares delete and target identities after filesystem resolution', async () => {
    const target = path.join(memoryRoot, 'feedback', 'prefs.md');
    const source = path.join(memoryRoot, 'feedback', 'other.md');
    const targetAlias = path.join(memoryRoot, 'feedback', 'PREFS.md');
    await fs.writeFile(target, memory('feedback', 'Preferences'));
    await fs.writeFile(source, memory('feedback', 'Other'));
    pathAliases.set(targetAlias, target);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/prefs.md', 'feedback/other.md'],
        operations: [
          {
            type: 'dedupe',
            sources: ['feedback/other.md'],
            target: 'feedback/PREFS.md',
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(
          memoryRoot,
          'feedback/prefs.md',
          'feedback/other.md',
        ),
      ),
    ).rejects.toThrow('target cannot also be deleted');
    await expect(fs.readFile(target, 'utf-8')).resolves.toContain(
      'Preferences',
    );
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Other');
  });

  // 【補足】実行前スナップショットに無いファイル（ドリーム中に作られた／対象外）は削除できない。
  it('rejects deletion of a file absent from the pre-dream snapshot', async () => {
    const unrelated = path.join(memoryRoot, 'feedback', 'unrelated.md');
    await fs.writeFile(unrelated, memory('feedback', 'Unrelated'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/unrelated.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(memoryRoot, await snapshotDeletes(memoryRoot)),
    ).rejects.toThrow('pre-dream snapshot');
    await expect(fs.readFile(unrelated, 'utf-8')).resolves.toContain(
      'Unrelated',
    );
  });

  // 【補足】スナップショット取得後に他のプロセス（例: 並行するメモリ抽出）が内容を更新していたら削除しない。
  // 更新を失わないための楽観的な競合検出。
  it('rejects deletion when the source changed after the snapshot', async () => {
    const relativePath = 'feedback/source.md';
    const source = path.join(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Original'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Concurrent update'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({ version: 1, delete: [relativePath], operations: [] }),
    );

    await expect(applyDreamOperations(memoryRoot, before)).rejects.toThrow(
      'source changed during the run',
    );
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain(
      'Concurrent update',
    );
  });
});
