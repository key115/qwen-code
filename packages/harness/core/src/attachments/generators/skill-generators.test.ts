/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-generators.ts のユニットテスト。
// モデルに「使えるスキル（SKILL.md で定義された手順書）の名前: 説明」の一覧を skill_listing 添付として送る
// getSkillListingAttachments() と、設定から一覧の予算を決める getSkillListingConfig() を検証する。
// 主な観点:
// - 予算: コンテキストウィンドウの一定割合（budgetFraction、既定 5%）と 1 件あたりの説明文字数上限（maxDescChars、既定 300）。
//   超える場合は説明を省いて名前だけ残す（名前は必ず全件残す）。文字数は表示幅（中国語は 2 列）で数える。
// - 差分送信: 送信済みの名前は ctx.sentSkillNames（エージェントごと）で管理し、未送信分だけ送る。
// - 再送: 明示的なリセット（圧縮後）では同じ内容でも送り直し、ホットリロードで内容が変わらなければ送らない。
// getSkillListingAttachments(ctx, skills, isInitialTurn, config) の第 3 引数は「このエージェントの最初のターンか」。
//
import { describe, expect, it } from 'vitest';
import type { SkillDefinition } from '@qwen-code/resource';
import { createAttachmentContext } from '../get-attachments.js';
import {
  getSkillListingAttachments,
  getSkillListingConfig,
  resetSkillListingState,
} from './skill-generators.js';

import { Config } from '../../config/config.js';
import { emptySnapshotSource } from '../../test-utils/listed-model.js';

// 【補足】テスト用の基本スキル定義。各テストではスプレッド構文 `{ ...SKILL, name: 'a' }` で一部だけ変えたコピーを使う。
const SKILL: SkillDefinition = {
  name: 'inspect',
  description: 'Inspect a repository',
  location: '/workspace/.qwen/skills/inspect/SKILL.md',
  skillRoot: '/workspace/.qwen/skills/inspect',
  body: 'Inspect the repository.',
};

describe('getSkillListingAttachments', () => {
  // 【補足】55 件のスキルにそれぞれ 1,600 文字の長い中国語説明があっても、既定値（説明 300 文字・予算 5%）で
  // 全スキルの説明が 300 文字（末尾の省略記号 … を含む）に切り詰められて一覧に入ること。
  // ワークフロー機能の有無（true/false）で結果が変わらないこと、元のスキル定義（description/body）を書き換えないことも確認する。
  // Config.prototype.xxx.call({}) は、Config の本物のメソッドを空オブジェクトに対して呼び、既定値を得るための書き方。
  it.each([true, false])(
    'keeps short descriptions for a large catalog with workflows=%s',
    async (enabled) => {
      const config = {
        isWorkflowsEnabled: () => enabled,
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
        getSkillListingMaxDescChars: () =>
          Config.prototype.getSkillListingMaxDescChars.call({} as Config),
        getSkillListingBudgetFraction: () =>
          Config.prototype.getSkillListingBudgetFraction.call({} as Config),
        getSkillVisibilityOverrides: () => ({}),
        getSkillManager: () => ({
          getUsageScore: () => 0,
          getSkillVisibilityOverride: () => undefined,
        }),
        getModel: () => 'test-model',
        getEffectiveContextWindow: () => 256_000,
      } as unknown as Config;
      const options = await getSkillListingConfig(config);
      expect(options).toMatchObject({
        maxDescChars: 300,
        budgetFraction: 0.05,
        contextWindowTokens: 256_000,
      });
      const skills = Array.from({ length: 55 }, (_, i) => ({
        ...SKILL,
        name: `skill-${i}`,
        description: '描述'.repeat(800),
      }));
      const [listing] = await getSkillListingAttachments(
        createAttachmentContext('/workspace'),
        skills,
        true,
        options,
      );
      // 55 条中文简介在 5% 预算内均可发现，原始正文与描述不被改写。
      // 55 件の中国語の説明はすべて 5% の予算内で発見可能で、元の本文と説明は書き換えられない。
      for (const skill of skills) {
        expect(listing.content).toContain(
          `- ${skill.name}: ${'描述'.repeat(149)}描…`,
        );
        expect(skill.description).toHaveLength(1600);
        expect(skill.body).toBe(SKILL.body);
      }
    },
  );

  // 【補足】説明の上限（ここでは 4）には省略記号 … 自身も含めて数え、ちょうど上限の長さなら切り詰めないこと。
  // description と whenToUse は空白で連結してから切る。絵文字（😀、2 列幅）を途中で割らないことも確認する。
  it('counts the ellipsis inside explicit description limits and preserves exact boundaries', async () => {
    const [listing] = await getSkillListingAttachments(
      createAttachmentContext('/workspace'),
      [
        { ...SKILL, name: 'exact', description: 'abcd' },
        { ...SKILL, name: 'long', description: 'abcde' },
        { ...SKILL, name: 'combined', description: 'ab', whenToUse: 'cdef' },
        { ...SKILL, name: 'unicode', description: 'ab😀cd' },
      ],
      true,
      { maxDescChars: 4, budgetFraction: 1 },
    );
    expect(listing.content).toBe(
      '- exact: abcd\n- long: abc…\n- combined: ab …\n- unicode: ab…',
    );
  });

  // 【補足】設定ファイルで明示された値（800 文字・20%）は統一既定値より優先されること。
  it('keeps explicit configuration ahead of unified defaults', () => {
    const config = {
      skillListingMaxDescChars: 800,
      skillListingBudgetFraction: 0.2,
    } as unknown as Config;
    expect(Config.prototype.getSkillListingMaxDescChars.call(config)).toBe(800);
    expect(Config.prototype.getSkillListingBudgetFraction.call(config)).toBe(
      0.2,
    );
  });

  // 【補足】対話的な発見（preserveNames: true）では、まだ送っていない名前だけを追加で送ること:
  // 1. スキル 0 件の初回は何も送らない。
  // 2. a, b を送る（このエージェントで初めてなので isInitial: true）。
  // 3. a だけになる・空になる・a, b に戻る、はいずれも新しい名前が無いので送らない（削除は告知しない）。
  // 4. c が増えたら c だけを差分（isInitial: false）で送る。送信済み集合は同じ Set オブジェクトのまま増えていく。
  it('only appends unseen names during ordinary interactive turns', async () => {
    const ctx = createAttachmentContext('/workspace');
    const config = { preserveNames: true };
    const list = (names: string[], initial = false) =>
      getSkillListingAttachments(
        ctx,
        names.map((name) => ({ ...SKILL, name })),
        initial,
        config,
      );

    expect(await list([], true)).toEqual([]);
    expect(await list(['a', 'b'])).toMatchObject([
      { names: ['a', 'b'], isInitial: true },
    ]);
    const sent = ctx.sentSkillNames.get('main');
    expect(await list(['a'])).toEqual([]);
    expect(await list([])).toEqual([]);
    expect(await list(['a', 'b'])).toEqual([]);
    expect(await list(['a', 'c'])).toMatchObject([
      { names: ['c'], isInitial: false },
    ]);
    expect(ctx.sentSkillNames.get('main')).toBe(sent);
    expect([...sent!]).toEqual(['a', 'b', 'c']);
  });

  // 【補足】3 つの確認:
  // - セッション再開で復元された送信済み名（a）は送らず、b だけ差分で送る。
  // - サブエージェント（agentId: 'child'）は別スコープなので、親が送った名前に関係なく全件を送る。
  // - 子のスコープをリセットしても親には影響せず、子は再度全件を送る。
  it('uses restored names, isolates child scopes and resends after an explicit reset', async () => {
    const ctx = createAttachmentContext('/workspace');
    ctx.sentSkillNames.set('main', new Set(['a']));
    const skills = ['a', 'b'].map((name) => ({ ...SKILL, name }));
    const config = { preserveNames: true };

    expect(
      await getSkillListingAttachments(ctx, skills, true, config),
    ).toMatchObject([{ names: ['b'], isInitial: false }]);
    const child = { ...ctx, agentId: 'child' };
    expect(
      await getSkillListingAttachments(child, skills, false, config),
    ).toMatchObject([{ names: ['a', 'b'], isInitial: true }]);
    resetSkillListingState(child);
    expect(
      await getSkillListingAttachments(ctx, skills, false, config),
    ).toEqual([]);
    expect(
      await getSkillListingAttachments(child, skills, false, config),
    ).toMatchObject([{ names: ['a', 'b'], isInitial: true }]);
  });

  // 【補足】旧来の経路（preserveNames 無し）では、スキルが 0 件なら「利用可能なスキルは無い」と送り、
  // 削除があったときも一覧全体を送り直すこと。
  it('preserves empty and removal resends outside interactive discovery', async () => {
    const ctx = createAttachmentContext('/workspace');
    expect(await getSkillListingAttachments(ctx, [], true)).toMatchObject([
      {
        content: 'No skills are currently available.',
        names: [],
        isInitial: true,
      },
    ]);
    await getSkillListingAttachments(ctx, [SKILL]);
    expect(await getSkillListingAttachments(ctx, [])).toMatchObject([
      {
        content: 'No skills are currently available.',
        names: [],
        isInitial: true,
      },
    ]);
    expect(await getSkillListingAttachments(ctx, [SKILL])).toMatchObject([
      { names: [SKILL.name], isInitial: true },
    ]);
  });

  it.each([true, false])(
    // 【補足】スキルのホットリロード（ファイル変更による再読み込み）で送信済み名がクリアされても、
    // 一覧の内容が変わっていなければ再送しないこと（フィンガープリント比較による重複防止）。
    // 新しいスキルの追加や説明の変更があれば一覧全体を送り直す。
    'skips the resend of a hot-reload that left the listing unchanged (preserveNames=%s)',
    async (preserveNames) => {
      const ctx = createAttachmentContext('/workspace');
      const skills = ['a', 'b'].map((name) => ({ ...SKILL, name }));

      expect(
        await getSkillListingAttachments(ctx, skills, true, { preserveNames }),
      ).toMatchObject([{ names: ['a', 'b'], isInitial: true }]);

      // Skill-change events clear the sent names unconditionally; a reload
      // that left the listing untouched must not inject it a second time.
      // スキル変更イベントは送信済み名を無条件にクリアする。一覧に変化が無かった再読み込みで、
      // 一覧を 2 回目として注入してはならない。
      ctx.sentSkillNames.clear();
      expect(
        await getSkillListingAttachments(ctx, skills, false, { preserveNames }),
      ).toEqual([]);

      // A new skill, and a changed description, still resend.
      // 新しいスキルや、説明の変更があった場合は、依然として再送する。
      ctx.sentSkillNames.clear();
      expect(
        await getSkillListingAttachments(
          ctx,
          [...skills, { ...SKILL, name: 'c' }],
          false,
          { preserveNames },
        ),
      ).toMatchObject([{ names: ['a', 'b', 'c'], isInitial: true }]);

      ctx.sentSkillNames.clear();
      expect(
        await getSkillListingAttachments(
          ctx,
          [...skills, { ...SKILL, name: 'c', description: 'Changed' }],
          false,
          { preserveNames },
        ),
      ).toMatchObject([{ names: ['a', 'b', 'c'], isInitial: true }]);
    },
  );

  // 【補足】明示的なリセット（resetSkillListingState、圧縮後に呼ばれる）の後は、内容が同じでも全件を再送すること。
  it('resends an identical listing after an explicit reset', async () => {
    const ctx = createAttachmentContext('/workspace');
    const skills = ['a', 'b'].map((name) => ({ ...SKILL, name }));

    await getSkillListingAttachments(ctx, skills, true);
    ctx.sentSkillNames.clear();
    expect(await getSkillListingAttachments(ctx, skills, false)).toEqual([]);

    // Compaction discards the prefix holding the listing, so the full list
    // must be re-emitted even though its content is unchanged.
    // 圧縮は一覧を含んでいたプレフィックス部分を捨てるので、内容が変わっていなくても
    // 一覧全体を出し直さなければならない。
    resetSkillListingState(ctx);
    expect(await getSkillListingAttachments(ctx, skills, false)).toMatchObject([
      { names: ['a', 'b'], isInitial: true },
    ]);
  });

  // 【補足】予算の計算が「コンテキストウィンドウ × budgetFraction × 1 トークンあたりの表示列数（columnsPerToken）」で
  // 決まることを確認する。200,000 トークン × 1% × 4 列 = 8,000 列なら 1,490 文字の説明が 5 件入り、
  // 3 列なら 6,000 列で 4 件、予算を 2% にすると 5 件入る。説明が入らないスキルも名前は必ず残る。
  // $columnsPerToken などはテスト名に各ケースの値を埋め込む it.each の記法。
  it.each([
    { columnsPerToken: 4 as const, budgetFraction: 0.01, descriptions: 5 },
    { columnsPerToken: 3 as const, budgetFraction: 0.01, descriptions: 4 },
    { columnsPerToken: 3 as const, budgetFraction: 0.02, descriptions: 5 },
  ])(
    'uses $columnsPerToken columns/token and the configured fraction $budgetFraction',
    async ({ columnsPerToken, budgetFraction, descriptions }) => {
      const skills = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
        ...SKILL,
        name,
        description: 'x'.repeat(1490),
      }));
      const [listing] = await getSkillListingAttachments(
        createAttachmentContext('/workspace'),
        skills,
        true,
        {
          preserveNames: true,
          contextWindowTokens: 200_000,
          columnsPerToken,
          budgetFraction,
          maxDescChars: 1536,
        },
      );
      expect(listing.names).toEqual(skills.map((skill) => skill.name));
      expect(listing.content).toBe(
        skills
          .map((skill, index) =>
            index < descriptions
              ? `- ${skill.name}: ${skill.description}`
              : `- ${skill.name}`,
          )
          .join('\n'),
      );
    },
  );

  // 【補足】旧来の経路でも、モデルの予算が非常に小さければ説明を落として名前だけを残すこと。
  it('preserves names within the model budget outside interactive discovery', async () => {
    const [listing] = await getSkillListingAttachments(
      createAttachmentContext('/workspace'),
      [{ ...SKILL, name: 'a', description: 'x'.repeat(10) }],
      true,
      { contextWindowTokens: 4, columnsPerToken: 3, budgetFraction: 1 },
    );
    expect(listing.content).toBe('- a');
  });

  // 【補足】予算が足りないときは利用頻度スコア（getUsageScore）の高いスキル（c）から説明を割り当てるが、
  // 一覧の並び順と全スキル名は保つこと。
  it('allocates descriptions by usage score while preserving listing order and every name', async () => {
    const skills = ['a', 'b', 'c'].map((name) => ({
      ...SKILL,
      name,
      description: '0123456789',
    }));
    const [listing] = await getSkillListingAttachments(
      createAttachmentContext('/workspace'),
      skills,
      true,
      {
        preserveNames: true,
        contextWindowTokens: 7,
        budgetFraction: 1,
        getUsageScore: (name) => (name === 'c' ? 10 : 0),
      },
    );
    expect(listing.content).toBe('- a\n- b\n- c: 0123456789');
    expect(listing.names).toEqual(['a', 'b', 'c']);
  });

  // 【補足】組み込み（isBuiltin）スキルの説明と、名前だけ表示する設定（visibilityOverrides: 'name-only'）のスキルは、
  // 名前だけで予算を超える状況でも、その扱いのまま残ること。
  it('keeps bundled descriptions and name-only entries even when names exceed the soft budget', async () => {
    const [listing] = await getSkillListingAttachments(
      createAttachmentContext('/workspace'),
      [
        { ...SKILL, name: 'bundled', isBuiltin: true },
        { ...SKILL, name: 'name-only' },
        { ...SKILL, name: 'ordinary' },
      ],
      true,
      {
        preserveNames: true,
        contextWindowTokens: 1,
        budgetFraction: 0.01,
        visibilityOverrides: { 'name-only': 'name-only' },
      },
    );
    expect(listing.content).toBe(
      '- bundled: Inspect a repository\n- name-only\n- ordinary',
    );
  });

  // 【補足】統一既定値の確認: 予算が十分なら説明は 300 文字（299 文字 + …）に切り詰め、
  // コンテキストが 100 トークンしかない場合は名前だけになる。
  it.each([true, false])(
    'uses unified defaults with preserveNames=%s',
    async (preserveNames) => {
      const skill = { ...SKILL, description: 'x'.repeat(1800) };
      const [full] = await getSkillListingAttachments(
        createAttachmentContext('/workspace'),
        [skill],
        true,
        { preserveNames },
      );
      expect(full.content).toBe(`- inspect: ${'x'.repeat(299)}…`);
      const [budgeted] = await getSkillListingAttachments(
        createAttachmentContext('/workspace'),
        [skill],
        true,
        { preserveNames: true, contextWindowTokens: 100 },
      );
      expect(budgeted.content).toBe('- inspect');
    },
  );

  // 【補足】budgetFraction に 0 を明示しても、どちらの経路でもエラーにせず最小のソフト予算を使い、名前は残すこと。
  it('uses the minimum soft budget for explicit zero in every entry point', async () => {
    const [interactive] = await getSkillListingAttachments(
      createAttachmentContext('/workspace'),
      [SKILL],
      true,
      { preserveNames: true, budgetFraction: 0 },
    );
    expect(interactive.content).toBe('- inspect');
    const [legacy] = await getSkillListingAttachments(
      createAttachmentContext('/workspace'),
      [SKILL],
      true,
      { budgetFraction: 0 },
    );
    expect(legacy.content).toBe('- inspect');
  });

  // 【補足】予算を UTF-16 の文字数ではなく端末上の表示幅（列数）で数えることを確認する。
  // 中国語は 1 文字 2 列、家族の絵文字（複数のコードポイントを結合したもの）は 2 列、
  // 結合文字付きの e（e + アクセント記号）は 1 列。各行の改行も 1 列として数える。
  it.each([
    {
      name: 'Chinese names and descriptions',
      skills: [
        { ...SKILL, name: '中文', description: '描述' },
        { ...SKILL, name: 'b', description: 'x' },
      ],
      expected: '- 中文: 描述\n- b',
    },
    {
      name: 'emoji sequences and combining marks',
      skills: [
        { ...SKILL, name: 'a', description: '👨‍👩‍👧‍👦' },
        { ...SKILL, name: 'b', description: 'e\u0301' },
      ],
      expected: '- a: 👨‍👩‍👧‍👦\n- b: e\u0301',
    },
  ])(
    'budgets $name by display width, with one column per listing newline',
    async ({ skills, expected }) => {
      // Widths verified against native Bun.stringWidth({ ambiguousIsNarrow: true }).
      // Chinese is two columns per character; the joined family emoji is two,
      // and the accented e is one. UTF-16 length would select different entries.
      // 幅は本物の Bun.stringWidth({ ambiguousIsNarrow: true }) の結果と照合済み。
      // 中国語は 1 文字 2 列、結合された家族の絵文字は 2 列、アクセント付きの e は 1 列。
      // UTF-16 の長さで数えると、選ばれる項目が変わってしまう。
      const [listing] = await getSkillListingAttachments(
        createAttachmentContext('/workspace'),
        skills,
        true,
        { preserveNames: true, contextWindowTokens: 4, budgetFraction: 1 },
      );
      expect(listing.content).toBe(expected);
    },
  );

  // 【補足】セッション再開（resume）後の最初のターンでは、復元済みの送信済み名と同じ一覧を再送しないこと。
  it('does not resend a restored skill listing on the first turn after resume', async () => {
    const ctx = createAttachmentContext('/workspace');
    ctx.sentSkillNames.set('main', new Set([SKILL.name]));

    const attachments = await getSkillListingAttachments(ctx, [SKILL], true);

    expect(attachments).toEqual([]);
  });

  // 【補足】本当に新しいセッションでは、最初のターンに一覧全体を送ること。
  it('sends the full skill listing for a genuinely new session', async () => {
    const ctx = createAttachmentContext('/workspace');

    const attachments = await getSkillListingAttachments(ctx, [SKILL], true);

    expect(attachments).toMatchObject([
      {
        type: 'skill_listing',
        names: [SKILL.name],
        isInitial: true,
      },
    ]);
  });
});
