/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  sanitizeAutoMemoryPromptField,
  type MemorySourceStatus,
  type ScannedAutoMemoryDocument,
} from './structured-scan.js';
import {
  buildAutoMemoryTree,
  createAutoMemoryTreeSnapshot,
  renderAutoMemoryFocusedSubtree,
  ROUTER_CHAR_BUDGET,
  toAutoMemoryRef,
} from './tree.js';
import {
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_UNCATEGORIZED,
} from './types.js';

// 【補足】このファイルの役割: ./tree.ts（自動メモリのスキャン結果を「カテゴリ → 葉（各メモリファイル）」の
// 木に整理し、LLM へ注入するプロンプト文字列に描画する）のテスト。対象 API:
// - buildAutoMemoryTree: 木構造の構築（カテゴリの並び順・キーワード集約）
// - createAutoMemoryTreeSnapshot: 全メモリの目次（router prompt）と内容ハッシュ（revision）の生成
// - renderAutoMemoryFocusedSubtree: 今回のターンに関連するメモリだけの部分木（focused subtree）の描画
// 本体は packages/core/src/memory/recall.ts や packages/core/src/core/client.ts から呼ばれる。
// 期待値に出てくる中国語は LLM 向けプロンプトの固定文言: '摘要：'=要約、'适用：'=適用場面、
// '关键词：'=キーワード、'[内容已在当前上下文]'=内容は既に現在のコンテキストにある、
// '[内容已更新，需要重新读取]'=内容が更新されたので再読込が必要、'另 N 条已选记忆未展示'=選択済みメモリのうち
// 他 N 件は未表示。

// 【補足】スキャンが完全に成功した（project スコープのみ・欠落なし）ことを表す共通のソース状態。
const sourceStatus: MemorySourceStatus = {
  requestedScopes: ['project'],
  searchedScopes: ['project'],
  unavailableScopes: [],
  complete: true,
  incompleteScopes: [],
};

// 【補足】テスト用のメモリ文書を作るファクトリ。既定値に overrides を上書きする
// （Partial<T> は T の全プロパティを省略可能にした型。スプレッド構文 `...overrides` で後勝ちマージ）。
// body に 'SECRET BODY DETAIL' を入れておき、目次に本文が漏れないことを確かめられるようにしている。
function doc(
  relativePath: string,
  overrides: Partial<ScannedAutoMemoryDocument> = {},
): ScannedAutoMemoryDocument {
  return {
    scope: 'project',
    type: 'project',
    filePath: `/tmp/memory/${relativePath}`,
    relativePath,
    filename: relativePath.split('/').at(-1) ?? relativePath,
    title: relativePath,
    description: 'description trigger',
    category: 'project_introduction',
    keywords: ['memory architecture'],
    usageScenarios: ['designing memory recall'],
    body: 'SECRET BODY DETAIL',
    mtimeMs: 1,
    ...overrides,
  };
}

describe('auto memory tree rendering', () => {
  // 【補足】メモリ参照（ref、`<scope>:<相対パス>` 形式）で、POSIX のファイル名に含まれるバックスラッシュを
  // %5C にパーセントエンコードすること（区切り文字と混同されないように）。
  it.runIf(process.platform !== 'win32')(
    'percent-encodes a literal POSIX backslash in refs',
    () => {
      expect(toAutoMemoryRef(doc('a\\b.md'))).toBe('project:a%5Cb.md');
    },
  );

  // 【補足】旧形式のメモリでは usage_scenarios が無いとき description で代用される。その場合、同じ文を
  // 「摘要」と「适用」に二重表示しないこと（プロンプトの無駄な重複を防ぐ）。
  it('does not repeat a legacy description fallback as a usage scenario', () => {
    const description = `Legacy description ${'detail '.repeat(20)}`;
    const memory = doc('project/legacy.md', {
      description,
      usageScenarios: [description],
    });
    const focused = renderAutoMemoryFocusedSubtree([memory]).prompt;

    expect(focused).toContain(description.trim());
    expect(focused).not.toContain('适用：');
  });

  it('dedupes the legacy description fallback when the 64-char cut lands on a space', () => {
    // Char 64 is the space: the first sanitize pass leaves it trailing, the
    // scenario side's second pass trims it, so a once-sanitized comparison
    // misses the dedup.
    //
    // 日本語
    // 64 文字目が空白のケース: 1 回目のサニタイズでは末尾に空白が残るが、適用場面側の 2 回目のサニタイズで
    // それが削られる。そのため 1 回だけサニタイズした値同士で比較すると重複除去を取りこぼす。
    const description = `${'a'.repeat(63)} more words beyond the cut`;
    const memory = doc('project/legacy-space-cut.md', {
      description,
      // The parser's legacy usage_scenarios fallback output: the description
      // sanitized once to the scenario budget.
      // （パーサーの旧 usage_scenarios 代用処理の出力を再現: description を適用場面の文字数予算で 1 回サニタイズしたもの。）
      usageScenarios: [sanitizeAutoMemoryPromptField(description, 64)],
    });

    const focused = renderAutoMemoryFocusedSubtree([memory]).prompt;

    expect(focused).toContain('摘要：');
    expect(focused).not.toContain('适用：');
  });

  // 【補足】入力順に関係なく、カテゴリは types.ts で定めた固定順に並び、葉に ref が付くこと。
  it('builds a two-level tree sorted by fixed category order', () => {
    const tree = buildAutoMemoryTree([
      doc('feedback/test.md', {
        category: 'testing_standard',
        keywords: ['testing policy'],
      }),
      doc('project/intro.md', {
        category: 'project_introduction',
        keywords: ['memory architecture'],
      }),
    ]);

    expect(tree.categories.map((category) => category.category)).toEqual([
      'project_introduction',
      'testing_standard',
    ]);
    expect(tree.categories[0]?.leaves[0]?.memoryRef).toBe(
      'project:project/intro.md',
    );
  });

  // 【補足】メモリが 500 件あっても目次は ROUTER_CHAR_BUDGET 以内に収まり、省略したことと
  // search_memory ツールで探せることをモデルに明示すること。
  it('bounds the router prompt and discloses truncation beyond the budget', () => {
    const manyDocs = Array.from({ length: 500 }, (_, index) =>
      doc(`project/topic-${String(index).padStart(3, '0')}.md`, {
        title: `Topic ${index}`,
        mtimeMs: index,
      }),
    );

    const { routerPrompt } = createAutoMemoryTreeSnapshot(
      manyDocs,
      sourceStatus,
    );

    expect(routerPrompt.length).toBeLessThanOrEqual(ROUTER_CHAR_BUDGET);
    expect(routerPrompt).toContain('use search_memory to find them');
  });

  // 【補足】全カテゴリ（未分類を含む）に葉が散らばっていても、カテゴリ見出しの分を含めて予算内に収まること。
  it('bounds the router prompt when leaves span every category', () => {
    const manyDocs = [
      ...AUTO_MEMORY_TREE_CATEGORIES,
      AUTO_MEMORY_UNCATEGORIZED,
    ].flatMap((category) =>
      Array.from({ length: 8 }, (_, index) =>
        doc(`project/${category}-${index}.md`, {
          category,
          title: `${category} memory ${index}`,
          mtimeMs: index,
        }),
      ),
    );

    const { routerPrompt } = createAutoMemoryTreeSnapshot(
      manyDocs,
      sourceStatus,
    );

    expect(routerPrompt.length).toBeLessThanOrEqual(ROUTER_CHAR_BUDGET);
  });

  // 【補足】予算内に収まる少量なら全件表示し、「not shown」の省略通知を出さないこと。
  it('renders every leaf uncapped when the router fits the budget', () => {
    const { routerPrompt } = createAutoMemoryTreeSnapshot(
      [doc('project/one.md'), doc('project/two.md')],
      sourceStatus,
    );

    expect(routerPrompt).toContain('project:project/one.md');
    expect(routerPrompt).toContain('project:project/two.md');
    expect(routerPrompt).not.toContain('not shown');
  });

  // 【補足】カテゴリ要約のキーワードは、大文字小文字を無視して全子ノード分を重複除去してから件数制限
  // （表示 12 件）を掛け、残り（hiddenKeywordCount）を数えること。制限を先に掛けると重複で枠を浪費する。
  it('deduplicates all child keywords before limiting category summaries', () => {
    const keywords = Array.from({ length: 12 }, (_, index) => `term-${index}`);
    const tree = buildAutoMemoryTree([
      doc('project/one.md', {
        keywords: ['shared', 'Shared', ...keywords],
      }),
      doc('project/two.md', {
        keywords: ['shared', 'tail-term'],
      }),
    ]);
    const category = tree.categories[0];

    expect(category?.keywords).toHaveLength(12);
    expect(category?.keywords[0]).toBe('shared');
    expect(category?.hiddenKeywordCount).toBe(2);
  });

  // 【補足】revision（木の内容ハッシュ）は本文や更新時刻が変わっても変わらないこと。目次に出るのは
  // メタデータだけなので、本文の変更で目次を再注入する必要はない（無駄なプロンプト更新を避ける）。
  it('keeps the tree revision stable across body, mtime, and read-state changes', () => {
    const original = doc('project/stable.md');
    const first = createAutoMemoryTreeSnapshot([original], sourceStatus);
    const second = createAutoMemoryTreeSnapshot(
      [{ ...original, body: 'NEW BODY', mtimeMs: 999 }],
      sourceStatus,
    );

    expect(second.revision).toBe(first.revision);
  });

  // 【補足】逆に、キーワード等のメタデータや、どのスコープが参照可能かが変わったら revision が変わること。
  it('changes the tree revision when metadata or source visibility changes', () => {
    const original = doc('project/stable.md');
    const first = createAutoMemoryTreeSnapshot([original], sourceStatus);
    const metadataChanged = createAutoMemoryTreeSnapshot(
      [{ ...original, keywords: ['different retrieval phrase'] }],
      sourceStatus,
    );
    const sourceChanged = createAutoMemoryTreeSnapshot([original], {
      ...sourceStatus,
      requestedScopes: ['project', 'team'],
      unavailableScopes: [{ scope: 'team', reason: 'disabled' }],
    });

    expect(metadataChanged.revision).not.toBe(first.revision);
    expect(sourceChanged.revision).not.toBe(first.revision);
  });

  // 【補足】全体目次の葉は「[ref] タイトル」だけを描画し、説明・キーワード・適用場面は出さないこと
  // （詳細は focused subtree 側で、関連するときだけ出す）。
  it('renders every complete-tree leaf with only its ref and title', () => {
    const docs = [
      doc('project/intro.md', {
        title: 'Project introduction',
        description: 'PRIVATE DESCRIPTION',
        keywords: ['PRIVATE KEYWORD'],
        usageScenarios: ['PRIVATE SCENARIO'],
      }),
      doc('feedback/testing.md', {
        category: 'testing_standard',
        title: 'Testing standard',
      }),
    ];
    const complete = createAutoMemoryTreeSnapshot(
      docs,
      sourceStatus,
    ).routerPrompt;

    expect(complete).toContain('project_introduction');
    expect(complete).toContain(
      '└── [project:project/intro.md] Project introduction',
    );
    expect(complete).toContain('testing_standard');
    expect(complete).toContain(
      '└── [project:feedback/testing.md] Testing standard',
    );
    expect(complete).not.toContain('PRIVATE DESCRIPTION');
    expect(complete).not.toContain('PRIVATE KEYWORD');
    expect(complete).not.toContain('PRIVATE SCENARIO');
  });

  // 【補足】100 件程度で予算に収まるなら、コンパクト化のために葉を省略しないこと（1,200 文字超でも全件出す）。
  it('does not omit complete-tree leaves to meet the compact router budget', () => {
    const docs = Array.from({ length: 100 }, (_, index) =>
      doc(`project/memory-${index}.md`, { title: `Memory ${index}` }),
    );
    const complete = createAutoMemoryTreeSnapshot(
      docs,
      sourceStatus,
    ).routerPrompt;

    for (const memory of docs) {
      expect(complete).toContain(`project:${memory.relativePath}`);
    }
    expect(complete.length).toBeGreaterThan(1_200);
  });

  it('names the recorded reason when the tree source is incomplete', () => {
    // The router is the only incompleteness signal the model receives; it
    // must name the cause the scan actually recorded instead of reading as
    // an all-clear that blames scope coverage.
    //
    // 日本語
    // モデルが受け取る「不完全」の合図は目次だけである。そのため、スキャンが実際に記録した原因
    // （ここでは ref の衝突）を明示しなければならない。問題なしと読める文言や、スコープの範囲のせいにする文言にしてはいけない。
    const incomplete: MemorySourceStatus = {
      requestedScopes: ['project', 'user'],
      searchedScopes: ['project', 'user'],
      unavailableScopes: [],
      complete: false,
      incompleteScopes: [
        {
          scope: 'project',
          reason: 'ref_collision',
          discovered: 2,
          returned: 1,
        },
      ],
    };

    const { routerPrompt } = createAutoMemoryTreeSnapshot([], incomplete);

    expect(routerPrompt).toContain('ref_collision');
    expect(routerPrompt).toContain('2 discovered, 1 returned');
    expect(routerPrompt).not.toContain('latest complete memory metadata tree');
  });

  // 【補足】focused subtree は「Memory focus for this turn」見出しの部分木だけを描画し、全体目次を
  // 重複して含めないこと。
  it('renders a focused subtree without a second global router', () => {
    const memory = doc('project/focus.md');
    const focused = renderAutoMemoryFocusedSubtree([memory]).prompt;

    expect(focused).toContain('Memory focus for this turn');
    expect(focused).toContain('[project:project/focus.md]');
    expect(focused).not.toContain('Complete memory tree');
    expect(focused).not.toContain('Category Router');
  });

  // 【補足】focused subtree では、葉ごとのキーワードをカテゴリノードに集約し、大文字小文字違いの重複を
  // 1 回だけ表示すること。件数制限による「本轮显示（今回表示）」「可见关键词（表示中のキーワード）」
  // 「另 5 个未展示（他 5 件未表示）」といった注記は出さず全キーワードを出す。
  it('aggregates every focused keyword once at its category node', () => {
    const first = doc('project/first.md', {
      keywords: [
        'shared phrase',
        ...Array.from({ length: 8 }, (_, index) => `first-${index}`),
      ],
    });
    const second = doc('project/second.md', {
      keywords: [
        'Shared Phrase',
        ...Array.from({ length: 8 }, (_, index) => `second-${index}`),
      ],
    });
    const focused = renderAutoMemoryFocusedSubtree([first, second]).prompt;

    expect(focused.match(/shared phrase/giu)).toHaveLength(1);
    expect(focused).toContain('first-7');
    expect(focused).toContain('second-7');
    expect(focused).not.toContain('本轮显示');
    expect(focused).not.toContain('可见关键词');
    expect(focused).not.toContain('另 5 个未展示');
  });

  // 【補足】カテゴリ単位でキーワードは重複除去するが、各葉の要約・適用場面は葉ごとにそのまま残すこと。
  it('deduplicates category keywords while preserving leaf metadata', () => {
    const first = doc('project/first.md', {
      description: 'First detailed summary',
      keywords: ['shared phrase', 'first identifier'],
      usageScenarios: ['first scenario', 'shared scenario'],
    });
    const second = doc('project/second.md', {
      description: 'Second detailed summary',
      keywords: ['shared phrase', 'second identifier'],
      usageScenarios: ['second scenario', 'shared scenario'],
    });
    const docs = [first, second];
    const focused = renderAutoMemoryFocusedSubtree(docs).prompt;

    expect(focused.match(/shared phrase/gu)).toHaveLength(1);
    expect(focused).toContain('First detailed summary');
    expect(focused).toContain('Second detailed summary');
    expect(focused).toContain('first scenario; shared scenario');
    expect(focused).toContain('second scenario; shared scenario');
  });

  // 【補足】bodyPresentVersions（既にコンテキストに読み込まれている本文の ref → mtime の対応）の扱い:
  // 1. 同じ版（mtime 一致）が既にあるなら、要約などを省いて「内容は既にコンテキストにある」プレースホルダーにする。
  // 2. 版が違う（mtime 不一致）なら「更新されたので再読込が必要」と表示し、要約・適用場面も出す。
  // 3. 未読（マップなし）なら通常の葉として描画する。
  // トークンの節約と、古い本文をモデルが信用してしまう事故の防止を両立させる仕組み。
  it('uses a leaf placeholder only while the same body version is present', () => {
    const memory = doc('project/present.md', {
      description: 'Detailed metadata summary',
      keywords: ['present keyword'],
      usageScenarios: ['using the present memory'],
      mtimeMs: 42,
    });
    const present = renderAutoMemoryFocusedSubtree([memory], {
      bodyPresentVersions: new Map([['project:project/present.md', 42]]),
    }).prompt;

    expect(present).toContain('关键词：present keyword');
    expect(present).toContain(
      '[内容已在当前上下文] [project:project/present.md]',
    );
    expect(present).not.toContain('Detailed metadata summary');
    expect(present).not.toContain('using the present memory');

    const changed = renderAutoMemoryFocusedSubtree([memory], {
      bodyPresentVersions: new Map([['project:project/present.md', 41]]),
    }).prompt;

    expect(changed).not.toContain('[内容已在当前上下文]');
    expect(changed).toContain('[内容已更新，需要重新读取]');
    expect(changed).toContain('摘要：Detailed metadata summary');
    expect(changed).toContain('适用：using the present memory');

    const unread = renderAutoMemoryFocusedSubtree([memory]).prompt;
    expect(unread).not.toContain('[内容已更新，需要重新读取]');
    expect(unread).toContain(
      '└── [project:project/present.md] project/present.md',
    );
  });

  // 【補足】charBudget を超える場合は末尾側の葉を省略し、表示件数 displayed と省略件数 omitted を返し、
  // 省略した件数をプロンプトにも明示すること。
  it('omits trailing leaves to keep the focused subtree within budget', () => {
    const memories = Array.from({ length: 5 }, (_, index) =>
      doc(`project/${index}.md`, {
        description: `${index}-${'detail '.repeat(120)}`,
      }),
    );

    const focused = renderAutoMemoryFocusedSubtree(memories, {
      charBudget: 2_000,
    });

    expect(focused.prompt.length).toBeLessThanOrEqual(2_000);
    expect(focused.displayed).toBeGreaterThan(0);
    expect(focused.displayed).toBeLessThan(memories.length);
    expect(focused.omitted).toBe(memories.length - focused.displayed);
    expect(focused.prompt).toContain(`另 ${focused.omitted} 条已选记忆未展示`);
    expect(focused.prompt).not.toContain('project/4.md');
  });

  // 【補足】1 件も予算に収まらない極端な場合でも、見出しと省略通知だけのプロンプトを返すこと。
  it('returns an omission-only fallback when no leaf fits the budget', () => {
    const focused = renderAutoMemoryFocusedSubtree([doc('project/one.md')], {
      charBudget: 1,
    });

    expect(focused).toEqual({
      prompt: '## Memory focus for this turn\n\n另 1 条已选记忆未展示',
      displayed: 0,
      omitted: 1,
    });
  });
});
