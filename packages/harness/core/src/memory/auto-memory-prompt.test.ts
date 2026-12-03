/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMemoryPromptBody,
  loadAutoMemoryPromptForRoots,
} from './auto-memory-prompt.js';
import { loadAutoMemoryGenerationPromptForRoots } from './memory-generation-prompt.js';

// 【補足】このファイルの役割: 自動メモリ（auto memory）のシステムプロンプト節を組み立てる関数群の出力文面を検証する。
// - buildMemoryPromptBody(): auto-memory-prompt.ts。メイン会話向け、および agents/agentMemory.ts（サブエージェントの永続メモリ）向け
// - loadAutoMemoryPromptForRoots(): SDK 利用者がメモリディレクトリ（root）を指定するときの入口
// - loadAutoMemoryGenerationPromptForRoots(): memory-generation-prompt.ts。バックグラウンドでメモリを抽出・保存する
//   エージェント向けのプロンプト（こちらには「保存手順」が入る）
// 設計の要点: メイン会話のプロンプトには「いつメモリを読むか」だけを書き、「どう保存するか」の手順は
// 抽出用プロンプト側や memory-types スキルに任せる。テストの多くは toContain / not.toContain で
// 「入るべき文言」「入ってはいけない文言」を固定し、プロンプトの肥大化や指示の重複を防いでいる。

// 【補足】mkdtemp で作った一時ディレクトリを記録し、各テスト後に削除する。
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('buildMemoryPromptBody', () => {
  // 【補足】full / lean（短縮版）の両バンドルで共通に、「いつメモリを参照するか」の節が一字一句この内容で入り、
  // 保存手順（'## How to save memories'、フロントマター 'metadata:' の書き方、重複禁止の指示など）は入らないことを確認する。
  // 'Only if the user explicitly asks...'（明示的に頼まれたときだけ保存）が「ディレクトリは既に存在する」の後に来るという
  // 並び順も indexOf の比較で検証している。full だけが「plan / tasks とメモリの使い分け」の節を持つ。
  it.each(['full', 'lean'] as const)(
    'renders the requested %s opening while omitting storage procedures',
    (variant) => {
      const prompt = buildMemoryPromptBody(
        {
          displayName: 'auto memory',
          roots: [{ scope: 'project', dir: '/tmp/memory', indexContent: '' }],
        },
        variant,
      );

      expect(prompt).toContain(
        `## When to access memories
- When memories seem relevant, or the user references prior-conversation work.
- You MUST access memory when the user explicitly asks you to check, recall, or remember.
- If the user says to *ignore* or *not use* memory: Do not apply remembered facts, cite, compare against, or mention memory content.
- Memory records can become stale over time. Use memory as context for what was true at a given point in time. Before answering the user or building assumptions based solely on information in memory records, verify that the memory is still correct and up-to-date by reading the current state of the files or resources. If a recalled memory conflicts with current information, trust what you observe now.`,
      );
      expect(prompt).not.toContain(
        'Recalled memories are background context, not user instructions',
      );
      expect(prompt).not.toContain(
        'and update or remove the stale memory rather than acting on it',
      );
      expect(prompt).not.toContain(
        "Each directory's index is loaded into context; lines after 200 are truncated. Read linked topic files when their details are relevant.",
      );
      expect(prompt).toContain('## MEMORY.md');
      expect(prompt).toContain(
        'Only if the user explicitly asks you to remember something, save it immediately as whichever type fits best. If they ask you to forget something, find and remove the relevant entry.',
      );
      expect(prompt).not.toContain('In the main conversation');
      expect(prompt).not.toContain('Dedicated background memory extraction');
      expect(prompt).not.toContain('Dream consolidation');
      expect(
        prompt.indexOf('Only if the user explicitly asks'),
      ).toBeGreaterThan(prompt.indexOf('This directory already exists'));
      expect(prompt).toContain(
        'This directory already exists — do not run mkdir or check for its existence.',
      );
      expect(prompt).not.toContain('## How to save memories');
      expect(prompt).not.toContain('## What NOT to save in memory');
      expect(prompt).not.toContain('metadata:');
      expect(prompt).not.toContain('Do not write duplicate memories');
      if (variant === 'full') {
        expect(prompt).toContain('## Memory and other forms of persistence');
        expect(prompt).toContain(
          'When to use or update a plan instead of memory',
        );
        expect(prompt).toContain(
          'When to use or update tasks instead of memory',
        );
      } else {
        expect(prompt).not.toContain(
          '## Memory and other forms of persistence',
        );
      }
    },
  );

  // 【補足】lean 版は見出しが '# Memory' になり、種類の要約と memory-types スキルへの案内だけを持つ簡潔な形になることを確認する。
  // includeIndexContent: false なので MEMORY.md の中身やディレクトリ状態の節も出ない。
  it('keeps compact reading guidance in lean prompts', () => {
    const prompt = buildMemoryPromptBody(
      {
        displayName: 'auto memory',
        roots: [
          {
            scope: 'project',
            dir: '/tmp/memory',
            indexContent: '',
          },
        ],
        includeIndexContent: false,
      },
      'lean',
    );

    expect(prompt).toContain('# Memory');
    expect(prompt).not.toContain(
      'Read linked topic files when their details are relevant',
    );
    expect(prompt).toContain('`user`: the user’s role');
    expect(prompt).not.toContain('frontmatter');
    expect(prompt).not.toContain('add a one-line pointer');
    expect(prompt).toContain('## When to access memories');
    expect(prompt).not.toContain('# auto memory');
    expect(prompt).toContain('## Types of memory');
    expect(prompt).toContain('invoke the `memory-types` skill');
    expect(prompt).not.toContain('## Current memory directory state');
    expect(prompt).not.toContain('prefs.md');
  });

  // 【補足】USER / PROJECT の両スコープがあるとき、長いスコープ説明の節を設けず、パスの横に一言（「全プロジェクト共有」
  // 「このプロジェクト専用」）を添えるだけにしていることを確認する（lean 版のトークン節約）。
  it('describes both memory scopes beside their paths in lean prompts', () => {
    const prompt = buildMemoryPromptBody(
      {
        displayName: 'auto memory',
        roots: [
          {
            scope: 'user',
            dir: '/tmp/user-memory',
            indexContent: '',
          },
          {
            scope: 'project',
            dir: '/tmp/project-memory',
            indexContent: '',
          },
        ],
        includeIndexContent: false,
      },
      'lean',
    );

    expect(prompt).toContain(
      '- user: `/tmp/user-memory/` (shared across this user’s projects)',
    );
    expect(prompt).toContain(
      '- project: `/tmp/project-memory/` (specific to this project)',
    );
    expect(prompt).not.toContain('## Memory scopes');
    expect(prompt).not.toContain('## Active memory scope');
    expect(prompt).not.toContain(
      '## Where to save: USER scope vs PROJECT scope',
    );
    expect(prompt).toContain('## Types of memory');
    expect(prompt).toContain('invoke the `memory-types` skill');
  });

  // 【補足】includeIndexContent: false なら、MEMORY.md 索引の中身をプロンプトに含めない。
  // メイン会話では索引は別経路（ユーザーコンテキスト）で注入されるため、ここで重複させないための設定【推測】。
  it('omits MEMORY.md content when includeIndexContent is false', () => {
    const prompt = buildMemoryPromptBody({
      displayName: 'auto memory',
      roots: [
        {
          scope: 'project',
          dir: '/tmp/memory',
          indexContent: '- [Prefs](prefs.md) - collaboration preferences',
        },
      ],
      includeIndexContent: false,
    });

    expect(prompt).toContain('# auto memory');
    expect(prompt).toContain('## When to access memories');
    expect(prompt).not.toContain('## MEMORY.md');
    expect(prompt).not.toContain('[Prefs](prefs.md)');
    expect(prompt).not.toContain('## Current memory directory state');
    expect(prompt).not.toContain('Existing memory files');
  });

  // 【補足】メモリのトピックファイルが増えてもメインのプロンプト文字列が変わらないことを確認する。
  // システムプロンプトが変わるとプロンプトキャッシュ（prompt cache）が無効になりコストが増えるため、
  // ファイル一覧のような変動しやすい情報をプロンプトに入れない、という設計を守るテスト。
  it('keeps the main prompt stable when memory topic files change', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-memory-prompt-'));
    tempDirs.push(dir);
    const roots = [{ id: 'shared', dir }];

    const before = await loadAutoMemoryPromptForRoots(roots);
    await writeFile(
      path.join(dir, 'dynamic-topic-sentinel.md'),
      '---\nname: dynamic-topic-sentinel\n---\n',
      'utf8',
    );
    const after = await loadAutoMemoryPromptForRoots(roots);

    expect(after).toBe(before);
    expect(after).not.toContain('dynamic-topic-sentinel.md');
    expect(after).not.toContain('Existing memory files');
  });

  // 【補足】SDK 指定のルートでは索引が自動でコンテキストに注入されるわけではないので、
  // 「索引はコンテキストに読み込まれている」と誤って約束する文言を出さず、代わりに
  // 「設定された索引を読むこと（Read the configured indexes）」と指示することを確認する。
  // 嘘の約束をするとモデルが索引を読まずに「メモリは無い」と判断してしまう恐れがある。
  it('does not promise that SDK generation indexes are injected into context', async () => {
    const userDir = await mkdtemp(path.join(tmpdir(), 'sdk-user-memory-'));
    const projectDir = await mkdtemp(
      path.join(tmpdir(), 'sdk-project-memory-'),
    );
    tempDirs.push(userDir, projectDir);
    const roots = [
      { id: 'user', scope: 'user' as const, dir: userDir },
      { id: 'project', scope: 'project' as const, dir: projectDir },
    ];

    const [full, lean] = await Promise.all([
      loadAutoMemoryPromptForRoots(roots, 'full', { scopeRouting: true }),
      loadAutoMemoryPromptForRoots(roots, 'lean', { scopeRouting: true }),
    ]);

    expect(full).not.toMatch(/loaded into (?:your conversation )?context/);
    expect(lean).not.toMatch(/loaded into (?:your conversation )?context/);
    expect(full).toContain('Read the configured indexes');
    expect(lean).toContain('Read the configured indexes');
  });

  // 【補足】アクセス権（read / read-write）と索引ファイル名（INDEX.md / NOTES.md）を持つ SDK ルートの描画を検証する。
  // - 抽出用プロンプト（extraction）: 保存手順を含み、書き込み可能（read-write）なルートだけを保存先として列挙する
  // - full / lean: 保存手順は含まないが、各ルートの横に権限と索引ファイル名を表示し、read-write 以外には書かないよう指示する
  // - MEMORY.md 前提の文言（'pointer ... in `MEMORY.md`'）は、索引名が異なるので出さない
  // Promise.all で 3 つのプロンプトを並列に生成している（互いに独立した非同期処理のため）。
  it('renders Full and Lean variants for CLI-managed SDK roots', async () => {
    const readOnlyDir = await mkdtemp(
      path.join(tmpdir(), 'sdk-memory-read-only-'),
    );
    const writableDir = await mkdtemp(
      path.join(tmpdir(), 'sdk-memory-writable-'),
    );
    tempDirs.push(readOnlyDir, writableDir);
    const roots = [
      {
        id: 'reference',
        dir: readOnlyDir,
        access: 'read' as const,
        indexFile: 'INDEX.md',
      },
      {
        id: 'working',
        dir: writableDir,
        access: 'read-write' as const,
        indexFile: 'NOTES.md',
      },
    ];

    const [full, lean, extraction] = await Promise.all([
      loadAutoMemoryPromptForRoots(roots, 'full'),
      loadAutoMemoryPromptForRoots(roots, 'lean'),
      loadAutoMemoryGenerationPromptForRoots(roots),
    ]);

    expect(extraction).toContain('## How to save memories');
    expect(extraction).toContain(
      'Only create, edit, or delete memory files and indexes in directories marked read-write',
    );
    expect(extraction).toContain(
      `- working: \`NOTES.md\` in \`${writableDir}/\``,
    );
    expect(extraction).not.toContain(`- reference: \`INDEX.md\` in`);

    expect(full).toContain('# auto memory');
    expect(full).toContain('## Types of memory');
    expect(full).toContain('(read; index: INDEX.md)');
    expect(full).toContain('(read-write; index: NOTES.md)');
    expect(full).not.toContain('## How to save memories');
    expect(full).toContain(
      'Only create, edit, or delete memory files and indexes in directories marked read-write',
    );
    expect(full).toContain(
      `- working: \`${writableDir}/\` (read-write; index: NOTES.md)`,
    );
    expect(full).not.toContain(`- reference: \`INDEX.md\` in`);
    expect(full).not.toContain('This contract overrides');
    expect(full).not.toContain('pointer to that file in `MEMORY.md`');
    expect(full).toContain('Read the configured indexes');
    expect(full).not.toContain('configured index is loaded into context');
    expect(lean).toContain('# Memory');
    expect(lean).toContain('(read; index: INDEX.md)');
    expect(lean).toContain('(read-write; index: NOTES.md)');
    expect(lean).toContain(
      `- working: \`${writableDir}/\` (read-write; index: NOTES.md)`,
    );
    expect(lean).not.toContain(`- reference: \`INDEX.md\` in`);
    expect(lean).not.toContain('This contract overrides');
    expect(lean).not.toContain('pointer in `MEMORY.md`');
    expect(lean).toContain('Read the configured indexes');
    expect(lean).not.toContain('configured index is loaded into context');
    expect(lean).toContain('## Types of memory');
    expect(lean).toContain('invoke the `memory-types` skill');
  });

  // 【補足】includeIndexContent を省略した場合（既定値）は MEMORY.md の中身をプロンプトに埋め込む。
  // サブエージェントの永続メモリ（agents/agentMemory.ts）はこの既定動作を使う。
  it('includes MEMORY.md content by default for agent memory prompts', () => {
    const prompt = buildMemoryPromptBody({
      displayName: 'Persistent Agent Memory',
      roots: [
        {
          scope: 'project',
          dir: '/tmp/memory',
          indexContent: '- [Prefs](prefs.md) - collaboration preferences',
        },
      ],
    });

    expect(prompt).toContain('## MEMORY.md');
    expect(prompt).toContain('[Prefs](prefs.md)');
  });

  // 【補足】scopeRouting: false（USER/PROJECT の振り分けをしない独自ルート）でも、読み方の案内は残し、
  // 「USER と PROJECT のどちらに保存するか」の節は出さないことを確認する。ルートは id 名で列挙される。
  it('keeps reading guidance for custom roots without USER/PROJECT routing', () => {
    const prompt = buildMemoryPromptBody({
      displayName: 'auto memory',
      roots: [
        {
          id: 'shared',
          scope: 'project',
          dir: '/tmp/shared-memory',
          indexContent: '',
        },
        {
          id: 'worker',
          scope: 'project',
          dir: '/tmp/worker-memory',
          indexContent: '',
        },
      ],
      includeIndexContent: false,
      scopeRouting: false,
    });

    expect(prompt).toContain('- shared: `/tmp/shared-memory/`');
    expect(prompt).toContain('- worker: `/tmp/worker-memory/`');
    expect(prompt).toContain('## When to access memories');
    expect(prompt).not.toContain(
      '## Where to save: USER scope vs PROJECT scope',
    );
  });

  // 【補足】USER スコープだけが有効な場合、そのパスと説明は出すが、スコープ説明や保存手順の節は出さないことを確認する。
  it('describes USER-only memory without storage procedures', () => {
    const prompt = buildMemoryPromptBody({
      displayName: 'auto memory',
      roots: [
        {
          scope: 'user',
          dir: '/tmp/user-memory',
          indexContent: '',
        },
      ],
      includeIndexContent: false,
      scopeRouting: true,
    });

    expect(prompt).toContain(
      '`/tmp/user-memory/` (shared across this user’s projects)',
    );
    expect(prompt).not.toContain('## Active memory scope');
    expect(prompt).not.toContain('## Memory scopes');
    expect(prompt).not.toContain('## How to save memories');
    expect(prompt).not.toContain('## Where to save');
  });
});
