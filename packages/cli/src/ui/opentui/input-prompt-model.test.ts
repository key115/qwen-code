/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Decision-logic tests for the OpenTUI composer model: the `\`+Enter submit
 * decision, the slash-command tree parse (sub-command + argument
 * completion), perfect-match detection, replacement positions, and the
 * large-paste placeholder lifecycle (ink InputPrompt parity).
 *
 * 日本語
 * OpenTUI 版の入力欄（composer）モデルにある判断ロジックのテスト: `\`+Enter で送信するか改行するかの判断、
 * スラッシュコマンドの木構造の解析（サブコマンド + 引数の補完）、完全一致の検出、置換する位置、
 * 大きな貼り付けのプレースホルダーの一生（割り当て〜解放〜送信時の復元）。いずれも ink 版 InputPrompt と
 * 同じ挙動（parity）になっていることを確かめる。
 */

// 【補足】このファイルの役割: input-prompt-model.ts の純粋関数（React や端末に依存しない部分）の単体テスト。
// input-prompt-model.ts は OpenTUI 版入力欄 input-prompt.tsx から呼ばれ、ink 版の各フック
// （useCommandCompletion / useCommandParser / useSlashCompletion / useCompletionPositions /
// usePerfectMatch / useBracketedPaste）のロジックを「描画に依存しない関数」として移植したもの。
// そのため各 describe 名に「〇〇 port」と移植元が書かれており、テストは移植元と同じ結果になるかを見ている。
// 外部 I/O が無いのでモックは使わず、cmd() で作った最小のコマンド定義を入力にして戻り値だけを検証する。
// 「R1-86」「R2-1」「#143」は移植作業時のレビュー指摘・課題の番号【推測】。
import { describe, expect, it } from 'vitest';
import {
  CompletionMode,
  LARGE_PASTE_CHAR_THRESHOLD,
  LARGE_PASTE_LINE_THRESHOLD,
  applyCompletion,
  atCategoryTabs,
  codePointIndexToDisplayCol,
  codePointIndexToDisplayOffset,
  commandCompletionItemsToSuggestions,
  decideSubmit,
  detectCompletionTarget,
  displayColToCodePointIndex,
  displayOffsetToCodePointIndex,
  expandPendingPastePlaceholders,
  filterByCategory,
  freePastePlaceholderId,
  isLargePaste,
  isPerfectMatchForTarget,
  isPerfectSlashMatch,
  largePastePlaceholder,
  nextCategory,
  nextLargePastePlaceholder,
  normalizePastedText,
  parsePastePlaceholder,
  parseSlashCommandQuery,
  slashCommandPool,
  slashCompletionPositions,
  slashSuggestions,
  subcommandSuggestions,
  type CommandParseResult,
} from './input-prompt-model.js';
import { CommandKind, type SlashCommand } from '../commands/types.js';
import type { RecentSlashCommand } from '../hooks/useSlashCompletion.js';
import type { Suggestion } from '../utils/suggestions.js';

// 【補足】テスト用の SlashCommand を作る小さなファクトリー。name だけ必須で、description・kind・action に
// 既定値を入れ、残りは overrides で上書きする（Java のビルダーの代わり）。
// `Partial<SlashCommand> & { name: string }` は「全プロパティ省略可、ただし name だけは必須」という交差型。
function cmd(
  overrides: Partial<SlashCommand> & { name: string },
): SlashCommand {
  return {
    description: `${overrides.name} description`,
    kind: CommandKind.BUILT_IN,
    action: () => undefined,
    ...overrides,
  };
}

// 【補足】多くのテストで使う共通のコマンド一覧。それぞれ次のケースを再現するために用意している:
//   - help（別名 ?）と heuristic: `/he` の前方一致で 2 件ヒットするケース、別名での完全一致
//   - directory（別名 dir）: サブコマンド add / list を持つ親コマンド
//   - cd: completion 関数を持つ = 引数補完ができるコマンド
//   - curator: action が無い親コマンド（単体では実行できない）。その下の pin は引数補完を持つ
//   - hidden-cmd: hidden=true で候補に出てはいけないコマンド
const TEST_COMMANDS: readonly SlashCommand[] = [
  cmd({ name: 'help', altNames: ['?'] }),
  cmd({ name: 'heuristic' }),
  cmd({
    name: 'directory',
    altNames: ['dir'],
    subCommands: [
      cmd({ name: 'add', description: 'Add directories' }),
      cmd({ name: 'list' }),
    ],
  }),
  cmd({
    name: 'cd',
    completion: async () => ['/tmp/'],
  }),
  cmd({
    name: 'curator',
    action: undefined,
    subCommands: [
      cmd({
        name: 'pin',
        completion: async () => ['skill-a'],
      }),
      cmd({ name: 'unpin' }),
    ],
  }),
  cmd({ name: 'hidden-cmd', hidden: true }),
];

// Gating fixtures (R1-86): a model-invocable command whose canonical name
// suppresses the mid-input dropdown, a SKILL-kind command for stacked-skill
// continuations, and a regular command to make the input slash-led.
// 判定条件（gating）用のフィクスチャ（R1-86）: 正式名と完全一致すると入力途中の
// ドロップダウンを出さなくなる、モデルから呼び出せる（model-invocable）コマンド、
// スキルの連結（stacked skill）の続きを試すための SKILL 種別のコマンド、
// そして入力をスラッシュ始まりにするための通常のコマンド。
// 【補足】memory-sub は hidden なので、入力途中の候補群（非表示を除く）には入らないことも確かめられる。
const GATING_COMMANDS: readonly SlashCommand[] = [
  cmd({ name: 'memory', modelInvocable: true }),
  cmd({ name: 'memory-sub', modelInvocable: true, hidden: true }),
  cmd({ name: 'skill-a', kind: CommandKind.SKILL }),
  cmd({ name: 'review' }),
];

// 【補足】`@` によるファイル参照補完の対象検出。日本語・絵文字・サロゲートペア文字（𠮷）を含む行でも、
// 位置がコードポイント単位で正しく計算されることを確認する。JS の文字列長は UTF-16 単位なので、
// 絵文字 1 文字が length 2 になる。ここがずれると置換位置が壊れ、文字化けや文字の欠落につながる。
describe('detectCompletionTarget AT queries', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 各行は [入力行, 期待する query]。カーソルは行末（コードポイント数）に置き、start は `@` の次の位置になること。
  it.each([
    ['hello @README.md', 'README.md'],
    ['中文 @文件.ts', '文件.ts'],
    ['😀 @README.md', 'README.md'],
    ['@😀file.ts', '😀file.ts'],
    ['😀😀 @src/𠮷file.ts', 'src/𠮷file.ts'],
    ['😀 @src/😀file.ts', 'src/😀file.ts'],
  ])('uses the complete file query from %s', (text, query) => {
    const cursor = Array.from(text).length;
    expect(detectCompletionTarget([text], 0, cursor, text, cursor)).toEqual({
      mode: CompletionMode.AT,
      query,
      start: Array.from(text).indexOf('@') + 1,
      end: cursor,
    });
  });

  // 【補足】カーソルがパスの途中にあっても、query はパス全体（カーソル右側の次の空白まで）になり、
  // 補完を適用するとパス全体が置き換わって後ろの " tail" は残ることを確認する。
  it('keeps code-point replacement bounds with the cursor inside a Unicode path', () => {
    const text = '😀 @src/😀file.ts tail';
    const target = detectCompletionTarget([text], 0, 7, text, 7);
    expect(target).toEqual({
      mode: CompletionMode.AT,
      query: 'src/😀file.ts',
      start: 3,
      end: 15,
    });
    const applied = applyCompletion(
      text,
      target!,
      { label: '😀done.ts', value: '😀done.ts' },
      false,
    );
    expect(applied.line).toBe('😀 @😀done.ts tail');
  });
});

// 【補足】入力の途中に出てくる `/token` を補完するかどうかの判定（ink の useCommandCompletion の移植）。
// 文中で `/` を打つたびに候補が出ると邪魔なので、補完するのは限られた場合だけにしている。
describe('detectCompletionTarget mid-input gating (useCommandCompletion port, R1-86)', () => {
  // 【補足】テスト用ヘルパー。全体の文字列とカーソル位置（オフセット）から、行番号 row と行内の列 col を
  // 計算して detectCompletionTarget に渡す（ASCII のみなので文字数 = コードポイント数でよい）。
  const detect = (text: string, cursorOffset: number) => {
    const lines = text.split('\n');
    const before = text.slice(0, cursorOffset);
    const row = before.split('\n').length - 1;
    const col = before.length - (row > 0 ? before.lastIndexOf('\n') + 1 : 0);
    return detectCompletionTarget(
      lines,
      row,
      col,
      text,
      cursorOffset,
      GATING_COMMANDS,
    );
  };

  // 【補足】普通の文章の途中に出た `/me` は、slashContext='mid-input' として補完対象になる。
  it('completes a token in regular mid-input text', () => {
    expect(detect('hello /me', 9)).toEqual({
      mode: CompletionMode.SLASH,
      query: '/me',
      start: 6,
      end: 9,
      slashContext: 'mid-input',
    });
  });

  it('does not offer mid-input completion for a slash-led argument', () => {
    // `/review /sto` falls through to the line-led target (the whole first
    // line), never to a mid-input pool — ink's isSlashLedInput gate.
    // `/review /sto` は行頭のスラッシュコマンドとしての補完対象（1 行目全体）にフォールバックし、
    // 入力途中の候補群には決して回らない。ink の isSlashLedInput による判定と同じ。
    const target = detect('/review /sto', 12);
    expect(target?.mode).toBe(CompletionMode.SLASH);
    expect(target?.slashContext).toBeUndefined();
    expect(target?.query).toBe('/review /sto');
  });

  // 【補足】正式名と完全一致した model-invocable コマンドは、ドロップダウンではなくゴーストテキスト
  // （入力欄に薄く表示される補完）が扱うので、ここでは null（補完対象なし）になる。
  it('suppresses an exact model-invocable name (ghost text owns it)', () => {
    expect(detect('hello /memory', 13)).toBeNull();
  });

  // 【補足】先頭がスキルコマンド（/skill-a）なら、その後ろの `/sk` はスキルを続けて指定する
  // 「スキル連結」として、slashContext='stacked-skill' で補完される。
  it('completes a stacked-skill continuation with its own context', () => {
    expect(detect('/skill-a /sk', 12)).toEqual({
      mode: CompletionMode.SLASH,
      query: '/sk',
      start: 9,
      end: 12,
      slashContext: 'stacked-skill',
    });
  });
});

// 【補足】補完対象の種類（slashContext）ごとに、候補として見せるコマンドの母集団が変わることを確認する。
describe('slashCommandPool (ink slashCommandsForCompletion port, R1-86)', () => {
  it('mid-input sees only model-invocable non-hidden commands', () => {
    const pool = slashCommandPool(
      {
        mode: CompletionMode.SLASH,
        query: '/me',
        start: 6,
        end: 9,
        slashContext: 'mid-input',
      },
      GATING_COMMANDS,
    );
    expect(pool.map((c) => c.name)).toEqual(['memory']);
  });

  it('stacked-skill continuations see only skill commands', () => {
    const pool = slashCommandPool(
      {
        mode: CompletionMode.SLASH,
        query: '/sk',
        start: 9,
        end: 12,
        slashContext: 'stacked-skill',
      },
      GATING_COMMANDS,
    );
    expect(pool.map((c) => c.name)).toEqual(['skill-a']);
  });

  it('line-led commands see the full registry', () => {
    const pool = slashCommandPool(
      { mode: CompletionMode.SLASH, query: '/he', start: 0, end: 3 },
      GATING_COMMANDS,
    );
    expect(pool).toHaveLength(GATING_COMMANDS.length);
  });
});

// 【補足】Enter を押したときに「送信する / 改行する / 何もしない」のどれにするかの判断。
// キャレット直前が `\` なら送信せず改行にする（複数行入力のための操作）。
describe('decideSubmit (`\\`+Enter continuation)', () => {
  it('submits ordinary text', () => {
    expect(decideSubmit('hello', 5)).toEqual({ kind: 'submit', text: 'hello' });
  });

  it('is a no-op for whitespace-only input', () => {
    expect(decideSubmit('   \n ', 5)).toEqual({ kind: 'noop' });
  });

  it('continues the line when the caret sits right after a backslash', () => {
    expect(decideSubmit('ab\\', 3)).toEqual({ kind: 'newline-continuation' });
  });

  it('submits when the backslash is not immediately before the caret', () => {
    expect(decideSubmit('ab\\cd', 5)).toEqual({
      kind: 'submit',
      text: 'ab\\cd',
    });
  });
});

// 【補足】スラッシュコマンド文字列をコマンドの木構造に沿って解析する（ink の useCommandParser の移植）。
// 結果の主なフィールド: commandPathParts（確定したコマンドのパス）、partial（入力途中の語）、
// currentLevel（候補を探す階層のコマンド一覧）、leafCommand（たどり着いた末端コマンド）、
// isArgumentCompletion（引数の補完中か）、argumentString（引数部分の文字列）。
describe('parseSlashCommandQuery (useCommandParser port)', () => {
  it('lists root commands for a bare slash', () => {
    const parsed = parseSlashCommandQuery('/', TEST_COMMANDS);
    expect(parsed.partial).toBe('');
    expect(parsed.currentLevel).toEqual(TEST_COMMANDS);
    expect(parsed.isArgumentCompletion).toBe(false);
  });

  it('keeps the top-level partial for `/he`', () => {
    const parsed = parseSlashCommandQuery('/he', TEST_COMMANDS);
    expect(parsed.commandPathParts).toEqual([]);
    expect(parsed.partial).toBe('he');
    expect(parsed.currentLevel).toEqual(TEST_COMMANDS);
  });

  it('drills into subCommands after `/directory `', () => {
    const parsed = parseSlashCommandQuery('/directory ', TEST_COMMANDS);
    expect(parsed.hasTrailingSpace).toBe(true);
    expect(parsed.commandPathParts).toEqual(['directory']);
    expect(parsed.partial).toBe('');
    expect(parsed.currentLevel?.map((c) => c.name)).toEqual(['add', 'list']);
  });

  it('matches sub-command prefixes (`/directory ad`)', () => {
    const parsed = parseSlashCommandQuery('/directory ad', TEST_COMMANDS);
    expect(parsed.partial).toBe('ad');
    expect(parsed.currentLevel?.map((c) => c.name)).toEqual(['add', 'list']);
  });

  it('resolves aliases while walking (`/dir `)', () => {
    const parsed = parseSlashCommandQuery('/dir ', TEST_COMMANDS);
    expect(parsed.currentLevel?.map((c) => c.name)).toEqual(['add', 'list']);
  });

  // 【補足】`/directory` のように親コマンド名がちょうど入力された時点で、サブコマンド一覧を候補にする
  // （exactMatchAsParent に親が入る）。空白を打たなくてもサブコマンドを選べるようにするため。
  it('treats an exact parent name as the parent level (`/directory`)', () => {
    const parsed = parseSlashCommandQuery('/directory', TEST_COMMANDS);
    expect(parsed.exactMatchAsParent?.name).toBe('directory');
    expect(parsed.partial).toBe('');
    expect(parsed.currentLevel?.map((c) => c.name)).toEqual(['add', 'list']);
  });

  // 【補足】completion 関数を持つコマンド（cd）の後ろに語が続いたら、サブコマンドではなく引数の補完になる。
  it('flags first-word argument completion for `/cd <partial>`', () => {
    const parsed = parseSlashCommandQuery('/cd /tm', TEST_COMMANDS);
    expect(parsed.isArgumentCompletion).toBe(true);
    expect(parsed.leafCommand?.name).toBe('cd');
    expect(parsed.argumentString).toBe('/tm');
    expect(parsed.invocationRaw).toBe('/cd /tm');
  });

  it('flags argument completion after a trailing space (`/cd `)', () => {
    const parsed = parseSlashCommandQuery('/cd ', TEST_COMMANDS);
    expect(parsed.isArgumentCompletion).toBe(true);
    expect(parsed.argumentString).toBe('');
  });

  it('reaches nested sub-command argument completion (`/curator pin `)', () => {
    const parsed = parseSlashCommandQuery('/curator pin ', TEST_COMMANDS);
    expect(parsed.isArgumentCompletion).toBe(true);
    expect(parsed.leafCommand?.name).toBe('pin');
  });

  // 【補足】cd の後に 2 語目（bar）まで来たら引数補完は 1 語目だけが対象なので解析を打ち切り、
  // 候補なし（currentLevel が空、leafCommand が null）になる。
  it('stops resolving past unknown parts (`/cd foo bar`)', () => {
    const parsed = parseSlashCommandQuery('/cd foo bar', TEST_COMMANDS);
    expect(parsed.isArgumentCompletion).toBe(false);
    expect(parsed.leafCommand).toBeNull();
    expect(parsed.currentLevel).toEqual([]);
  });
});

// 【補足】解析結果から同期的にドロップダウン候補（Suggestion）を作る部分のテスト。
describe('subcommandSuggestions / slashSuggestions', () => {
  it('ranks exact matches before prefix matches at the root', () => {
    const suggestions = slashSuggestions('/he', TEST_COMMANDS);
    expect(suggestions.map((s) => s.value)).toEqual(['help', 'heuristic']);
  });

  it('lists sub-commands after the resolved command (`/directory `)', () => {
    const suggestions = slashSuggestions('/directory ', TEST_COMMANDS);
    expect(suggestions.map((s) => s.value)).toEqual(['add', 'list']);
  });

  it('prefix-matches sub-commands (`/directory ad` → add)', () => {
    const suggestions = slashSuggestions('/directory ad', TEST_COMMANDS);
    expect(suggestions.map((s) => s.value)).toEqual(['add']);
  });

  it('hides hidden commands', () => {
    const suggestions = slashSuggestions('/hidden', TEST_COMMANDS);
    expect(suggestions).toEqual([]);
  });

  // 【補足】引数の候補は各コマンドの completion 関数（非同期）で別途取得するので、ここでは空配列でよい。
  it('returns nothing for argument completion (async path owns it)', () => {
    expect(slashSuggestions('/cd /tm', TEST_COMMANDS)).toEqual([]);
  });

  it('exposes subcommandSuggestions for an existing parse result', () => {
    const parsed = parseSlashCommandQuery('/dir ', TEST_COMMANDS);
    expect(subcommandSuggestions(parsed).map((s) => s.value)).toEqual([
      'add',
      'list',
    ]);
  });
});

// 【補足】fzf によるあいまい一致と、最近使ったコマンドを優先する並べ替え（ink の useSlashCompletion の移植）。
// 並び順は「一致の強さ → 正式名を別名より優先 → 最近の利用 → …」の順で比較される（実装側の JSDoc 参照）。
describe('fuzzy + recency ranking (useSlashCompletion port)', () => {
  // 【補足】最近使ったコマンドの記録（name → RecentSlashCommand）を作るヘルパー。
  // usedAt（最終利用時刻）は既定で現在時刻、count（利用回数）は既定で 1。
  function recent(
    entries: Array<[string, Partial<RecentSlashCommand>]>,
  ): ReadonlyMap<string, RecentSlashCommand> {
    return new Map(
      entries.map(([name, entry]) => [
        name,
        { name, usedAt: Date.now(), count: 1, ...entry },
      ]),
    );
  }

  it('matches beyond prefixes (`/mcpser` → mcp-servers)', () => {
    const suggestions = slashSuggestions('/mcpser', [
      cmd({ name: 'mcp-servers' }),
      cmd({ name: 'about' }),
    ]);
    expect(suggestions.map((s) => s.value)).toEqual(['mcp-servers']);
  });

  it('ranks a name match over an alias match (`/re` → resume before clear)', () => {
    const suggestions = slashSuggestions('/re', [
      cmd({ name: 'clear', altNames: ['reset'] }),
      cmd({ name: 'resume' }),
    ]);
    expect(suggestions.map((s) => s.value)).toEqual(['resume', 'clear']);
  });

  // 【補足】一致の強さの順位: 前方一致（services）> 区切り（-）の後の前方一致（mcp-servers）> あいまい一致（answers）。
  it('ranks prefix > segment-prefix > fuzzy (`/ser`)', () => {
    const suggestions = slashSuggestions('/ser', [
      cmd({ name: 'answers' }),
      cmd({ name: 'mcp-servers' }),
      cmd({ name: 'services' }),
    ]);
    expect(suggestions.map((s) => s.value)).toEqual([
      'services',
      'mcp-servers',
      'answers',
    ]);
  });

  // 【補足】別名でヒットしたときは value は正式名のまま、matchedAlias にどの別名で一致したかを入れる
  // （ドロップダウンで「reset → clear」のように表示するため）。
  it('carries the matched alias on alias hits (`/reset`)', () => {
    const suggestions = slashSuggestions('/reset', [
      cmd({ name: 'clear', altNames: ['reset'] }),
    ]);
    expect(suggestions[0]?.value).toBe('clear');
    expect(suggestions[0]?.matchedAlias).toBe('reset');
  });

  it('boosts recent commands for non-empty queries', () => {
    const suggestions = slashSuggestions(
      '/m',
      [cmd({ name: 'model' }), cmd({ name: 'memory' })],
      recent([['memory', {}]]),
    );
    expect(suggestions.map((s) => s.value)).toEqual(['memory', 'model']);
  });

  it('lists recently used commands first for an empty query', () => {
    const suggestions = slashSuggestions(
      '/',
      TEST_COMMANDS,
      recent([['heuristic', {}]]),
    );
    expect(suggestions[0]?.value).toBe('heuristic');
  });

  it('weights repeat use above a single recent use', () => {
    const suggestions = slashSuggestions(
      '/',
      [cmd({ name: 'alpha' }), cmd({ name: 'beta' })],
      recent([
        ['alpha', { count: 1 }],
        ['beta', { count: 3 }],
      ]),
    );
    expect(suggestions.map((s) => s.value)).toEqual(['beta', 'alpha']);
  });

  // 【補足】20 分前に使ったものより直前に使ったものが上に来る = 最近の利用のスコアは時間とともに減衰する。
  it('decays recency over time', () => {
    const suggestions = slashSuggestions(
      '/',
      [cmd({ name: 'alpha' }), cmd({ name: 'beta' })],
      recent([
        ['alpha', { usedAt: Date.now() }],
        ['beta', { usedAt: Date.now() - 20 * 60 * 1000 }],
      ]),
    );
    expect(suggestions.map((s) => s.value)).toEqual(['alpha', 'beta']);
  });
});

// 【補足】候補を確定したときに、入力文字列のどの範囲（start〜end、コードポイント単位）を置き換えるかの計算
// （ink の useCompletionPositions の移植）。start==end のときは置換ではなく挿入になる。
describe('slashCompletionPositions (useCompletionPositions port)', () => {
  function positions(query: string): { start: number; end: number } {
    return slashCompletionPositions(
      query,
      parseSlashCommandQuery(query, TEST_COMMANDS),
    );
  }

  it('replaces the partial for a top-level query (`/he`)', () => {
    expect(positions('/he')).toEqual({ start: 1, end: 3 });
  });

  it('replaces the sub-command partial (`/directory ad`)', () => {
    expect(positions('/directory ad')).toEqual({ start: 11, end: 13 });
  });

  it('inserts at the end after a trailing space (`/directory `)', () => {
    expect(positions('/directory ')).toEqual({ start: 11, end: 11 });
  });

  it('inserts at the end for an exact parent (`/directory`)', () => {
    expect(positions('/directory')).toEqual({ start: 10, end: 10 });
  });

  it('starts an argument after the command path (`/cd /tm`)', () => {
    expect(positions('/cd /tm')).toEqual({ start: 4, end: 7 });
  });

  it('replaces everything after a bare slash', () => {
    expect(positions('/')).toEqual({ start: 1, end: 1 });
  });
});

// 【補足】入力がそのまま実行できるコマンドと完全一致しているかの判定（ink の usePerfectMatch の移植）。
// 完全一致なら Enter で候補を確定するのではなく、そのまま送信できる。
describe('isPerfectSlashMatch (usePerfectMatch port)', () => {
  function perfect(query: string): boolean {
    return isPerfectSlashMatch(parseSlashCommandQuery(query, TEST_COMMANDS));
  }

  it('is false while the name is still partial (`/he`)', () => {
    expect(perfect('/he')).toBe(false);
  });

  it('is true for an exact runnable command (`/help`)', () => {
    expect(perfect('/help')).toBe(true);
  });

  it('is true for an exact altName (`/?`)', () => {
    expect(perfect('/?')).toBe(true);
  });

  it('is false once arguments start (`/help `)', () => {
    expect(perfect('/help ')).toBe(false);
  });

  it('is true for an exact nested command (`/directory add`)', () => {
    expect(perfect('/directory add')).toBe(true);
  });

  // 【補足】action を持たない親コマンドは単体で実行できないので、名前が一致しても完全一致扱いにしない。
  it('is false for a parent without an action (`/curator`)', () => {
    expect(perfect('/curator')).toBe(false);
  });
});

// 【補足】Enter キーの処理が実際に参照する判定。描画結果から作られる補完状態は 1 描画分遅れるため、
// キーイベントの時点のバッファから補完対象を検出し直して判定する（実装側の JSDoc 参照）。
describe('isPerfectMatchForTarget (the live verdict Enter reads)', () => {
  // Single-line ASCII fixtures, so the display column is the code-point index.
  // 1 行の ASCII だけのフィクスチャなので、表示上の列とコードポイントの位置は一致する。
  function perfect(
    text: string,
    commands: readonly SlashCommand[] = TEST_COMMANDS,
  ): boolean {
    const target = detectCompletionTarget(
      [text],
      0,
      text.length,
      text,
      text.length,
      commands,
    );
    return target !== null && isPerfectMatchForTarget(target, commands);
  }

  it('is true for a line-led exact command (`/help`)', () => {
    expect(perfect('/help')).toBe(true);
  });

  it('is false while the name is still partial (`/he`)', () => {
    expect(perfect('/he')).toBe(false);
  });

  it('is false for a non-slash target, whatever the buffer says', () => {
    // The mention deliberately names a runnable command: only the mode guard
    // keeps an `@` target from being judged as a slash perfect match.
    // この `@` の後の語はあえて実行可能なコマンド名にしてある。`@` の補完対象がスラッシュの完全一致と
    // 判定されないのは、モード（mode）のチェックがあるからだけ、ということを確かめるため。
    expect(perfect('see @help')).toBe(false);
  });

  it('answers from the target pool, not the whole registry', () => {
    // `review` is runnable but not model-invocable, so the mid-input pool
    // excludes it while the line-led registry still sees it.
    // `review` は実行可能だが model-invocable ではないので、入力途中の候補群からは除外される一方、
    // 行頭のコマンドとしては全コマンドが対象なので見える。
    expect(perfect('hello /review', GATING_COMMANDS)).toBe(false);
    expect(perfect('/review', GATING_COMMANDS)).toBe(true);
  });
});

// 【補足】コマンドの completion 関数が返す値（文字列またはオブジェクト）を、ドロップダウン用の
// Suggestion に変換する。value が空のものは選んでも意味がないので捨てる。
describe('commandCompletionItemsToSuggestions', () => {
  it('maps strings and items, dropping value-less entries', () => {
    const suggestions = commandCompletionItemsToSuggestions([
      'plain',
      { value: 'rich', label: 'Rich', description: 'd' },
      { value: '', label: 'dropped' },
      { value: 'dir/', isDirectory: true },
    ]);
    expect(suggestions).toEqual([
      { label: 'plain', value: 'plain' },
      { label: 'Rich', value: 'rich', description: 'd' },
      { label: 'dir/', value: 'dir/', isDirectory: true },
    ]);
  });
});

// 【補足】選んだ候補を入力行に反映した結果（新しい行・カーソル位置・即送信するか）を計算する。
// 第 5 引数の範囲は slashCompletionPositions の結果で、ここで指定された部分だけが置き換わる。
describe('applyCompletion', () => {
  const slashTarget = {
    mode: CompletionMode.SLASH,
    query: '',
    start: 0,
    end: 0,
  };

  it('replaces a top-level partial keeping the leading slash', () => {
    const applied = applyCompletion(
      '/he',
      { ...slashTarget, query: '/he', start: 0, end: 3 },
      { label: 'help', value: 'help' },
      false,
      { start: 1, end: 3 },
    );
    expect(applied.line).toBe('/help ');
    expect(applied.cursorCol).toBe(6);
    expect(applied.submitNow).toBeUndefined();
  });

  it('inserts a sub-command after the resolved path', () => {
    const applied = applyCompletion(
      '/directory ad',
      { ...slashTarget, query: '/directory ad', start: 0, end: 13 },
      { label: 'add', value: 'add' },
      false,
      { start: 11, end: 13 },
    );
    expect(applied.line).toBe('/directory add ');
    expect(applied.cursorCol).toBe(15);
  });

  it('inserts an argument completion without clobbering the command', () => {
    const applied = applyCompletion(
      '/cd /tm',
      { ...slashTarget, query: '/cd /tm', start: 0, end: 7 },
      { label: '/tmp/', value: '/tmp/', isDirectory: true },
      false,
      { start: 4, end: 7 },
    );
    // Directories keep the caret adjacent (no trailing space) for drill-in.
    // ディレクトリの場合は、さらに下の階層へ進めるよう、キャレットを直後に置いたまま（末尾に空白を付けない）にする。
    expect(applied.line).toBe('/cd /tmp/');
    expect(applied.cursorCol).toBe(9);
  });

  it('appends a trailing space unless one already follows', () => {
    const applied = applyCompletion(
      '/he x',
      { ...slashTarget, query: '/he', start: 0, end: 3 },
      { label: 'help', value: 'help' },
      false,
      { start: 1, end: 3 },
    );
    expect(applied.line).toBe('/help x');
  });

  // 【補足】submitOnAccept の候補を Enter で確定した（第 4 引数 true）ときは、submitNow に送信する文字列が入る。
  it('submits on Enter-accept for submitOnAccept suggestions', () => {
    const applied = applyCompletion(
      '/skil',
      { ...slashTarget, query: '/skil', start: 0, end: 5 },
      { label: 'skills', value: 'skills', submitOnAccept: true },
      true,
      { start: 1, end: 5 },
    );
    expect(applied.submitNow).toBe('/skills');
  });

  // 【補足】範囲（第 5 引数）を渡さない古い呼び出し方でも、先頭の `/` を補って正しい行になる（後方互換）。
  it('keeps the legacy slash behavior without a range (adds the slash)', () => {
    const applied = applyCompletion(
      '/he',
      { ...slashTarget, query: '/he', start: 0, end: 3 },
      { label: 'help', value: 'help' },
      false,
    );
    expect(applied.line).toBe('/help ');
  });

  it('leaves AT completions untouched by slash handling', () => {
    const applied = applyCompletion(
      '@src/ind',
      { mode: CompletionMode.AT, query: 'src/ind', start: 1, end: 8 },
      { label: 'src/index.ts', value: 'src/index.ts' },
      false,
    );
    expect(applied.line).toBe('@src/index.ts ');
  });
});

// 【補足】大きな貼り付けを `[Pasted Content N chars]` に折りたたむ仕組みのテスト。
// しきい値は 1000 文字超または 10 行超。長文を入力欄にそのまま出すと表示が崩れ・重くなるため折りたたみ、
// 送信時に expandPendingPastePlaceholders で元の全文に戻す。
describe('large-paste collapsing', () => {
  it('normalizes CRLF and CR onto LF', () => {
    expect(normalizePastedText('a\r\nb\rc')).toBe('a\nb\nc');
  });

  it('collapses pastes over the char threshold', () => {
    const paste = 'x'.repeat(LARGE_PASTE_CHAR_THRESHOLD + 1);
    expect(isLargePaste(paste)).toBe(true);
    expect(isLargePaste('x'.repeat(LARGE_PASTE_CHAR_THRESHOLD))).toBe(false);
  });

  it('collapses pastes over the line threshold', () => {
    // 【補足】"l" を 11 個並べて改行で join すると 11 行になる（しきい値 10 行を超える）。
    const lines = 'l'.repeat(LARGE_PASTE_LINE_THRESHOLD + 1);
    expect(isLargePaste(lines.split('').join('\n'))).toBe(true);
    const under = 'l'.repeat(LARGE_PASTE_LINE_THRESHOLD);
    expect(isLargePaste(under.split('').join('\n'))).toBe(false);
  });

  it('counts Unicode characters, not UTF-16 units', () => {
    const emoji = '😀'.repeat(501); // 501 code points, 1002 UTF-16 units （501 コードポイント、UTF-16 では 1002 単位。しきい値 1000 は UTF-16 長ではなく文字数で判定する）
    expect(isLargePaste(emoji)).toBe(false);
  });

  // 【補足】番号の割り当て・同サイズ時の区別（#2）・解放後の再利用を順に確かめる。
  // active は「文字数 → 使用中の番号の集合」で、nextLargePastePlaceholder がその場で書き換える。
  it('allocates, disambiguates and frees placeholder ids', () => {
    const active = new Map<number, Set<number>>();
    expect(nextLargePastePlaceholder(42, active)).toBe(
      '[Pasted Content 42 chars]',
    );
    expect(nextLargePastePlaceholder(42, active)).toBe(
      '[Pasted Content 42 chars] #2',
    );
    expect(nextLargePastePlaceholder(7, active)).toBe(
      '[Pasted Content 7 chars]',
    );
    // Freeing #1 lets the next same-size paste reuse it.
    // #1 を解放すると、次に同じサイズを貼り付けたときにその番号が再利用される。
    freePastePlaceholderId(active, 42, 1);
    expect(nextLargePastePlaceholder(42, active)).toBe(
      '[Pasted Content 42 chars]',
    );
  });

  it('parses placeholders back into char count and id', () => {
    expect(parsePastePlaceholder('[Pasted Content 42 chars]')).toEqual({
      charCount: 42,
      id: 1,
    });
    expect(parsePastePlaceholder('[Pasted Content 42 chars] #3')).toEqual({
      charCount: 42,
      id: 3,
    });
    expect(parsePastePlaceholder('not a placeholder')).toBeNull();
  });

  it('formats placeholders like ink', () => {
    expect(largePastePlaceholder(1000, 1)).toBe('[Pasted Content 1000 chars]');
    expect(largePastePlaceholder(1000, 2)).toBe(
      '[Pasted Content 1000 chars] #2',
    );
  });

  // 【補足】pending は「プレースホルダー → 元の全文」の Map。送信時に置換されて全文に戻る。
  it('expands placeholders on submit', () => {
    const pending = new Map<string, string>([
      ['[Pasted Content 1200 chars]', 'line1\nline2'],
    ]);
    expect(
      expandPendingPastePlaceholders(
        'before [Pasted Content 1200 chars] after',
        pending,
      ),
    ).toBe('before line1\nline2 after');
  });

  it('leaves text untouched when nothing is pending', () => {
    expect(expandPendingPastePlaceholders('plain', new Map())).toBe('plain');
  });
});

// 【補足】解析結果オブジェクトの形が想定どおりであることを確かめる不変条件のテスト。
describe('parse result invariants', () => {
  it('handles a null query as the root listing', () => {
    const parsed = parseSlashCommandQuery(null, TEST_COMMANDS);
    expect(parsed.currentLevel).toEqual(TEST_COMMANDS);
    expect(parsed.partial).toBe('');
  });

  it('accepts queries without a leading slash', () => {
    const parsed = parseSlashCommandQuery('he', TEST_COMMANDS);
    expect(parsed.partial).toBe('he');
  });

  // 【補足】CommandParseResult のキー一覧を固定で比較する。フィールドを追加・削除したらここが失敗するので、
  // 利用側（input-prompt.tsx など）の対応漏れに気づける。
  it('keeps the interface exhaustive for future fields', () => {
    const parsed: CommandParseResult = parseSlashCommandQuery(
      '/x',
      TEST_COMMANDS,
    );
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'argumentString',
        'commandPathParts',
        'currentLevel',
        'exactMatchAsParent',
        'hasTrailingSpace',
        'invocationRaw',
        'isArgumentCompletion',
        'leafCommand',
        'partial',
      ].sort(),
    );
  });
});

// 【補足】ドロップダウンの描画が依存する Suggestion のフィールドが、確実に設定されることを確かめる。
describe('suggestion shape stability', () => {
  it('carries argument hints and descriptions for dropdown rendering', () => {
    const withHint = cmd({ name: 'cd2', argumentHint: '<path>' });
    const suggestions: Suggestion[] = slashSuggestions('/cd2', [withHint]);
    expect(suggestions[0]?.argumentHint).toBe('<path>');
    expect(suggestions[0]?.description).toBe('cd2 description');
  });

  it('carries the command source badge the dropdown column is measured against', () => {
    const byValue = new Map(
      slashSuggestions('/m', [
        cmd({ name: 'mcp-list', source: 'mcp-prompt' }),
        cmd({ name: 'model', source: 'builtin-command' }),
        cmd({ name: 'memory' }),
      ]).map((s) => [s.value, s.sourceBadge]),
    );
    expect(byValue.get('mcp-list')).toBe('[MCP]');
    // A built-in has no badge; leave it undefined rather than an empty string,
    // which would still widen the label column by a trailing space.
    // 組み込みコマンドにはバッジが無い。空文字ではなく undefined のままにする。空文字だと、
    // 末尾の空白 1 つ分だけラベル列の幅が広がってしまうため。
    expect(byValue.get('model')).toBeUndefined();
    expect(byValue.get('memory')).toBeUndefined();
  });
});

// 【補足】表示幅（端末のセル数）とコードポイント位置の相互変換（R2-1）。CJK（漢字など）や絵文字は
// 1 文字で 2 セルを使うので、端末上のカーソル列と文字列上の位置が一致しない。これがずれると
// 日本語・中国語を入力したときにカーソルや補完位置がおかしくなる。
describe('display-width ↔ code-point cursor conversion (R2-1)', () => {
  it('converts display columns on a CJK line to code-point indices', () => {
    const line = '你好abc';
    // 你 and 好 are 2 cells each; a/b/c are 1 each.
    // 你 と 好 はそれぞれ 2 セル、a / b / c はそれぞれ 1 セル。
    expect(displayColToCodePointIndex(line, 0)).toBe(0);
    expect(displayColToCodePointIndex(line, 2)).toBe(1); // after 你 （你 の後）
    expect(displayColToCodePointIndex(line, 4)).toBe(2); // after 好 （好 の後）
    expect(displayColToCodePointIndex(line, 5)).toBe(3); // after a （a の後）
    expect(displayColToCodePointIndex(line, 7)).toBe(5); // end （末尾）
    expect(displayColToCodePointIndex(line, 99)).toBe(5); // clamped （範囲外は末尾に丸める）
  });

  it('converts code-point indices back to display columns', () => {
    const line = '你好abc';
    expect(codePointIndexToDisplayCol(line, 1)).toBe(2);
    expect(codePointIndexToDisplayCol(line, 2)).toBe(4);
    expect(codePointIndexToDisplayCol(line, 5)).toBe(7);
  });

  // 【補足】往復変換（コードポイント → 表示列 → コードポイント）で元に戻ること。1 セル・2 セル・
  // 結合しない記号（é）・絵文字が混ざった行で確かめる。
  it('round-trips columns through both converters', () => {
    const line = 'aé你😀z';
    for (let i = 0; i <= 5; i++) {
      expect(
        displayColToCodePointIndex(line, codePointIndexToDisplayCol(line, i)),
      ).toBe(i);
    }
  });

  it('converts global offsets across lines, weighing newlines as 1', () => {
    const text = '你\nb';
    // Cell offsets: 0 before 你, 2 after 你, 3 after the newline, 4 at end.
    // セル単位のオフセット: 你 の前が 0、你 の後が 2、改行の後が 3、末尾が 4。
    expect(displayOffsetToCodePointIndex(text, 0)).toBe(0);
    expect(displayOffsetToCodePointIndex(text, 2)).toBe(1);
    expect(displayOffsetToCodePointIndex(text, 3)).toBe(2);
    expect(displayOffsetToCodePointIndex(text, 4)).toBe(3);
    expect(codePointIndexToDisplayOffset(text, 1)).toBe(2);
    expect(codePointIndexToDisplayOffset(text, 2)).toBe(3);
    expect(codePointIndexToDisplayOffset(text, 3)).toBe(4);
  });

  // 【補足】ASCII のみなら表示オフセットとコードポイント位置は同じ（変換が何もしない）こと。
  it('keeps ASCII text transparent (offset == code-point index)', () => {
    const text = 'abc\ndef';
    for (let i = 0; i <= text.length; i++) {
      expect(displayOffsetToCodePointIndex(text, i)).toBe(i);
      expect(codePointIndexToDisplayOffset(text, i)).toBe(i);
    }
  });
});

// 【補足】`@` 補完の候補をカテゴリ（file / session / mcp / extension）ごとのタブに分けて表示する規則（#143）。
describe('@ completion category rules (#143)', () => {
  // 【補足】テスト用の Suggestion を作るヘルパー。category を省略すると「ファイル」扱いになる。
  // `as Suggestion` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
  const row = (value: string, category?: Suggestion['category']): Suggestion =>
    ({ value, label: value, category }) as Suggestion;

  it('derives tabs in ink CATEGORY_ORDER, not in arrival order', () => {
    const tabs = atCategoryTabs([
      row('session:a', 'session'),
      row('ext', 'extension'),
      row('file.txt'),
      row('@server:uri', 'mcp'),
    ]);
    expect(tabs).toEqual(['all', 'file', 'session', 'mcp', 'extension']);
  });

  // 【補足】カテゴリが 1 種類しかなければ 'all' だけになり、画面側はそれを見てタブのバーを出さない。
  it('yields no tabs for a single category, which is what hides the bar', () => {
    expect(atCategoryTabs([row('a.txt'), row('b.txt')])).toEqual(['all']);
    expect(atCategoryTabs([])).toEqual(['all']);
  });

  it('counts a category-less row as a file', () => {
    expect(atCategoryTabs([row('a.txt'), row('session:a', 'session')])).toEqual(
      ['all', 'file', 'session'],
    );
    expect(
      filterByCategory([row('a.txt'), row('s', 'session')], 'file'),
    ).toEqual([row('a.txt')]);
  });

  it('filters to the active tab and passes everything through on all', () => {
    const rows = [row('a.txt'), row('session:a', 'session')];
    expect(filterByCategory(rows, 'all')).toEqual(rows);
    expect(filterByCategory(rows, 'session')).toEqual([
      row('session:a', 'session'),
    ]);
    expect(filterByCategory(rows, 'mcp')).toEqual([]);
  });

  // 【補足】Tab / Shift+Tab でのタブ移動。端まで行ったら反対側に回り込む（wrap）。
  it('steps tabs with wrap in both directions', () => {
    const tabs = ['all', 'file', 'session'] as const;
    expect(nextCategory(tabs, 'all', 1)).toBe('file');
    expect(nextCategory(tabs, 'session', 1)).toBe('all');
    expect(nextCategory(tabs, 'all', -1)).toBe('session');
    expect(nextCategory(tabs, 'file', -1)).toBe('all');
  });

  // 【補足】結果が変わって今のタブ（session）が無くなった場合は、どちらに動かしても 'all' に戻る。
  it('falls back to all when the active tab left the result set', () => {
    const tabs = ['all', 'file'] as const;
    expect(nextCategory(tabs, 'session', 1)).toBe('all');
    expect(nextCategory(tabs, 'session', -1)).toBe('all');
  });
});
