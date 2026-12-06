/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getGlobalMemoryPaths,
  getEnvironmentMemoryPaths,
  loadJitSubdirectoryMemory,
  stripFrontmatter,
  extractFrontmatterGlobs,
  extractRuleFrontmatterMetadata,
  getUserModelDecisionRuleEntries,
  getEnvironmentModelDecisionRuleEntries,
  renderModelDecisionRuleEntries,
} from './memoryDiscovery.js';
import {
  DEFAULT_CONTEXT_FILENAME,
} from '../tools/memoryTool.js';
import {
  CONFIG_DIR,
  normalizePath,
  homedir as pathsHomedir,
  getConfigHomeDir,
  _resetConfigHomeDirCache,
} from './paths.js';

// 【補足】このファイルの役割: memoryDiscovery.ts の総合テスト。
// memoryDiscovery.ts は LLM のシステムプロンプトに入れる「メモリ（コンテキスト）ファイル」を探す:
//   - グローバル: ~/<CONFIG_DIR>/AGENTS.md と ~/<CONFIG_DIR>/rules/**/*.md(c)（getGlobalMemoryPaths）
//   - プロジェクト: 信頼済みルート（trusted root）から Git ルートまで上方向に AGENTS.md を探し、
//     <CONFIG_DIR>/rules のルールも集める（getEnvironmentMemoryPaths）
//   - JIT（Just-In-Time）: ツールがサブディレクトリのファイルに触れたとき、その場所の AGENTS.md や
//     条件付きルール（paths/glob 指定）を後から読み込む（loadJitSubdirectoryMemory）
// ルールファイルは先頭の frontmatter（--- で囲んだ YAML）で読み込み方を指定できる:
//   always_on（常時）/ manual（手動）/ model_decision（説明文の索引だけ渡し、LLM が必要時に読む）/ glob（条件付き）。
// 呼び出し元は context/memoryContextManager.ts、attachments/generators/memory-generators.ts など。
// ホームディレクトリは一時ディレクトリ配下に差し替え、実ユーザーの設定に触れないようにしている。

// 【補足】os.homedir をモック関数にする（beforeEach で一時ディレクトリを返すよう設定）。
vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(),
  };
});

// 【補足】paths.js のうち、パス正規化（Windows では小文字化）・ホームディレクトリ・設定ディレクトリの
// 取得をテスト用に差し替える。その他のエクスポートは本物を使う。
vi.mock('../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/paths.js')>();
  const pathModule = await import('node:path');
  const osModule = await import('node:os');
  return {
    ...actual,
    normalizePath: (p: string) => {
      const resolved = pathModule.resolve(p);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    },
    homedir: vi.fn(),
    getConfigHomeDir: vi
      .fn()
      .mockReturnValue(pathModule.join(osModule.tmpdir(), actual.CONFIG_DIR)),
  };
});

// 【補足】stripFrontmatter: プロンプトに入れる前にファイル先頭の frontmatter だけを取り除く。
describe('stripFrontmatter', () => {
  it('removes only the leading frontmatter block, preserving the body', () => {
    const input = '---\npaths:\n  - src/x/**\n---\n# Rule\nBody\n';
    expect(stripFrontmatter(input)).toBe('# Rule\nBody\n');
  });

  it('returns content unchanged when there is no frontmatter', () => {
    const input = '# Rule\nBody with --- dashes\n';
    expect(stripFrontmatter(input)).toBe(input);
  });

  it('does not strip a "---" that is not a leading frontmatter block', () => {
    // A horizontal rule / code-block fence further down must survive.
    // 本文の途中にある水平線やコードブロックの区切りは残らなければならない。
    const input = '# Rule\n\nSome text\n\n---\n\nMore text\n';
    expect(stripFrontmatter(input)).toBe(input);
  });

  it('strips a frontmatter block that has no recognized keys', () => {
    const input = '---\nfoo: bar\n---\nBody\n';
    expect(stripFrontmatter(input)).toBe('Body\n');
  });
});

// 【補足】ルールの frontmatter の解釈（いつ読み込むか＝trigger）を検証する。
describe('rule frontmatter metadata', () => {
  // 【補足】frontmatter が無いルールは常時読み込み（always_on）。
  it('treats missing routing frontmatter as always-on', () => {
    expect(extractRuleFrontmatterMetadata('# Rule\nBody\n')).toEqual({
      trigger: 'always_on',
    });
  });

  // 【補足】デスクトップ版との互換フィールド: 'trigger: always_on/manual' と、
  // 他ツール由来の 'alwaysApply: true/false' の両方の書き方を受け付ける。
  it('supports desktop always-on and manual compatibility fields', () => {
    expect(
      extractRuleFrontmatterMetadata('---\ntrigger: always_on\n---\nBody\n'),
    ).toEqual({ trigger: 'always_on' });
    expect(
      extractRuleFrontmatterMetadata('---\nalwaysApply: true\n---\nBody\n'),
    ).toEqual({ trigger: 'always_on' });
    expect(
      extractRuleFrontmatterMetadata('---\ntrigger: manual\n---\nBody\n'),
    ).toEqual({ trigger: 'manual' });
    expect(
      extractRuleFrontmatterMetadata('---\nalwaysApply: false\n---\nBody\n'),
    ).toEqual({ trigger: 'manual' });
  });

  // 【補足】model_decision は LLM が説明文を見て読むか判断する方式なので、description が必須。
  // description が無ければ判断材料がないため manual（自動では読まない）に格下げされる。
  it('requires trigger and description for model-decision rules', () => {
    expect(
      extractRuleFrontmatterMetadata(
        '---\ntrigger: model_decision\ndescription: Use for API work\n---\nBody\n',
      ),
    ).toEqual({
      trigger: 'model_decision',
      description: 'Use for API work',
    });

    expect(
      extractRuleFrontmatterMetadata(
        '---\ntrigger: model_decision\n---\nBody\n',
      ),
    ).toEqual({ trigger: 'manual' });
  });

  // 【補足】条件付きルールの対象パス指定: 新形式 'trigger: glob' + 'glob:' と旧形式 'paths:' の両方。
  // 'docs/**' が 'docs' に正規化されている点に注意（末尾の '/**' はディレクトリ指定として扱われる）。
  it('supports desktop glob rules and legacy paths rules', () => {
    expect(
      extractFrontmatterGlobs(
        '---\ntrigger: glob\nglob:\n  - src/**/*.ts\n---\nBody\n',
      ),
    ).toEqual(['src/**/*.ts']);
    expect(
      extractFrontmatterGlobs('---\npaths: docs/**\n---\nBody\n'),
    ).toEqual(['docs']);
  });
});

describe('memoryDiscovery', () => {
  let testRootDir: string;
  let homedir: string;

  // 【補足】ディレクトリ・ファイルを作り、比較しやすいよう正規化済みのパスを返す補助関数。
  async function createEmptyDir(fullPath: string) {
    await fsPromises.mkdir(fullPath, { recursive: true });
    return normalizePath(fullPath);
  }

  async function createTestFile(fullPath: string, fileContents: string) {
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, fileContents);
    return normalizePath(path.resolve(testRootDir, fullPath));
  }

  beforeEach(async () => {
    testRootDir = normalizePath(
      await fsPromises.mkdtemp(
        path.join(os.tmpdir(), 'folder-structure-test-'),
      ),
    );

    vi.resetAllMocks();
    // Set environment variables to indicate test environment
    // テスト環境であることを示す環境変数を設定する
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('VITEST', 'true');

    // 【補足】一時ディレクトリ配下の userhome を「ホームディレクトリ」として、os.homedir・
    // paths.homedir・getConfigHomeDir（~/<CONFIG_DIR>）がすべてそこを指すようにする。
    homedir = await createEmptyDir(path.join(testRootDir, 'userhome'));
    vi.mocked(os.homedir).mockReturnValue(homedir);
    vi.mocked(pathsHomedir).mockReturnValue(homedir);
    vi.mocked(getConfigHomeDir).mockReturnValue(
      normalizePath(path.join(homedir, CONFIG_DIR)),
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Clean up the temporary directory to prevent resource leaks.
    // Use maxRetries option for robust cleanup without race conditions
    //
    // 日本語
    // リソースリークを防ぐため一時ディレクトリを削除する。
    // 競合状態（race condition）に強い後片付けのため maxRetries オプションを使う。
    await fsPromises.rm(testRootDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】ユーザー全体（グローバル）のメモリファイルとルールの探索。
  describe('getGlobalMemoryPaths', () => {
    it('should find global memory file if it exists', async () => {
      const globalMemoryFile = await createTestFile(
        path.join(homedir, CONFIG_DIR, DEFAULT_CONTEXT_FILENAME),
        'Global memory content',
      );

      const result = await getGlobalMemoryPaths();

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(globalMemoryFile);
    });

    it('should return empty array if global memory file does not exist', async () => {
      const result = await getGlobalMemoryPaths();

      expect(result).toHaveLength(0);
    });

    it('should include unconditional user-scope rules (~/.qwen/rules)', async () => {
      const ruleFile = await createTestFile(
        path.join(homedir, CONFIG_DIR, 'rules', 'style.md'),
        '# Style\nUse tabs.\n',
      );

      const result = await getGlobalMemoryPaths();

      expect(result).toContain(ruleFile);
    });

    // 【補足】ルールとして扱うのは拡張子 .md と .mdc のみ（サブディレクトリも再帰的に探索）。
    // .bak のようなバックアップや、紛らわしい .mdcx、.txt は除外する。
    it('should discover .md and .mdc rules but exclude backups and other file types', async () => {
      const rulesDir = path.join(homedir, CONFIG_DIR, 'rules');
      const markdownRule = await createTestFile(
        path.join(rulesDir, 'style.md'),
        '# Markdown rule',
      );
      const mdcRule = await createTestFile(
        path.join(rulesDir, 'nested', 'style.mdc'),
        '# MDC rule',
      );
      for (const name of [
        'style.md.bak',
        'style.mdc.bak',
        'style.mdcx',
        'notes.txt',
      ]) {
        await createTestFile(path.join(rulesDir, name), '# Not a rule');
      }

      const result = await getGlobalMemoryPaths();

      expect(new Set(result)).toEqual(new Set([markdownRule, mdcRule]));
    });

    it.each(['md', 'mdc'])(
      'should include desktop always-on user-scope rules (.%s)',
      async (extension) => {
        const triggerRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `trigger-always.${extension}`),
          '---\ntrigger: always_on\n---\n# Always\n',
        );
        const alwaysApplyRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `always-apply.${extension}`),
          '---\nalwaysApply: true\n---\n# Always apply\n',
        );

        const result = await getGlobalMemoryPaths();

        expect(result).toContain(triggerRule);
        expect(result).toContain(alwaysApplyRule);
      },
    );

    // 【補足】manual のルールは起動時に先読み（eager load）しない。
    it.each(['md', 'mdc'])(
      'should not eagerly load manual user-scope rules (.%s)',
      async (extension) => {
        const triggerManualRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `trigger-manual.${extension}`),
          '---\ntrigger: manual\n---\n# Manual\n',
        );
        const alwaysApplyFalseRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `always-apply-false.${extension}`),
          '---\nalwaysApply: false\n---\n# Manual\n',
        );

        const result = await getGlobalMemoryPaths();

        expect(result).not.toContain(triggerManualRule);
        expect(result).not.toContain(alwaysApplyFalseRule);
      },
    );

    it('should NOT eagerly load conditional user-scope rules (with `paths`)', async () => {
      const condRule = await createTestFile(
        path.join(homedir, CONFIG_DIR, 'rules', 'api.md'),
        '---\npaths:\n  - src/api/**\n---\n# API\n',
      );

      const result = await getGlobalMemoryPaths();

      // Conditional rules load on demand via JIT, not at startup.
      // 条件付きルールは起動時ではなく、JIT で必要になったときに読み込まれる。
      expect(result).not.toContain(condRule);
    });

    // 【補足】model_decision ルールは本文をプロンプトに入れず、「ファイルパス＋説明文」の索引だけを
    // renderModelDecisionRuleEntries で文字列化して渡す。LLM は必要と判断したら Read ツールで本文を読む。
    // 本文（'Prefer narrow handlers.'）が索引に含まれないことで、トークンの節約を確認している。
    it.each(['md', 'mdc'])(
      'should expose model-decision user rules via an index only (.%s)',
      async (extension) => {
        const modelDecisionRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `api-style.${extension}`),
          [
            '---',
            'trigger: model_decision',
            'description: Use for API endpoint changes',
            '---',
            '# API style',
            'Prefer narrow handlers.',
          ].join('\n'),
        );

        const loadedPaths = await getGlobalMemoryPaths();
        const entries = await getUserModelDecisionRuleEntries();
        const rendered = renderModelDecisionRuleEntries(entries);

        expect(loadedPaths).not.toContain(modelDecisionRule);
        expect(entries).toEqual([
          {
            filePath: modelDecisionRule,
            description: 'Use for API endpoint changes',
          },
        ]);
        expect(rendered).toContain(modelDecisionRule);
        expect(rendered).toContain('Use for API endpoint changes');
        expect(rendered).not.toContain('Prefer narrow handlers');
      },
    );
  });

  // 【補足】プロジェクト（作業ディレクトリ周辺）のメモリファイル探索。
  describe('getEnvironmentMemoryPaths', () => {
    // 【補足】信頼済みルート（srcDir）から上へ向かって探索し、Git ルート（repo）で止まる。
    // Git ルートより上（parent）の AGENTS.md は別プロジェクトの可能性があるので読まない。
    it('should traverse upward from trusted root to git root', async () => {
      // Setup: /temp/parent/repo/.git
      // 準備: /temp/parent/repo/.git の構造を作る
      const parentDir = await createEmptyDir(path.join(testRootDir, 'parent'));
      const repoDir = await createEmptyDir(path.join(parentDir, 'repo'));
      await createEmptyDir(path.join(repoDir, '.git'));
      const srcDir = await createEmptyDir(path.join(repoDir, 'src'));

      await createTestFile(
        path.join(parentDir, DEFAULT_CONTEXT_FILENAME),
        'Parent content',
      );
      const repoFile = await createTestFile(
        path.join(repoDir, DEFAULT_CONTEXT_FILENAME),
        'Repo content',
      );
      const srcFile = await createTestFile(
        path.join(srcDir, DEFAULT_CONTEXT_FILENAME),
        'Src content',
      );

      // Trust srcDir. Should load srcFile AND repoFile (git root),
      // but NOT parentFile (above git root).
      // srcDir を信頼する。srcFile と repoFile（Git ルート）は読み込むが、
      // parentFile（Git ルートより上）は読み込まないはず。
      const result = await getEnvironmentMemoryPaths([srcDir]);

      expect(result.project).toHaveLength(2);
      expect(result.project).toContain(repoFile);
      expect(result.project).toContain(srcFile);
    });

    // 【補足】.git がどこにも無い場合は、信頼済みルート自身が探索の上限（ceiling）になる。
    // ホームディレクトリまで遡って無関係な AGENTS.md を拾うのを防ぐ。
    it('should fall back to trusted root as ceiling when no .git exists', async () => {
      // Setup: /homedir/docs/notes (no .git anywhere)
      // 準備: /homedir/docs/notes（どこにも .git が無い）
      const docsDir = await createEmptyDir(path.join(homedir, 'docs'));
      const notesDir = await createEmptyDir(path.join(docsDir, 'notes'));

      await createTestFile(
        path.join(homedir, DEFAULT_CONTEXT_FILENAME),
        'Home content',
      );
      const docsFile = await createTestFile(
        path.join(docsDir, DEFAULT_CONTEXT_FILENAME),
        'Docs content',
      );

      // No .git, so ceiling falls back to the trusted root itself.
      // notesDir has no GEMINI.md and won't traverse up to docsDir.
      // .git が無いので、上限は信頼済みルート自身にフォールバックする。
      // notesDir には GEMINI.md が無く、docsDir までは遡らない。
      // 【補足】コメント中の GEMINI.md は移植元の名残で、ここでは DEFAULT_CONTEXT_FILENAME（AGENTS.md 等）を指す。
      const resultNotes = await getEnvironmentMemoryPaths([notesDir]);
      expect(resultNotes.project).toHaveLength(0);

      // docsDir has a GEMINI.md at the trusted root itself, so it's found.
      // docsDir は信頼済みルート自身に GEMINI.md があるので見つかる。
      const resultDocs = await getEnvironmentMemoryPaths([docsDir]);
      expect(resultDocs.project).toHaveLength(1);
      expect(resultDocs.project[0]).toBe(docsFile);
    });

    it('should deduplicate paths when same root is trusted multiple times', async () => {
      const repoDir = await createEmptyDir(path.join(testRootDir, 'repo'));
      await createEmptyDir(path.join(repoDir, '.git'));

      const repoFile = await createTestFile(
        path.join(repoDir, DEFAULT_CONTEXT_FILENAME),
        'Repo content',
      );

      // Trust repoDir twice.
      // repoDir を 2 回信頼する（同じファイルを二重にプロンプトへ入れないことの確認）。
      const result = await getEnvironmentMemoryPaths([repoDir, repoDir]);

      expect(result.project).toHaveLength(1);
      expect(result.project[0]).toBe(repoFile);
    });

    it('should recognize .git as a file (submodules/worktrees)', async () => {
      const repoDir = await createEmptyDir(
        path.join(testRootDir, 'worktree_repo'),
      );
      // .git as a file, like in submodules and worktrees
      // サブモジュールやワークツリーのように、.git をファイルとして作る
      await createTestFile(
        path.join(repoDir, '.git'),
        'gitdir: /some/other/path/.git/worktrees/worktree_repo',
      );
      const srcDir = await createEmptyDir(path.join(repoDir, 'src'));

      const repoFile = await createTestFile(
        path.join(repoDir, DEFAULT_CONTEXT_FILENAME),
        'Repo content',
      );
      const srcFile = await createTestFile(
        path.join(srcDir, DEFAULT_CONTEXT_FILENAME),
        'Src content',
      );

      // Trust srcDir. Should traverse up to repoDir (git root via .git file).
      // srcDir を信頼する。.git ファイルで判定された Git ルート（repoDir）まで遡るはず。
      const result = await getEnvironmentMemoryPaths([srcDir]);

      expect(result.project).toHaveLength(2);
      expect(result.project).toContain(repoFile);
      expect(result.project).toContain(srcFile);
    });

    it('should keep multiple memory files from the same directory adjacent and in order', async () => {
      const dir = await createEmptyDir(
        path.join(testRootDir, 'multi_file_dir'),
      );
      await createEmptyDir(path.join(dir, '.git'));

      const primaryFile = await createTestFile(
        path.join(dir, 'PRIMARY.md'),
        'Primary content',
      );
      const secondaryFile = await createTestFile(
        path.join(dir, 'SECONDARY.md'),
        'Secondary content',
      );

      const result = await getEnvironmentMemoryPaths([dir], [
        'PRIMARY.md',
        'SECONDARY.md',
      ]);

      expect(result.project).toHaveLength(2);
      // Verify order: PRIMARY should come before SECONDARY because they are
      // sorted by path and PRIMARY.md comes before SECONDARY.md alphabetically
      // if in same dir.
      // 順序の確認: パスでソートされるため、同じディレクトリなら PRIMARY.md が
      // アルファベット順で SECONDARY.md より先に来るはず。
      // 【補足】第 2 引数でコンテキストファイル名を複数指定できる（設定 context.fileName が配列の場合）。
      expect(result.project[0]).toBe(primaryFile);
      expect(result.project[1]).toBe(secondaryFile);
    });

    // 【補足】<repo>/<CONFIG_DIR>/rules 配下の無条件ルール（サブディレクトリや .mdc を含む）を読み込む。
    // ルールは project 側に入り、local（AGENTS.local.md 等の個人用）には入らない。
    it('should load unconditional project rules from config rules directories', async () => {
      const repoDir = await createEmptyDir(path.join(testRootDir, 'rules_repo'));
      await createEmptyDir(path.join(repoDir, '.git'));
      const srcDir = await createEmptyDir(path.join(repoDir, 'src'));

      const repoFile = await createTestFile(
        path.join(repoDir, DEFAULT_CONTEXT_FILENAME),
        'Repo content',
      );
      const ruleFile = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'testing.md'),
        'Testing rule content',
      );
      const nestedRuleFile = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'nested', 'style.md'),
        'Style rule content',
      );

      const nestedMdcRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'nested', 'legacy.mdc'),
        '---\nalwaysApply: true\n---\nLegacy rule content',
      );

      const result = await getEnvironmentMemoryPaths([srcDir]);

      expect(result.project).toContain(repoFile);
      expect(result.project).toContain(ruleFile);
      expect(result.project).toContain(nestedRuleFile);
      expect(result.project).toContain(nestedMdcRule);
      expect(result.local).toHaveLength(0);
    });

    // 【補足】paths 指定の条件付きルールは起動時には読まず、対象ファイルに触れたときに JIT で読む。
    it('should not eagerly load project rules with paths frontmatter', async () => {
      const repoDir = await createEmptyDir(
        path.join(testRootDir, 'conditional_rules_repo'),
      );
      await createEmptyDir(path.join(repoDir, '.git'));
      const srcDir = await createEmptyDir(path.join(repoDir, 'src'));

      const unconditionalRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'always.md'),
        'Always rule',
      );
      const conditionalRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'typescript.md'),
        ['---', 'paths:', '  - src/**/*.ts', '---', 'TS rule'].join('\n'),
      );

      const result = await getEnvironmentMemoryPaths([srcDir]);

      expect(result.project).toContain(unconditionalRule);
      expect(result.project).not.toContain(conditionalRule);
    });

    // 【補足】グローバルと同じ trigger の解釈がプロジェクトのルールにも適用されること。
    it('should apply desktop always-on and manual triggers to project rules', async () => {
      const repoDir = await createEmptyDir(
        path.join(testRootDir, 'desktop_rules_repo'),
      );
      await createEmptyDir(path.join(repoDir, '.git'));
      const srcDir = await createEmptyDir(path.join(repoDir, 'src'));

      const alwaysOnRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'always.md'),
        '---\ntrigger: always_on\n---\nAlways rule',
      );
      const alwaysApplyRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'always-apply.md'),
        '---\nalwaysApply: true\n---\nAlways apply rule',
      );
      const manualRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'manual.md'),
        '---\ntrigger: manual\n---\nManual rule',
      );
      const alwaysApplyFalseRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'always-apply-false.md'),
        '---\nalwaysApply: false\n---\nManual rule',
      );

      const result = await getEnvironmentMemoryPaths([srcDir]);

      expect(result.project).toContain(alwaysOnRule);
      expect(result.project).toContain(alwaysApplyRule);
      expect(result.project).not.toContain(manualRule);
      expect(result.project).not.toContain(alwaysApplyFalseRule);
    });

    // 【補足】プロジェクトの model_decision ルールも本文は読み込まず、
    // getEnvironmentModelDecisionRuleEntries で索引（パス＋説明）だけを返す。
    it('should expose model-decision project rules via an index only', async () => {
      const repoDir = await createEmptyDir(
        path.join(testRootDir, 'model_decision_rules_repo'),
      );
      await createEmptyDir(path.join(repoDir, '.git'));
      const srcDir = await createEmptyDir(path.join(repoDir, 'src'));

      const modelDecisionRule = await createTestFile(
        path.join(repoDir, CONFIG_DIR, 'rules', 'review.md'),
        [
          '---',
          'trigger: model_decision',
          'description: Use when reviewing TypeScript changes',
          '---',
          '# Review rule',
          'Check exported types.',
        ].join('\n'),
      );

      const loaded = await getEnvironmentMemoryPaths([srcDir]);
      const entries = await getEnvironmentModelDecisionRuleEntries([srcDir]);

      expect(loaded.project).not.toContain(modelDecisionRule);
      expect(entries).toEqual([
        {
          filePath: modelDecisionRule,
          description: 'Use when reviewing TypeScript changes',
        },
      ]);
    });
  });

  // 【補足】loadJitSubdirectoryMemory(targetFile, trustedRoots, alreadyLoaded):
  // ツールがファイル（targetFile）にアクセスしたときに、そのファイルに関係するメモリ
  // （サブディレクトリの AGENTS.md、paths/glob が一致する条件付きルール）を後から読み込む。
  // alreadyLoaded は既に読み込み済みのパスの Set で、重複読み込みを防ぐ。
  // 戻り値の files は { path, content } の配列で、内容はプロンプトに追加される。
  describe('loadJitSubdirectoryMemory', () => {
    // 【補足】信頼済みルート内のファイルに触れると、そのサブディレクトリの AGENTS.md が読み込まれる。
    it('should load JIT memory when target is inside a trusted root', async () => {
      const rootDir = await createEmptyDir(path.join(testRootDir, 'jit_root'));
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
      const targetFile = path.join(subDir, 'target.txt');

      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'Subdir JIT content',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe(subDirMemory);
      expect(result.files[0].content).toBe('Subdir JIT content');
    });

    it('should load a matching conditional user-scope rule on demand', async () => {
      const rootDir = await createEmptyDir(path.join(testRootDir, 'jit_root'));
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
      const targetFile = path.join(subDir, 'target.ts');

      // Glob base for user rules is the trusted root, so `subdir/**` matches.
      // ユーザールールの glob の基準は信頼済みルートなので、`subdir/**` が一致する。
      // 【補足】ユーザー（グローバル）ルールはホームディレクトリにあるが、パターンは
      // 「現在のプロジェクトのルートからの相対パス」として評価される。
      const userRule = await createTestFile(
        path.join(homedir, CONFIG_DIR, 'rules', 'subdir-rule.md'),
        '---\npaths:\n  - subdir/**\n---\n# Subdir Rule\n',
      );
      // A non-matching user rule must NOT load.
      // 一致しないユーザールールは読み込んではならない。
      const otherRule = await createTestFile(
        path.join(homedir, CONFIG_DIR, 'rules', 'other-rule.md'),
        '---\npaths:\n  - nope/**\n---\n# Other\n',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      const paths = result.files.map((f) => f.path);
      expect(paths).toContain(userRule);
      expect(paths).not.toContain(otherRule);
    });

    // 【補足】新形式 'trigger: glob' のユーザールールについて次を確認する:
    //   1. .ts ファイルに触れると読み込まれ、内容は frontmatter を除いた本文になる
    //   2. manual ルールは JIT でも読み込まれない
    //   3. 起動時（getGlobalMemoryPaths）には読み込まれない
    //   4. 一致しない .js ファイルでは読み込まれない
    it.each(['md', 'mdc'])(
      'should load a matching desktop glob user-scope rule on demand (.%s)',
      async (extension) => {
        const rootDir = await createEmptyDir(
          path.join(testRootDir, 'jit_desktop_user_root'),
        );
        await createEmptyDir(path.join(rootDir, '.git'));
        const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
        const targetFile = path.join(subDir, 'target.ts');

        const userRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `desktop-glob.${extension}`),
          [
            '---',
            'trigger: glob',
            'glob:',
            '  - subdir/**/*.ts',
            '---',
            '# Desktop glob rule',
          ].join('\n'),
        );
        const manualRule = await createTestFile(
          path.join(homedir, CONFIG_DIR, 'rules', `manual.${extension}`),
          '---\ntrigger: manual\n---\n# Manual\n',
        );

        const result = await loadJitSubdirectoryMemory(
          targetFile,
          [rootDir],
          new Set(),
        );

        const paths = result.files.map((f) => f.path);
        expect(paths).toContain(userRule);
        expect(paths).not.toContain(manualRule);
        expect(result.files.find((file) => file.path === userRule)?.content).toBe(
          '# Desktop glob rule',
        );

        expect(await getGlobalMemoryPaths()).not.toContain(userRule);
        const unmatched = await loadJitSubdirectoryMemory(
          path.join(subDir, 'target.js'),
          [rootDir],
          new Set(),
        );
        expect(unmatched.files.map((file) => file.path)).not.toContain(userRule);
      },
    );

    // 【補足】'trigger: glob' なのに glob: が無い不完全なルールは、どのファイルにも一致させない。
    it('should ignore incomplete desktop glob user rules', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'jit_incomplete_desktop_user_root'),
      );
      await createEmptyDir(path.join(rootDir, '.git'));
      const targetFile = path.join(rootDir, 'target.ts');

      const incompleteRule = await createTestFile(
        path.join(homedir, CONFIG_DIR, 'rules', 'incomplete-glob.md'),
        '---\ntrigger: glob\n---\n# Missing glob\n',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      expect(result.files.map((f) => f.path)).not.toContain(incompleteRule);
    });

    // 【補足】信頼済みルート外のファイルに触れても、その場所の AGENTS.md は読まない。
    // 信頼していないディレクトリの指示がプロンプトに混入する（プロンプトインジェクション）のを防ぐ。
    it('should skip JIT memory when target is outside trusted roots', async () => {
      const trustedRoot = await createEmptyDir(
        path.join(testRootDir, 'trusted'),
      );
      const untrustedDir = await createEmptyDir(
        path.join(testRootDir, 'untrusted'),
      );
      const targetFile = path.join(untrustedDir, 'target.txt');

      await createTestFile(
        path.join(untrustedDir, DEFAULT_CONTEXT_FILENAME),
        'Untrusted content',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [trustedRoot],
        new Set(),
      );

      expect(result.files).toHaveLength(0);
    });

    it('should skip already loaded paths', async () => {
      const rootDir = await createEmptyDir(path.join(testRootDir, 'jit_root'));
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
      const targetFile = path.join(subDir, 'target.txt');

      const rootMemory = await createTestFile(
        path.join(rootDir, DEFAULT_CONTEXT_FILENAME),
        'Root content',
      );
      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'Subdir content',
      );

      // Simulate root memory already loaded (e.g., by loadEnvironmentMemory)
      // ルートのメモリが既に読み込み済み（例: loadEnvironmentMemory による）である状況を模擬する
      const alreadyLoaded = new Set([rootMemory]);

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        alreadyLoaded,
      );

      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe(subDirMemory);
      expect(result.files[0].content).toBe('Subdir content');
    });

    // 【補足】gemini.md と GEMINI.md がハードリンク（同じ inode＝同一の実体ファイル）の場合、
    // ファイル名が違っても 1 回だけ読み込むことを確認する。大文字小文字を区別しない
    // ファイルシステム（macOS/Windows）で同じ内容がプロンプトに二重に入るのを防ぐため。
    // ハードリンクが作れない環境（別デバイス EXDEV、既に同一ファイル扱いの EEXIST）ではテストを打ち切る。
    it('should deduplicate files in JIT memory loading (same inode)', async () => {
      const rootDir = await createEmptyDir(path.join(testRootDir, 'jit_root'));
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
      const targetFile = path.join(subDir, 'target.txt');

      const geminiFile = await createTestFile(
        path.join(subDir, 'gemini.md'),
        'JIT memory content',
      );

      const geminiFileLink = path.join(subDir, 'GEMINI.md');
      try {
        await fsPromises.link(geminiFile, geminiFileLink);
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        if (
          errorMessage.includes('cross-device') ||
          errorMessage.includes('EXDEV') ||
          errorMessage.includes('EEXIST')
        ) {
          return;
        }
        throw error;
      }

      const stats1 = await fsPromises.lstat(geminiFile);
      const stats2 = await fsPromises.lstat(geminiFileLink);
      expect(stats1.ino).toBe(stats2.ino);

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
        ['gemini.md', 'GEMINI.md'],
      );

      expect(result.files).toHaveLength(1);
      expect(result.files[0].content).toBe('JIT memory content');
      const contentMatches =
        result.files[0].content.match(/JIT memory content/g);
      expect(contentMatches).toHaveLength(1);

      try {
        await fsPromises.unlink(geminiFileLink);
      } catch {
        // ignore cleanup errors
        // 後片付け時のエラーは無視する
      }
    });

    // 【補足】信頼済みルートが入れ子（outer と inner）の場合、ターゲットを含む最も深いルート（inner）を
    // 起点に選び、そこから Git ルート（outer）まで遡るので両方の AGENTS.md が見つかる。
    it('should use the deepest trusted root when multiple nested roots exist', async () => {
      const outerRoot = await createEmptyDir(path.join(testRootDir, 'outer'));
      await createEmptyDir(path.join(outerRoot, '.git'));
      const innerRoot = await createEmptyDir(path.join(outerRoot, 'inner'));
      const targetFile = path.join(innerRoot, 'target.txt');

      const outerMemory = await createTestFile(
        path.join(outerRoot, DEFAULT_CONTEXT_FILENAME),
        'Outer content',
      );
      const innerMemory = await createTestFile(
        path.join(innerRoot, DEFAULT_CONTEXT_FILENAME),
        'Inner content',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [outerRoot, innerRoot],
        new Set(),
      );

      // Traversal goes from innerRoot (deepest trusted root) up to outerRoot
      // (git root), so both files are found.
      //
      // 日本語
      // 探索は innerRoot（最も深い信頼済みルート）から outerRoot（Git ルート）まで遡るため、
      // 両方のファイルが見つかる。
      expect(result.files).toHaveLength(2);
      expect(result.files.find((f) => f.path === innerMemory)).toBeDefined();
      expect(result.files.find((f) => f.path === outerMemory)).toBeDefined();
    });

    // 【補足】targetPath がファイルなら、その親ディレクトリを探索の起点にする（fs.stat で判定）。
    it('should resolve file target to its parent directory for traversal', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'jit_file_resolve'),
      );
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'src'));

      // Create the target file so fs.stat can identify it as a file
      // fs.stat がファイルと判定できるよう、対象ファイルを実際に作成しておく
      const targetFile = await createTestFile(
        path.join(subDir, 'app.ts'),
        'const x = 1;',
      );

      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'Src context rules',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      // Should find the GEMINI.md in the same directory as the file
      // ファイルと同じディレクトリにある GEMINI.md（ここでは DEFAULT_CONTEXT_FILENAME）が見つかるはず
      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe(subDirMemory);
      expect(result.files[0].content).toBe('Src context rules');
    });

    // 【補足】まだ存在しないファイル（write_file で新規作成する直前など）でも、
    // 親ディレクトリを起点に JIT メモリを読み込めること。stat が失敗しても例外にしない。
    it('should handle non-existent file target by using parent directory', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'jit_nonexistent'),
      );
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'src'));

      // Target file does NOT exist (e.g. write_file creating a new file)
      // 対象ファイルは存在しない（例: write_file ツールが新規ファイルを作成する場合）
      const targetFile = path.join(subDir, 'new-file.ts');

      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'Rules for new files',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe(subDirMemory);
      expect(result.files[0].content).toBe('Rules for new files');
    });

    // 【補足】プロジェクトの <CONFIG_DIR>/rules にある旧形式 'paths:' の条件付きルールは、
    // アクセスしたファイル（src/app.ts）が 'src/**/*.ts' に一致すれば読み込まれ、
    // 一致しない 'docs/**' のルールは読み込まれない。
    it('should load conditional project rules when paths frontmatter matches accessed file', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'jit_conditional_rules'),
      );
      await createEmptyDir(path.join(rootDir, '.git'));
      const srcDir = await createEmptyDir(path.join(rootDir, 'src'));
      const targetFile = await createTestFile(
        path.join(srcDir, 'app.ts'),
        'const app = true;',
      );

      const matchingRule = await createTestFile(
        path.join(rootDir, CONFIG_DIR, 'rules', 'typescript.md'),
        [
          '---',
          'paths:',
          '  - src/**/*.ts',
          '---',
          'TypeScript-specific rule',
        ].join('\n'),
      );
      const nonMatchingRule = await createTestFile(
        path.join(rootDir, CONFIG_DIR, 'rules', 'docs.md'),
        ['---', 'paths: docs/**', '---', 'Docs rule'].join('\n'),
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      expect(result.files.find((f) => f.path === matchingRule)).toBeDefined();
      expect(
        result.files.find((f) => f.path === matchingRule)?.content,
      ).toContain('TypeScript-specific rule');
      expect(result.files.find((f) => f.path === nonMatchingRule)).toBeUndefined();
    });

    // 【補足】新形式 'trigger: glob' のプロジェクトルールも JIT で読み込まれる。
    // 一方 model_decision ルールは索引経由で LLM が判断して読むものなので、JIT では読み込まれない。
    it('should load desktop glob project rules when glob frontmatter matches accessed file', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'jit_desktop_project_rules'),
      );
      await createEmptyDir(path.join(rootDir, '.git'));
      const srcDir = await createEmptyDir(path.join(rootDir, 'src'));
      const targetFile = await createTestFile(
        path.join(srcDir, 'app.ts'),
        'const app = true;',
      );

      const matchingRule = await createTestFile(
        path.join(rootDir, CONFIG_DIR, 'rules', 'typescript.md'),
        [
          '---',
          'trigger: glob',
          'glob: src/**/*.ts',
          '---',
          'TypeScript desktop glob rule',
        ].join('\n'),
      );
      const modelDecisionRule = await createTestFile(
        path.join(rootDir, CONFIG_DIR, 'rules', 'model.md'),
        [
          '---',
          'trigger: model_decision',
          'description: Use for TypeScript files',
          '---',
          'Model decision rule',
        ].join('\n'),
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      const paths = result.files.map((f) => f.path);
      expect(paths).toContain(matchingRule);
      expect(paths).not.toContain(modelDecisionRule);
    });

    // 【補足】Git ルートが無い場合、探索の上限（ceiling）は信頼済みルートになる（JIT 版）。
    it('should fall back to trusted root as ceiling when no git root exists', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'jit_no_git'),
      );
      // No .git directory created — ceiling falls back to trusted root
      // .git ディレクトリは作らない — 上限は信頼済みルートにフォールバックする
      const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
      const targetFile = path.join(subDir, 'target.txt');

      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'Content without git',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
      );

      // subDir is within the trusted root, so its GEMINI.md is found
      // subDir は信頼済みルートの内側なので、その GEMINI.md（コンテキストファイル）が見つかる
      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe(subDirMemory);
      expect(result.files[0].content).toBe('Content without git');
    });

    // 【補足】第 6 引数 boundaryMarkers（既定は ['.git']）で「プロジェクトルートの目印」を変更できる。
    // モノレポなど .git 以外の目印でルートを決めたい場合の設定を想定している。
    // 第 4・5 引数の undefined は既定値（コンテキストファイル名・読み込み済み inode 集合）を使う指定。
    it('should stop at a custom boundary marker instead of .git', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'custom_marker'),
      );
      // Use a custom marker file instead of .git
      // .git の代わりに独自の目印ファイルを使う
      await createTestFile(path.join(rootDir, '.monorepo-root'), '');
      const subDir = await createEmptyDir(path.join(rootDir, 'packages/app'));
      const targetFile = path.join(subDir, 'file.ts');

      const rootMemory = await createTestFile(
        path.join(rootDir, DEFAULT_CONTEXT_FILENAME),
        'Root rules',
      );
      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'App rules',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
        undefined,
        undefined,
        ['.monorepo-root'],
      );

      expect(result.files).toHaveLength(2);
      expect(result.files.find((f) => f.path === rootMemory)).toBeDefined();
      expect(result.files.find((f) => f.path === subDirMemory)).toBeDefined();
    });

    // 【補足】目印を複数指定した場合、どれか 1 つが存在すればそのディレクトリをルートとみなす。
    it('should support multiple boundary markers', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'multi_marker'),
      );
      // Use a non-.git marker
      // .git 以外の目印を使う
      await createTestFile(path.join(rootDir, 'package.json'), '{}');
      const subDir = await createEmptyDir(path.join(rootDir, 'src'));
      const targetFile = path.join(subDir, 'index.ts');

      const rootMemory = await createTestFile(
        path.join(rootDir, DEFAULT_CONTEXT_FILENAME),
        'Root content',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
        undefined,
        undefined,
        ['.git', 'package.json'],
      );

      // Should find the root because package.json is a marker
      // package.json が目印なので、ルートのファイルが見つかるはず
      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe(rootMemory);
    });

    // 【補足】目印を空配列にするとプロジェクトルート判定が無効になり、上限は信頼済みルートになる。
    // （テスト名は「親方向の探索を無効化」だが、実際には信頼済みルートまでは遡る点に注意）
    it('should disable parent traversal when boundary markers array is empty', async () => {
      const rootDir = await createEmptyDir(
        path.join(testRootDir, 'empty_markers'),
      );
      await createEmptyDir(path.join(rootDir, '.git'));
      const subDir = await createEmptyDir(path.join(rootDir, 'subdir'));
      const targetFile = path.join(subDir, 'target.txt');

      await createTestFile(
        path.join(rootDir, DEFAULT_CONTEXT_FILENAME),
        'Root content',
      );
      const subDirMemory = await createTestFile(
        path.join(subDir, DEFAULT_CONTEXT_FILENAME),
        'Subdir content',
      );

      const result = await loadJitSubdirectoryMemory(
        targetFile,
        [rootDir],
        new Set(),
        undefined,
        undefined,
        [],
      );

      // With empty markers, no project root is found so the trusted root
      // is used as the ceiling. Traversal still finds files between the
      // target path and the trusted root.
      //
      // 日本語
      // 目印が空なのでプロジェクトルートは見つからず、信頼済みルートが上限として使われる。
      // それでも対象パスから信頼済みルートまでの間にあるファイルは見つかる。
      expect(result.files).toHaveLength(2);
      expect(result.files.find((f) => f.path === subDirMemory)).toBeDefined();
    });
  });

});
