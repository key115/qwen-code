/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import { createMemoryPromptInput } from '../prompts/render-inputs.js';
import type { BundledSkillRegistration } from '../skills/bundled/index.js';
import { registerMemoryTypesSkill } from '../skills/bundled/memory-types.js';
import {
  buildMemoryPromptBody,
  loadAutoMemoryPrompt,
  type MemoryPromptOptions,
} from './auto-memory-prompt.js';
import {
  EXPLICIT_MEMORY_TYPES_SECTION,
  MEMORY_TYPES_SUMMARY,
  getMemoryTypesBody,
} from './memory-types.js';

// 【補足】このファイルの役割: 自動メモリ（Auto Memory）の「メモリの種類定義」（user/feedback/project/reference）を
// システムプロンプトに直接埋め込まず、`memory-types` という同梱スキル（bundled skill）として必要時に読み込ませる
// 仕組みを検証する。関係するファイル:
// - skills/bundled/memory-types.ts の registerMemoryTypesSkill(): スキルの登録（skills/bundled/index.ts から呼ばれる）
// - memory/auto-memory-prompt.ts の buildMemoryPromptBody()/loadAutoMemoryPrompt(): プロンプト本文の組み立て
// - prompts/render-inputs.ts の createMemoryPromptInput(): ネイティブ / SDK 提供のどちらのメモリプロンプトを使うかの選択
// 詳細定義をスキルに逃がすことで、普段のシステムプロンプトを短く保てる（トークン節約）のが狙い。

// 【補足】テスト中に mkdtemp で作った一時ディレクトリを記録し、各テスト後にまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出すイディオム（次のテストに残骸を持ち越さないため）。
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('memory-types skill', () => {
  // 【補足】スキルの有効/無効が Auto Memory の設定だけに連動する（別のフラグを持たない）ことを確認する。
  // registrar をモック（skills 配列に push するだけ）にして登録内容を観察し、enabled 変数を切り替えて
  // isEnabled() が毎回 config を参照し直す（登録時の値を固定しない）ことも検証している。
  // userInvocable: false はユーザーがスラッシュコマンドで直接呼べない、
  // disableModelInvocation: false はモデル（LLM）からは呼べる、という意味。
  // `as unknown as Config` は必要なメソッドだけを持つ偽オブジェクトを Config 型として扱うための二段キャスト。
  it('is available whenever Auto Memory is enabled without a separate gate', async () => {
    let enabled = true;
    const skills: BundledSkillRegistration[] = [];
    registerMemoryTypesSkill(
      { registerBundledSkill: (skill) => skills.push(skill) },
      { isAutoMemoryEnabled: () => enabled } as unknown as Config,
    );

    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: 'memory-types',
      userInvocable: false,
      disableModelInvocation: false,
    });
    expect(skills[0].isEnabled?.()).toBe(true);
    expect(await skills[0].getBody?.()).toBe(
      EXPLICIT_MEMORY_TYPES_SECTION.join('\n'),
    );
    enabled = false;
    expect(skills[0].isEnabled?.()).toBe(false);
    enabled = true;
    expect(skills[0].isEnabled?.()).toBe(true);
  });

  const options: MemoryPromptOptions = {
    displayName: 'auto memory',
    roots: [{ scope: 'project', dir: '/tmp/memory', indexContent: '' }],
    includeIndexContent: false,
  };

  // 【補足】full / lean はシステムプロンプトのバンドル（bundle）の種類（lean は短縮版）。どちらでも、
  // プロンプトには種類の要約（MEMORY_TYPES_SUMMARY）とスキル呼び出しの案内だけが入り、
  // 詳細な定義（<types> や保存方法の節など）はインライン展開されないことを確認する。
  // 'Re-load it after compaction' は、会話圧縮（compaction）でスキル内容が消えたら読み直すよう促す文言。
  it.each(['full', 'lean'] as const)(
    'uses skill loading by default in %s without inlining the detailed body',
    (variant) => {
      const prompt = buildMemoryPromptBody(options, variant);
      expect(prompt).toContain(MEMORY_TYPES_SUMMARY.join('\n'));
      expect(prompt).toContain(
        'When you need detailed memory type definitions, invoke the `memory-types` skill',
      );
      expect(prompt).toContain('Re-load it after compaction');
      expect(prompt).not.toContain('Before creating or updating a memory');
      expect(prompt).not.toContain('<types>');
      expect(prompt).not.toContain('## How to save memories');
      expect(prompt).not.toContain('## What NOT to save in memory');
      expect(prompt).not.toContain('metadata:');
    },
  );

  // 【補足】逆にスキル本文（getMemoryTypesBody()）には 4 種類すべての完全な定義と <body_structure> が入ることを確認する。
  // <when_to_save> が含まれないのは、保存タイミングの指示はスキル側ではなく別の場所が担うため【推測】。
  it('keeps the complete type definitions in the skill body', async () => {
    const body = await getMemoryTypesBody();
    expect(body).toBe(EXPLICIT_MEMORY_TYPES_SECTION.join('\n'));
    for (const type of ['user', 'feedback', 'project', 'reference']) {
      expect(body).toContain(`<name>${type}</name>`);
    }
    expect(body).toContain('<body_structure>');
    expect(body).not.toContain('<when_to_save>');
  });

  // 【補足】createMemoryPromptInput() の 4 パターンを検証する:
  // 1. ネイティブ（surface='headless'）: versionForBundle は 'skill'、本文にスキル呼び出し案内が入る
  // 2. SDK が bundle ごとのプロンプト（promptsByBundle）を渡した場合: version は 'skill' のまま、本文は SDK の値をそのまま使う
  // 3. SDK が単一の prompt を渡した場合: version は 'custom'、どの bundle でも同じ本文
  // 4. SDK が owner: 'none' を指定した場合: メモリ節自体を出さない（undefined）
  // versionForBundle の値はプロンプトのキャッシュ/テレメトリでどの方式かを区別するのに使われる【推測】。
  // SDK から渡された指示を CLI 側が書き換えないこと（preserving）がこのテストの要点。
  it('reports skill for both bundles while preserving SDK-provided instructions', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'memory-types-'));
    tempDirs.push(dir);
    const config = {
      isAutoMemoryEnabled: () => true,
      isAutoMemoryUserScopeEnabled: () => false,
      storage: { getProjectMemoryTempDir: () => dir },
    } as unknown as Config;
    // Prompt construction does not probe tools, permissions, or a separate gate.
    // プロンプトの組み立てでは、ツール・権限・別のゲート（有効化フラグ）を調べない。
    // 【補足】だから AgentLoopContext には config だけを入れた最小のオブジェクトで足りる。
    // 末尾の `!` は非 null アサーション（non-null assertion）。戻り値が undefined でないと型チェッカーに伝える。
    const ctx = { config } as AgentLoopContext;
    const native = createMemoryPromptInput(ctx, 'default', 'headless')!;
    for (const bundle of ['full', 'lean'] as const) {
      expect(native.versionForBundle?.(bundle)).toBe('skill');
      expect(await native.computeForBundle(bundle)).toContain(
        'invoke the `memory-types` skill',
      );
    }

    const generated = createMemoryPromptInput(ctx, 'default', 'sdk', {
      owner: 'sdk',
      shapeKey: 1,
      promptsByBundle: { full: 'FULL SDK MEMORY', lean: 'LEAN SDK MEMORY' },
    })!;
    expect(generated.versionForBundle?.('full')).toBe('skill');
    expect(generated.versionForBundle?.('lean')).toBe('skill');
    expect(await generated.computeForBundle('full')).toBe('FULL SDK MEMORY');
    expect(await generated.computeForBundle('lean')).toBe('LEAN SDK MEMORY');

    const custom = createMemoryPromptInput(ctx, 'default', 'sdk', {
      owner: 'sdk',
      shapeKey: 2,
      prompt: 'SDK exact body',
    })!;
    for (const bundle of ['full', 'lean'] as const) {
      expect(custom.versionForBundle?.(bundle)).toBe('custom');
      expect(await custom.computeForBundle(bundle)).toBe('SDK exact body');
    }
    expect(
      createMemoryPromptInput(ctx, 'default', 'sdk', { owner: 'none' }),
    ).toBeUndefined();
  });

  // 【補足】Auto Memory が無効なら loadAutoMemoryPrompt() は null を返し、システムプロンプトにメモリ節を入れないことを確認する。
  it('does not inject the memory section when Auto Memory is disabled', async () => {
    const config = { isAutoMemoryEnabled: () => false } as unknown as Config;
    expect(await loadAutoMemoryPrompt(config, 'full')).toBeNull();
    expect(await loadAutoMemoryPrompt(config, 'lean')).toBeNull();
  });
});
