/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーレベル（プロジェクト横断）の自動メモリ（User Memory）に関する
// 複数モジュールの結合的なユニットテスト。
// - paths.ts: User Memory の配置場所（{QWEN_CODE_MEMORY_BASE_DIR}/memories）とパス判定関数
// - store.ts: ディレクトリと MEMORY.md（索引）の雛形作成・読み込み
// - scan.ts / indexer.ts: メモリ文書（frontmatter 付き Markdown）の走査と索引の再構築
// - prompt.ts: システムプロンプトへの USER / PROJECT 両メモリ索引の埋め込み
// buildManagedAutoMemoryPrompt は packages/core/src/memory/remember.ts などから呼ばれる。
// 実ファイルシステム上の一時ディレクトリを使うため、モックはほぼ使わない。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  USER_AUTO_MEMORY_DIRNAME,
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
  getUserAutoMemoryTopicPath,
  isAnyAutoMemPath,
  isAutoMemPath,
  isUserAutoMemPath,
} from './paths.js';
import {
  ensureUserAutoMemoryScaffold,
  readUserAutoMemoryIndex,
} from './store.js';
import { scanUserAutoMemoryTopicDocuments } from './scan.js';
import { rebuildUserAutoMemoryIndex } from './indexer.js';
import { buildManagedAutoMemoryPrompt } from './prompt.js';

describe('user-level auto-memory', () => {
  let tempDir: string;
  let projectRoot: string;
  let previousBaseDir: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'user-memory-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    previousBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = tempDir;
    // Defensive: paths.ts memoizes getAutoMemoryRoot by projectRoot.
    // Each test uses a fresh mkdtemp dir so collisions are impossible
    // today, but clearing keeps the suite robust if a future test reuses
    // a projectRoot string.
    //
    // 日本語
    // 防御的措置: paths.ts は getAutoMemoryRoot を projectRoot ごとにメモ化（キャッシュ）している。
    // 各テストは新しい mkdtemp ディレクトリを使うので現状は衝突し得ないが、
    // 将来のテストが同じ projectRoot 文字列を再利用してもスイートが壊れないようにクリアしておく。
    clearAutoMemoryRootCache();
  });

  afterEach(async () => {
    if (previousBaseDir === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBaseDir;
    }
    // 【補足】maxRetries / retryDelay は、削除中にファイルがまだ使用中（主に Windows の EBUSY 等）でも
    // 再試行して後片付けを確実にするための指定。
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】パス計算・パス判定のテスト。isUserAutoMemPath / isAutoMemPath / isAnyAutoMemPath は
  // 権限判定などで「そのパスがメモリ領域内か」を判断するのに使われるため、境界の取り違えはセキュリティに直結する。
  describe('paths', () => {
    it('places user memory at {QWEN_CODE_MEMORY_BASE_DIR}/memories', () => {
      expect(getUserAutoMemoryRoot()).toBe(
        path.join(tempDir, USER_AUTO_MEMORY_DIRNAME),
      );
      expect(getUserAutoMemoryIndexPath()).toBe(
        path.join(
          tempDir,
          USER_AUTO_MEMORY_DIRNAME,
          AUTO_MEMORY_INDEX_FILENAME,
        ),
      );
      expect(getUserAutoMemoryTopicPath('user')).toBe(
        path.join(tempDir, USER_AUTO_MEMORY_DIRNAME, 'user.md'),
      );
    });

    it('isUserAutoMemPath accepts paths under the user root, rejects others', () => {
      const userRoot = getUserAutoMemoryRoot();
      expect(isUserAutoMemPath(path.join(userRoot, 'user', 'role.md'))).toBe(
        true,
      );
      expect(isUserAutoMemPath(userRoot)).toBe(true);
      expect(isUserAutoMemPath(path.join(tempDir, 'unrelated.md'))).toBe(false);
      // Path-traversal — relative resolves to '..'
      // 日本語: パストラバーサル（path traversal）— 相対パスが '..' に解決されるケースは拒否されるべき。
      expect(isUserAutoMemPath(path.join(userRoot, '..', 'escape.md'))).toBe(
        false,
      );
    });

    it('isAnyAutoMemPath accepts paths in either the project or the user root', () => {
      const projectMemoryRoot = getAutoMemoryRoot(projectRoot);
      const userRoot = getUserAutoMemoryRoot();

      expect(
        isAnyAutoMemPath(
          path.join(projectMemoryRoot, 'feedback', 'x.md'),
          projectRoot,
        ),
      ).toBe(true);
      expect(
        isAnyAutoMemPath(path.join(userRoot, 'user', 'y.md'), projectRoot),
      ).toBe(true);
      expect(
        isAnyAutoMemPath(path.join(tempDir, 'outside.md'), projectRoot),
      ).toBe(false);

      // Symmetric check: project-only helper should reject the user path
      // 日本語: 対称性の確認: プロジェクト専用の判定関数は User Memory のパスを拒否すべき。
      expect(
        isAutoMemPath(path.join(userRoot, 'user', 'y.md'), projectRoot),
      ).toBe(false);
    });
  });

  // 【補足】User Memory の雛形（ディレクトリ + 空の MEMORY.md）作成と索引読み込みのテスト。
  // 雛形作成は冪等（idempotent: 何度呼んでも同じ結果）で、既存の索引内容を壊さないことが重要。
  describe('scaffold + index', () => {
    it('ensureUserAutoMemoryScaffold creates root dir + empty MEMORY.md, idempotent', async () => {
      await ensureUserAutoMemoryScaffold();

      await expect(fs.stat(getUserAutoMemoryRoot())).resolves.toBeDefined();
      await expect(
        fs.readFile(getUserAutoMemoryIndexPath(), 'utf-8'),
      ).resolves.toBe('');

      // Preserves custom content on second call
      // 日本語: 2 回目の呼び出しではユーザーが書き換えた内容を保持する。
      const customIndex = '# Custom user index\n\n- preserve me\n';
      await fs.writeFile(getUserAutoMemoryIndexPath(), customIndex, 'utf-8');
      await ensureUserAutoMemoryScaffold();
      await expect(
        fs.readFile(getUserAutoMemoryIndexPath(), 'utf-8'),
      ).resolves.toBe(customIndex);

      // Unlike per-project scaffold, no meta.json / extract-cursor.json
      // 日本語: プロジェクト単位の雛形と違い、meta.json / extract-cursor.json は作らない。
      // 【補足】これらはセッション記録からの抽出状態を持つプロジェクト固有のファイルのため。
      await expect(
        fs.access(path.join(getUserAutoMemoryRoot(), 'meta.json')),
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(getUserAutoMemoryRoot(), 'extract-cursor.json')),
      ).rejects.toThrow();
    });

    it('readUserAutoMemoryIndex returns null when the index does not exist yet', async () => {
      await expect(readUserAutoMemoryIndex()).resolves.toBeNull();
    });

    it('readUserAutoMemoryIndex reads existing content', async () => {
      await ensureUserAutoMemoryScaffold();
      await fs.writeFile(
        getUserAutoMemoryIndexPath(),
        '- [Role](user/role.md) — User is a Go engineer.\n',
        'utf-8',
      );
      await expect(readUserAutoMemoryIndex()).resolves.toBe(
        '- [Role](user/role.md) — User is a Go engineer.\n',
      );
    });
  });

  // 【補足】メモリ文書の走査（scan）と、その結果から MEMORY.md 索引を再構築（rebuild）する処理のテスト。
  describe('scan + rebuild', () => {
    // 【補足】テスト用ヘルパー: frontmatter（name/description/type）付きの Markdown を
    // {User Memory ルート}/{type}/{name}.md に書き込み、そのパスを返す。
    // type 引数はリテラル型のユニオン（'user' | 'feedback' | ...）で、Java の enum に近い役割を型だけで表している。
    async function writeUserMemoryDoc(
      type: 'user' | 'feedback' | 'project' | 'reference',
      name: string,
      description: string,
      body: string,
    ): Promise<string> {
      const docPath = path.join(getUserAutoMemoryRoot(), type, `${name}.md`);
      await fs.mkdir(path.dirname(docPath), { recursive: true });
      await fs.writeFile(
        docPath,
        [
          '---',
          `name: ${name}`,
          `description: ${description}`,
          `type: ${type}`,
          '---',
          '',
          body,
          '',
        ].join('\n'),
        'utf-8',
      );
      return docPath;
    }

    it('scanUserAutoMemoryTopicDocuments returns documents written under the user root', async () => {
      await ensureUserAutoMemoryScaffold();
      await writeUserMemoryDoc(
        'user',
        'role',
        'User is a Go engineer.',
        'User has been writing Go for 10 years.',
      );

      const docs = await scanUserAutoMemoryTopicDocuments();

      expect(docs).toHaveLength(1);
      expect(docs[0]?.type).toBe('user');
      expect(docs[0]?.title).toBe('role');
      expect(docs[0]?.description).toBe('User is a Go engineer.');
    });

    it('scanUserAutoMemoryTopicDocuments returns [] when the user root is missing', async () => {
      await expect(scanUserAutoMemoryTopicDocuments()).resolves.toEqual([]);
    });

    it('rebuildUserAutoMemoryIndex writes MEMORY.md from the user docs', async () => {
      await ensureUserAutoMemoryScaffold();
      await writeUserMemoryDoc(
        'user',
        'role',
        'User is a Go engineer.',
        'User has been writing Go for 10 years.',
      );
      await writeUserMemoryDoc(
        'feedback',
        'terse',
        'User prefers terse responses.',
        'Skip end-of-turn summaries.',
      );

      const index = await rebuildUserAutoMemoryIndex();

      expect(index).toContain('user/role.md');
      expect(index).toContain('feedback/terse.md');
      expect(index).toContain('User is a Go engineer.');
      expect(index).toContain('User prefers terse responses.');

      // Persists to disk at the expected path
      // 日本語: 期待されるパスにディスク保存されている（戻り値とファイル内容が一致する）。
      await expect(
        fs.readFile(getUserAutoMemoryIndexPath(), 'utf-8'),
      ).resolves.toBe(index);
    });
  });

  // 【補足】システムプロンプト生成（buildManagedAutoMemoryPrompt）のテスト。
  // 第 3 引数に User Memory の情報（memoryDir と索引内容）を渡すと USER / PROJECT の 2 セクション構成になり、
  // 渡さなければ従来の単一ディレクトリ向けの文言にフォールバックする。
  describe('system prompt rendering', () => {
    it('renders both index sections when a user section is provided', () => {
      const prompt = buildManagedAutoMemoryPrompt(
        '/tmp/project/.qwen/memory',
        '- [Release](project/release.md) — Release Friday.',
        {
          memoryDir: '/tmp/global/memories',
          indexContent: '- [Role](user/role.md) — User is a Go engineer.',
        },
      );

      expect(prompt).toContain('USER memory');
      expect(prompt).toContain('PROJECT memory');
      expect(prompt).toContain('/tmp/global/memories');
      expect(prompt).toContain('/tmp/project/.qwen/memory');
      expect(prompt).toContain('## /tmp/global/memories/MEMORY.md');
      expect(prompt).toContain('## /tmp/project/.qwen/memory/MEMORY.md');
      expect(prompt).toContain(
        '- [Role](user/role.md) — User is a Go engineer.',
      );
      expect(prompt).toContain(
        '- [Release](project/release.md) — Release Friday.',
      );
      // Scope guidance is surfaced for every type
      // 日本語: すべてのメモリ種別について、保存先スコープ（user / project）の指針がプロンプトに出ている。
      expect(prompt).toContain('<scope>always user (cross-project)</scope>');
      expect(prompt).toContain(
        '<scope>always project (this-project-only)</scope>',
      );
      expect(prompt).toContain('default user');
      expect(prompt).toContain('default project');
    });

    // 【補足】一般的な背景情報である USER セクションを先に、より具体的な PROJECT セクションを後に置く順序を検証する。
    // 【推測】後に出てくる具体的な情報ほど LLM に優先して解釈させる意図と思われる。
    it('renders user section FIRST (background) then project section (more specific)', () => {
      const prompt = buildManagedAutoMemoryPrompt(
        '/tmp/project/.qwen/memory',
        '- [Release](project/release.md) — Release Friday.',
        {
          memoryDir: '/tmp/global/memories',
          indexContent: '- [Role](user/role.md) — User is a Go engineer.',
        },
      );

      const userIdx = prompt.indexOf('## /tmp/global/memories/MEMORY.md');
      const projectIdx = prompt.indexOf(
        '## /tmp/project/.qwen/memory/MEMORY.md',
      );
      expect(userIdx).toBeGreaterThan(-1);
      expect(projectIdx).toBeGreaterThan(-1);
      expect(userIdx).toBeLessThan(projectIdx);
    });

    it('falls back to single-dir wording when no user section is provided', () => {
      const prompt = buildManagedAutoMemoryPrompt(
        '/tmp/project/.qwen/memory',
        '- [Release](project/release.md) — Release Friday.',
      );

      expect(prompt).toContain('persistent, file-based memory system');
      expect(prompt).not.toContain('USER memory');
      expect(prompt).not.toContain('PROJECT memory');
      expect(prompt).toContain('## /tmp/project/.qwen/memory/MEMORY.md');
    });

    it('buildManagedAutoMemoryPrompt passes the user section through', () => {
      const result = buildManagedAutoMemoryPrompt(
        '/tmp/project/.qwen/memory',
        '- [Release](project/release.md) — Release Friday.',
        {
          memoryDir: '/tmp/global/memories',
          indexContent: '- [Role](user/role.md) — User is a Go engineer.',
        },
      );

      expect(result).toContain('USER memory');
      expect(result).toContain('/tmp/global/memories');
      // Separation guard: the managed auto-memory section is standalone. It is
      // no longer concatenated onto the user-memory/context blob (the former
      // `appendManagedAutoMemoryToUserMemory` wrapper was removed), so nothing
      // is prepended before the `# auto memory` heading — even when a user
      // section is present. A regression that re-introduced that concatenation
      // here would push context ahead of the heading and fail this assertion.
      //
      // 日本語
      // 分離のガード: 管理された自動メモリのセクションは独立している。もはや user-memory / コンテキストの
      // 塊に連結されない（以前の `appendManagedAutoMemoryToUserMemory` ラッパーは削除された）ため、
      // user セクションがある場合でも `# auto memory` 見出しの前には何も付かない。
      // ここに連結が再導入されるリグレッションが起きると、見出しの前にコンテキストが入り込みこのアサーションが失敗する。
      expect(result.startsWith('# auto memory')).toBe(true);
    });
  });
});
