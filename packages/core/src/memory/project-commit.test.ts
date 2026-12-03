/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクト層メモリの「コミット」処理の単体テスト。
// 対象は project-commit.ts（withProjectMemoryCommit による排他、抽出カーソル/meta.json の読み書き）と
// project-write.ts（commitProjectMemoryWrite(s): トピックファイル *.md の楽観的排他付き書き込みと
// MEMORY.md インデックスの再生成）、および store.ts の readAutoMemoryIndex()（読み取り時の自動修復）。
// 実ファイルシステムの一時ディレクトリを使い、並行書き込みの競合（ESTALE）、インデックス公開失敗時の
// 修復保留フラグ（projectIndexRebuildPending）、壊れたカーソルの退避（*.corrupted）、
// シンボリックリンク攻撃の拒否（ELOOP）などの安全性を検証する。
// 本体の主な呼び出し元: packages/core/src/tools/write-file.ts / edit.ts（メモリへの書き込み）、
// extract.ts / dream.ts（自動メモリ抽出・整理）。
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSandboxFileVersion } from '../sandbox/file-version.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import * as noFollowOpen from '../utils/no-follow-open.js';
import { rebuildManagedAutoMemoryIndex } from './indexer.js';
import {
  getAutoMemoryExtractCursorPath,
  getAutoMemoryMetadataPath,
  getAutoMemoryRoot,
} from './paths.js';
import {
  markProjectMemoryIndexPendingLocked,
  readProjectMemoryCursor,
  updateProjectMemoryMetadata,
  withProjectMemoryCommit,
} from './project-commit.js';
import {
  commitProjectMemoryWrite,
  commitProjectMemoryWrites,
  projectMemoryIndexWriteError,
} from './project-write.js';
import { MAX_INDEX_CHARS, MAX_INDEX_LINES } from './index-budget.js';
import { ensureAutoMemoryScaffold, readAutoMemoryIndex } from './store.js';

// 【補足】fixture: テストごとの一時ディレクトリ。project: その中の疑似リポジトリ。
// memory: getAutoMemoryRoot(project) が返すプロジェクトメモリのルート（トピックファイルと MEMORY.md の置き場）。
let fixture: string;
let project: string;
let memory: string;

// 【補足】各テストの前準備:
// 1. 一時ディレクトリを作り、QWEN_CODE_MEMORY_LOCAL を未設定（＝リポジトリ外の実行時ディレクトリに保存）にする。
// 2. QWEN_CODE_MEMORY_BASE_DIR を fixture/runtime に向け、実ユーザーのホーム配下を汚さないようにする。
// 3. ensureAutoMemoryScaffold() で空の MEMORY.md や抽出カーソルなどの雛形を作る。
// vi.stubEnv は環境変数を一時的に差し替える vitest の機能で、afterEach の vi.unstubAllEnvs() で元に戻す。
beforeEach(async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-commit-'));
  project = path.join(fixture, 'repo');
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', undefined);
  vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', path.join(fixture, 'runtime'));
  await fs.mkdir(project);
  await ensureAutoMemoryScaffold(project, new Date(0));
  memory = getAutoMemoryRoot(project);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(fixture, { recursive: true, force: true });
});

// 【補足】トピックファイル（frontmatter 付き Markdown）の内容を作るヘルパー。
// インデックス生成器はこの frontmatter の name を使って `[name](name.md)` 形式の行を作る。
const topic = (name: string) =>
  `---\ntype: project\nname: ${name}\n---\n${name}\n`;

// 【補足】2 つのトピック書き込みを Promise.all で並行に実行しても、コミットが直列化されるため
// MEMORY.md に両方のリンクが載る（片方の再生成がもう片方を上書きして消さない）ことを確認する。
it('publishes both topic writes into a shared index', async () => {
  await Promise.all(
    ['first', 'second'].map((name) => {
      const file = path.join(memory, `${name}.md`);
      return commitProjectMemoryWrite(memory, file, null, topic(name));
    }),
  );
  const index = await readAutoMemoryIndex(project);
  expect(index).toContain('[first](first.md)');
  expect(index).toContain('[second](second.md)');
});

// 【補足】ローカルモード（QWEN_CODE_MEMORY_LOCAL=1）ではメモリルートが `<project>/.qwen/memory` になり、
// そこにトピックとインデックスが書かれることを確認する。
it('commits project topics and their index in the current checkout in local mode', async () => {
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
  const root = getAutoMemoryRoot(project);
  const file = path.join(root, 'local.md');
  await commitProjectMemoryWrites(root, [
    { path: file, expected: null, content: topic('local') },
  ]);
  expect(root).toBe(path.join(project, '.qwen', 'memory'));
  expect(await readAutoMemoryIndex(project)).toContain('[local](local.md)');
});

// 【補足】ensureAutoMemoryScaffold() に owner（cwd / memoryBaseDir）を明示した場合、雛形の状態ファイル
// （抽出カーソル）は引数の checkout ではなく owner 側のメモリルートに作られることを確認する。
// worktree など「作業中のチェックアウト」と「メモリの持ち主」が異なる場合に必要な振る舞い。
it('writes scaffold state to the explicit owner instead of the active checkout', async () => {
  const selected = path.join(fixture, 'selected');
  const checkout = path.join(fixture, 'checkout');
  await ensureAutoMemoryScaffold(checkout, undefined, {
    cwd: selected,
    memoryBaseDir: path.join(fixture, 'runtime'),
  });
  expect(
    await readProjectMemoryCursor(getAutoMemoryRoot(selected)),
  ).toBeDefined();
  expect(
    await readProjectMemoryCursor(getAutoMemoryRoot(checkout)),
  ).toBeUndefined();
});

// 【補足】ベースディレクトリ自体がシンボリックリンク（別名）でも正常に使えること、一方で MEMORY.md が
// 外部ファイルへのシンボリックリンクに差し替えられた場合は読み取りを ELOOP で拒否することを確認する。
// 前者は正当な設定、後者はリポジトリ外のファイルを読ませる攻撃への防御。
// it.skipIf(...).each([...]) は「条件付きスキップ」と「パラメータ化テスト」の組み合わせ（Java の
// JUnit @ParameterizedTest に近い）。Windows はシンボリックリンク作成に権限が要るため除外している。
it.skipIf(process.platform === 'win32').each([false, true])(
  'supports a runtime base alias and rejects a symlinked index (local: %s)',
  async (local) => {
    const alias = local
      ? path.join(project, '.qwen')
      : path.join(fixture, 'runtime-alias');
    await fs.symlink(path.join(fixture, 'runtime'), alias, 'dir');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', alias);
    if (local) {
      vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
      await ensureAutoMemoryScaffold(project, new Date(0));
    }
    expect(await readAutoMemoryIndex(project)).toBe('');
    const target = path.join(fixture, 'other-index.md');
    await fs.writeFile(target, 'Outside project memory');
    const index = path.join(getAutoMemoryRoot(project), 'MEMORY.md');
    await fs.unlink(index);
    await fs.symlink(target, index);
    await expect(readAutoMemoryIndex(project)).rejects.toMatchObject({
      code: 'ELOOP',
    });
  },
);

// 【補足】楽観的排他制御（optimistic concurrency）の検証。同じファイルバージョン（スナップショット）を
// 前提にした 2 つの書き込みを同時に投げると、先にコミットされた方だけが成功し、もう一方は ESTALE で
// 拒否され、ファイル内容は勝者の内容になることを確認する。exists はファイルが既存か新規かの切り替え。
// Promise.allSettled は成功/失敗どちらも待って結果を配列で返す（Promise.all と違い 1 つの失敗で中断しない）。
it.each([false, true])(
  'rejects a second writer holding the same snapshot (exists: %s)',
  async (exists) => {
    const file = path.join(memory, 'same.md');
    if (exists) await fs.writeFile(file, topic('original'));
    const version = getSandboxFileVersion(file);
    const earlier = commitProjectMemoryWrite(
      memory,
      file,
      version,
      topic('first'),
    );
    const later = commitProjectMemoryWrite(
      memory,
      file,
      version,
      topic('second'),
    );
    const results = await Promise.allSettled([earlier, later]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const conflict = results.find((result) => result.status === 'rejected');
    expect(conflict).toMatchObject({ reason: { code: 'ESTALE' } });
    const saved = await fs.readFile(file, 'utf-8');
    expect(saved).toBe(
      results[0].status === 'fulfilled' ? topic('first') : topic('second'),
    );
  },
);

// 【補足】MEMORY.md は自動生成物なので、モデルが直接書き込もうとしても拒否されることを確認する。
// projectMemoryIndexWriteError() はツール側で事前チェックに使うエラーメッセージ生成関数。
it('refuses to overwrite the generated index', async () => {
  const file = path.join(memory, 'MEMORY.md');
  expect(projectMemoryIndexWriteError(memory, file)).toContain('topic file');
  await expect(
    commitProjectMemoryWrite(
      memory,
      file,
      getSandboxFileVersion(file),
      'unapproved',
    ),
  ).rejects.toThrow('generated automatically');
  expect(await fs.readFile(file, 'utf-8')).toBe('');
});

// 【補足】MEMORY.md の位置にディレクトリを置いてインデックス書き込みを失敗させても、トピック自体は保存され、
// カーソルに projectIndexRebuildPending=true（再構築保留）が記録されることを確認する。
// 障害を取り除いた後の readAutoMemoryIndex() で自動修復され、フラグが消えることまで検証する。
it('repairs a topic write when the generated index could not be published', async () => {
  const file = path.join(memory, 'interrupted.md');
  const index = path.join(memory, 'MEMORY.md');
  await fs.unlink(index);
  await fs.mkdir(index);
  await commitProjectMemoryWrite(memory, file, null, topic('interrupted'));
  expect(await fs.readFile(file, 'utf-8')).toBe(topic('interrupted'));
  expect(await readProjectMemoryCursor(memory)).toMatchObject({
    projectIndexRebuildPending: true,
  });

  await fs.rmdir(index);
  expect(await readAutoMemoryIndex(project)).toContain(
    '[interrupted](interrupted.md)',
  );
  expect(await readProjectMemoryCursor(memory)).not.toHaveProperty(
    'projectIndexRebuildPending',
  );
});

// 【補足】抽出カーソルが不正な JSON に壊れていても書き込みは成功し、既存・新規トピックがインデックスに
// 載ること、そして壊れたカーソルは削除されず `*.corrupted` として 1 つ退避され、後で調査できることを確認する。
it('recovers project topic writes and preserves a malformed cursor for inspection', async () => {
  await commitProjectMemoryWrite(
    memory,
    path.join(memory, 'kept.md'),
    null,
    topic('kept'),
  );
  const published = await readAutoMemoryIndex(project);
  expect(published).toContain('[kept](kept.md)');

  const cursor = getAutoMemoryExtractCursorPath(project);
  await fs.writeFile(cursor, '{ invalid JSON');

  const newFile = path.join(memory, 'new.md');
  await expect(
    commitProjectMemoryWrite(memory, newFile, null, topic('new')),
  ).resolves.toBeUndefined();
  await expect(fs.readFile(newFile, 'utf-8')).resolves.toBe(topic('new'));
  expect(await readAutoMemoryIndex(project)).toContain('[kept](kept.md)');
  expect(await readAutoMemoryIndex(project)).toContain('[new](new.md)');
  const backups = (await fs.readdir(path.dirname(cursor))).filter((name) =>
    name.endsWith('.corrupted'),
  );
  expect(backups).toHaveLength(1);
  await expect(
    fs.readFile(path.join(path.dirname(cursor), backups[0]), 'utf-8'),
  ).resolves.toBe('{ invalid JSON');
});

// 【補足】カーソルが読み取り不可（chmod 000 → EACCES）でも書き込みが成功し、修復保留フラグが残らないことを確認する。
// arePermissionBitsEnforced() は root 実行や Windows などパーミッションが効かない環境でスキップするための判定。
it.skipIf(!arePermissionBitsEnforced())(
  'recovers a cursor whose owner read permission was removed',
  async () => {
    const cursor = getAutoMemoryExtractCursorPath(project);
    await fs.chmod(cursor, 0o000);
    await expect(fs.readFile(cursor)).rejects.toMatchObject({ code: 'EACCES' });
    const file = path.join(memory, 'new.md');

    await commitProjectMemoryWrite(memory, file, null, topic('new'));

    await expect(fs.readFile(file, 'utf-8')).resolves.toBe(topic('new'));
    await expect(readProjectMemoryCursor(memory)).resolves.not.toHaveProperty(
      'projectIndexRebuildPending',
    );
  },
);

// 【補足】MEMORY.md が無く、かつ読めないトピックがある状態で雛形作成を行うと、不完全なインデックスを
// 公開せずに修復保留のままにすること、トピックが読めるようになった後の読み取りで修復されることを確認する。
it.skipIf(!arePermissionBitsEnforced())(
  'scaffolds a missing index with an unreadable topic and leaves repair pending',
  async () => {
    const index = path.join(memory, 'MEMORY.md');
    const unseen = path.join(memory, 'unseen.md');
    await fs.writeFile(unseen, topic('unseen'), { mode: 0o000 });
    await fs.unlink(index);

    await expect(ensureAutoMemoryScaffold(project)).resolves.toBeUndefined();
    await expect(fs.access(index)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readProjectMemoryCursor(memory)).resolves.toMatchObject({
      projectIndexRebuildPending: true,
    });

    await fs.chmod(unseen, 0o600);
    await expect(readAutoMemoryIndex(project)).resolves.toContain(
      '[unseen](unseen.md)',
    );
  },
);

// 【補足】カーソル破損とトピック読み取り不可が重なり、走査が不完全で修復できない場合でも、
// 既に公開済みの MEMORY.md は不完全な内容で上書きされず、壊れたカーソルの退避も 1 つだけ行われることを確認する。
it.skipIf(!arePermissionBitsEnforced())(
  'keeps the published index and quarantined cursor when an incomplete scan prevents recovery',
  async () => {
    const topicPath = path.join(memory, 'kept.md');
    await commitProjectMemoryWrite(memory, topicPath, null, topic('kept'));
    const published = await readAutoMemoryIndex(project);
    const cursor = getAutoMemoryExtractCursorPath(project);
    await fs.writeFile(cursor, '{ invalid JSON');
    await fs.chmod(topicPath, 0o000);

    await expect(readAutoMemoryIndex(project)).resolves.toBe(published);
    await expect(readProjectMemoryCursor(memory)).resolves.toMatchObject({
      projectIndexRebuildPending: true,
    });
    const backups = (await fs.readdir(path.dirname(cursor))).filter((name) =>
      name.endsWith('.corrupted'),
    );
    expect(backups).toHaveLength(1);
    await expect(
      fs.readFile(path.join(path.dirname(cursor), backups[0]), 'utf-8'),
    ).resolves.toBe('{ invalid JSON');
  },
);

// 【補足】rebuildManagedAutoMemoryIndex() がトピック読み取り失敗で例外になっても公開済みインデックスは維持され、
// 修復保留フラグが立つこと、権限を戻した後の読み取りで再試行されて新旧両方のトピックが載ることを確認する。
// try/finally で権限を必ず戻すのは、失敗時でも afterEach の削除が EACCES で失敗しないようにするため。
it.skipIf(!arePermissionBitsEnforced())(
  'keeps the published index and retries repair after an unreadable topic becomes readable',
  async () => {
    const kept = path.join(memory, 'kept.md');
    await commitProjectMemoryWrite(memory, kept, null, topic('kept'));
    const published = await readAutoMemoryIndex(project);
    expect(published).toContain('[kept](kept.md)');
    await fs.writeFile(path.join(memory, 'new.md'), topic('new'));

    await fs.chmod(kept, 0o000);
    try {
      await expect(rebuildManagedAutoMemoryIndex(project)).rejects.toThrow(
        'a topic file could not be read',
      );
      await expect(readAutoMemoryIndex(project)).resolves.toBe(published);
      await expect(readProjectMemoryCursor(memory)).resolves.toMatchObject({
        projectIndexRebuildPending: true,
      });
    } finally {
      await fs.chmod(kept, 0o600);
    }

    const repaired = await readAutoMemoryIndex(project);
    expect(repaired).toContain('[kept](kept.md)');
    expect(repaired).toContain('[new](new.md)');
    await expect(readProjectMemoryCursor(memory)).resolves.not.toHaveProperty(
      'projectIndexRebuildPending',
    );
  },
);

// 【補足】読み取り中に別の書き込みが割り込む競合（race）の再現テスト。
// vi.spyOn で openNoFollow を差し替え、MEMORY.md を開いた直後に別コミット（raced.md 追加＋保留フラグ設定）を
// 実行させる。このとき読み取り側は開いた時点の公開済みインデックスを返し（raced.md は含まない）、
// 保留フラグは残る。spy を元に戻した次の読み取りで修復され raced.md が載ることを確認する。
// needsRepair=true では、読み取り前から修復保留状態にしておくケースも検証する。
it.each([false, true])(
  'keeps the published catalog during a new write (repair before read: %s)',
  async (needsRepair) => {
    await commitProjectMemoryWrite(
      memory,
      path.join(memory, 'kept.md'),
      null,
      topic('kept'),
    );
    if (needsRepair) {
      await withProjectMemoryCommit(memory, () =>
        markProjectMemoryIndexPendingLocked(memory),
      );
    }
    const open = noFollowOpen.openNoFollow;
    let racingWriteStarted = false;
    const spy = vi
      .spyOn(noFollowOpen, 'openNoFollow')
      .mockImplementation(async (file, options) => {
        const handle = await open(file, options);
        if (!racingWriteStarted && path.basename(file) === 'MEMORY.md') {
          racingWriteStarted = true;
          await withProjectMemoryCommit(memory, async () => {
            await markProjectMemoryIndexPendingLocked(memory);
            await fs.writeFile(path.join(memory, 'raced.md'), topic('raced'));
          });
        }
        return handle;
      });
    try {
      const result = await readAutoMemoryIndex(project);
      expect(result).toContain('[kept](kept.md)');
      expect(result).not.toContain('raced.md');
      expect(await readProjectMemoryCursor(memory)).toMatchObject({
        projectIndexRebuildPending: true,
      });
    } finally {
      spy.mockRestore();
    }
    expect(await readAutoMemoryIndex(project)).toContain('[raced](raced.md)');
    expect(await readProjectMemoryCursor(memory)).not.toHaveProperty(
      'projectIndexRebuildPending',
    );
  },
);

// 【補足】複数トピックの一括書き込み（commitProjectMemoryWrites）は全件の事前検証を先に行う。
// 1 件でもバージョン不一致（他者が先に編集）なら ESTALE で全体を拒否し、新規ファイルも作られないこと
// （部分的な適用が起きない＝原子性）を確認する。
it('validates the entire approved batch before publishing any topic', async () => {
  const existing = path.join(memory, 'existing.md');
  const addition = path.join(memory, 'addition.md');
  await fs.writeFile(existing, topic('before'));
  const version = getSandboxFileVersion(existing);
  await atomicWriteFile(existing, topic('concurrent edit'));
  await expect(
    commitProjectMemoryWrites(memory, [
      { path: addition, expected: null, content: topic('addition') },
      { path: existing, expected: version, content: topic('approved update') },
    ]),
  ).rejects.toMatchObject({ code: 'ESTALE' });
  await expect(fs.stat(addition)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(existing, 'utf-8')).toBe(topic('concurrent edit'));
  expect(await readProjectMemoryCursor(memory)).not.toHaveProperty(
    'projectIndexRebuildPending',
  );
});

// 【補足】205 件のトピックでインデックスの上限（MAX_INDEX_LINES / MAX_INDEX_CHARS）を超える場合、
// 「一部のみ記載」の WARNING 注記を付けたうえで、注記込みで上限内に収まることを確認する。
// MEMORY.md はシステムプロンプトに読み込まれるため、サイズ上限はコンテキストウィンドウ節約のために重要。
// `!`（非 null アサーション）は「null でない」とコンパイラに伝える TypeScript 構文。
it('includes the notices in the generated project index budget', async () => {
  await commitProjectMemoryWrites(
    memory,
    Array.from({ length: 205 }, (_, number) => ({
      path: path.join(memory, `topic-${number}.md`),
      expected: null,
      content: topic(`Topic ${number}`),
    })),
  );
  const index = (await readAutoMemoryIndex(project))!;
  expect(index).toContain('WARNING: MEMORY.md');
  expect(index.split('\n').length).toBeLessThanOrEqual(MAX_INDEX_LINES);
  expect(index.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
  expect(
    (await fs.readdir(memory)).filter((name) => name !== 'MEMORY.md'),
  ).toHaveLength(205);
});

// 【補足】meta.json への独立した 2 つの更新（抽出側と dream 側）を並行実行しても両方の変更が保持され、
// updatedAt は古い日時で巻き戻らず新しい方になることを確認する（read-modify-write の直列化の検証）。
it('merges independent metadata updates without rewinding updatedAt', async () => {
  const older = new Date('2026-11-18T00:00:00.000Z');
  const newer = new Date('2026-11-23T00:00:00.000Z');
  await Promise.all([
    updateProjectMemoryMetadata(project, newer, (meta) => {
      meta.lastExtractionSessionId = 'extract';
    }),
    updateProjectMemoryMetadata(project, older, (meta) => {
      meta.lastDreamSessionId = 'dream';
    }),
  ]);
  expect(
    JSON.parse(await fs.readFile(getAutoMemoryMetadataPath(project), 'utf-8')),
  ).toMatchObject({
    lastExtractionSessionId: 'extract',
    lastDreamSessionId: 'dream',
    updatedAt: newer.toISOString(),
  });
});

// 【補足】シンボリックリンクによるパス乗っ取りへの防御を段階的に確認する:
// 1. カーソルファイルが外部へのリンク → 読み取り・書き込みとも ELOOP で拒否し、外部ファイルは変更しない。
// 2. メモリルートの親がリンク → 'Refusing symlinked memory root' で拒否。
// 3. さらに上位（projects ディレクトリ）がリンク → 実行時ディレクトリ外として拒否し、外部にディレクトリを作らない。
// いずれもコールバック mutate が一度も呼ばれない（＝ロック取得前に止まる）ことも確認する。
it.skipIf(process.platform === 'win32')(
  'rejects symlinked state files and managed ancestors',
  async () => {
    const outside = path.join(fixture, 'outside');
    await fs.mkdir(outside);
    const cursorPath = getAutoMemoryExtractCursorPath(project);
    const outsideCursor = path.join(outside, 'cursor.json');
    await fs.writeFile(outsideCursor, '{}');
    await fs.rm(cursorPath);
    await fs.symlink(outsideCursor, cursorPath);
    await expect(readProjectMemoryCursor(memory)).rejects.toMatchObject({
      code: 'ELOOP',
    });
    await expect(
      commitProjectMemoryWrite(
        memory,
        path.join(memory, 'untouched.md'),
        null,
        topic('untouched'),
      ),
    ).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(fs.readFile(outsideCursor, 'utf-8')).resolves.toBe('{}');

    const parent = path.dirname(memory);
    await fs.rm(parent, { recursive: true });
    await fs.symlink(outside, parent);
    const mutate = vi.fn();
    await expect(withProjectMemoryCommit(memory, mutate)).rejects.toThrow(
      'Refusing symlinked memory root',
    );

    const projects = path.dirname(parent);
    await fs.rm(projects, { recursive: true });
    await fs.symlink(outside, projects, 'dir');
    await expect(withProjectMemoryCommit(memory, mutate)).rejects.toThrow(
      'outside its runtime directory',
    );
    await expect(
      fs.stat(path.join(outside, path.basename(parent))),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(mutate).not.toHaveBeenCalled();
  },
);
