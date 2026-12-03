/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

// 【補足】このファイルの役割: スラッシュコマンド補完フック useSlashCompletion（./useSlashCompletion.ts）の
// 「候補の並び順」を、モックをほぼ使わずに統合的に検証するテスト。
// - 入力欄に `/mo` などと打ったときに出る候補の順位付けルール（completionPriority、
//   コマンド名一致とエイリアス一致の優先関係、最近使ったコマンドのスコア）を確認する。
// - 補完フックは結果を setSuggestions などのコールバックで呼び出し側に返す設計なので、
//   下のテスト用ハーネスで useState に受けて、renderHook の戻り値から読めるようにしている。
// - 実際の呼び出し元は ./useCommandCompletion.tsx（入力欄の補完全体を束ねるフック）。

import { describe, it, expect } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { useSlashCompletion } from './useSlashCompletion.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

// 【補足】テスト用のコマンド定義型。Omit<SlashCommand, 'kind'> で kind を除いた型に、
// 省略可能な kind と completionPriority（補完時の優先度。大きいほど上位）を足している。
type TestSlashCommand = Omit<SlashCommand, 'kind'> & {
  kind?: CommandKind;
  completionPriority?: number;
};

// 【補足】kind を省略したら BUILT_IN（組み込みコマンド）を既定値にしてコマンドを作る。
function createTestCommand(command: TestSlashCommand): SlashCommand {
  return {
    kind: CommandKind.BUILT_IN,
    ...command,
  } as SlashCommand;
}

// 【補足】useSlashCompletion を呼ぶためのテスト用ハーネス（それ自体もフック）。
// フックが更新する候補・読み込み中フラグ・完全一致フラグを useState で保持し、まとめて返す。
function useTestHarnessForSlashCompletion(
  enabled: boolean,
  query: string | null,
  slashCommands: readonly SlashCommand[],
  commandContext: CommandContext,
  recentCommands?: ReadonlyMap<
    string,
    { name: string; usedAt: number; count: number }
  >,
) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [isPerfectMatch, setIsPerfectMatch] = useState(false);

  const { completionStart, completionEnd } = useSlashCompletion({
    enabled,
    query,
    slashCommands,
    commandContext,
    recentCommands,
    setSuggestions,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
  });

  return {
    suggestions,
    isLoadingSuggestions,
    isPerfectMatch,
    completionStart,
    completionEnd,
  };
}

describe('useSlashCompletion integration', () => {
  const mockCommandContext = {} as CommandContext;

  // 【補足】`/mo` に対して model（前方一致・優先度 100）が先頭、approval-mode（あいまい一致）が次。
  // 優先度の高いコマンドが、より弱い一致より上に来ることを確認する。
  it('prefers higher completionPriority over weaker fuzzy matches', async () => {
    const slashCommands = [
      createTestCommand({
        name: 'approval-mode',
        description: 'View or change the approval mode for tool usage',
      }),
      createTestCommand({
        name: 'model',
        description: 'Switch the model for this session',
        completionPriority: 100,
      }),
      createTestCommand({
        name: 'memory',
        description: 'Manage memory',
      }),
    ];

    const { result } = renderHook(() =>
      useTestHarnessForSlashCompletion(
        true,
        '/mo',
        slashCommands,
        mockCommandContext,
      ),
    );

    await waitFor(() => {
      expect(result.current.suggestions.length).toBeGreaterThan(1);
    });

    expect(result.current.suggestions[0]?.value).toBe('model');
    expect(result.current.suggestions[1]?.value).toBe('approval-mode');
  });

  // 【補足】`/m` では memory と model がどちらも前方一致（同じ強さ）。その場合は
  // completionPriority の大きい model が先に来ることを確認する。
  it('prefers higher completionPriority for same-strength prefix matches', async () => {
    const slashCommands = [
      createTestCommand({
        name: 'memory',
        description: 'Manage memory',
      }),
      createTestCommand({
        name: 'model',
        description: 'Switch the model for this session',
        completionPriority: 100,
      }),
    ];

    const { result } = renderHook(() =>
      useTestHarnessForSlashCompletion(
        true,
        '/m',
        slashCommands,
        mockCommandContext,
      ),
    );

    await waitFor(() => {
      expect(result.current.suggestions.length).toBeGreaterThan(1);
    });

    expect(result.current.suggestions[0]?.value).toBe('model');
    expect(result.current.suggestions[1]?.value).toBe('memory');
  });

  it('prefers command name match over alias match for same-strength prefixes', async () => {
    // Real-world conflict: /re matches `resume` (name) and `reset` (alias of clear).
    // Without the name-vs-alias sort dimension, fzf gives the shorter `reset` a higher
    // score, so `clear` would appear first. The fix ensures `resume` (name match)
    // always ranks above any alias match at the same strength level.
    // 実際に起きた衝突: /re は `resume`（コマンド名）と `reset`（clear のエイリアス）の両方に一致する。
    // 「名前一致かエイリアス一致か」という並べ替えの観点が無いと、fzf（あいまい検索ライブラリ）は
    // 短い `reset` に高いスコアを付けるので `clear` が先に表示されてしまう。修正により、同じ一致の強さなら
    // `resume`（名前一致）が常にエイリアス一致より上に来る。
    const slashCommands = [
      createTestCommand({
        name: 'clear',
        altNames: ['reset', 'new'],
        description: 'Clear conversation history',
      }),
      createTestCommand({
        name: 'resume',
        altNames: ['continue'],
        description: 'Resume a previous session',
      }),
      createTestCommand({
        name: 'recap',
        description: 'Show session recap',
      }),
    ];

    const { result } = renderHook(() =>
      useTestHarnessForSlashCompletion(
        true,
        '/re',
        slashCommands,
        mockCommandContext,
      ),
    );

    await waitFor(() => {
      expect(result.current.suggestions.length).toBeGreaterThan(1);
    });

    // resume and recap are name matches; reset is an alias match.
    // Name matches must come before alias matches regardless of fzf score.
    // resume と recap は名前一致、reset はエイリアス一致。
    // fzf のスコアに関係なく、名前一致はエイリアス一致より前に来なければならない。
    // 【補足】候補の value はエイリアスではなく本体のコマンド名（clear）になる。
    const names = result.current.suggestions.map((s) => s.value);
    const resumeIndex = names.indexOf('resume');
    const recapIndex = names.indexOf('recap');
    const clearIndex = names.indexOf('clear');
    expect(resumeIndex).toBeGreaterThanOrEqual(0);
    expect(recapIndex).toBeGreaterThanOrEqual(0);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(resumeIndex).toBeLessThan(clearIndex);
    expect(recapIndex).toBeLessThan(clearIndex);
  });

  it('prefers command name match over alias match even when alias has recentScore', async () => {
    // Regression test: recentScore should not shadow nameVsAlias dimension.
    // Real-world conflict: /re matches `resume` (name) and `reset` (alias of clear).
    // Even if `clear` was used recently (giving it a recentScore > 0), `resume`
    // (name match) should still rank first because name-vs-alias is checked before
    // recentScore in the sort chain.
    // 回帰テスト: recentScore（最近使った度合い）が「名前一致かエイリアス一致か」の観点を覆い隠してはならない。
    // 実際に起きた衝突: /re は `resume`（コマンド名）と `reset`（clear のエイリアス）の両方に一致する。
    // `clear` を最近使っていて recentScore > 0 だったとしても、並べ替えの比較順で名前一致の判定が
    // recentScore より先に行われるので、`resume`（名前一致）が先頭に来るべきである。
    const now = Date.now();
    const slashCommands = [
      createTestCommand({
        name: 'clear',
        altNames: ['reset', 'new'],
        description: 'Clear conversation history',
      }),
      createTestCommand({
        name: 'resume',
        altNames: ['continue'],
        description: 'Resume a previous session',
      }),
    ];

    // Give `clear` a recentScore to simulate it was used recently
    // `clear` を最近使ったことにして recentScore を与える
    const recentCommands = new Map([
      ['clear', { name: 'clear', usedAt: now, count: 1 }],
    ]);

    const { result } = renderHook(() =>
      useTestHarnessForSlashCompletion(
        true,
        '/re',
        slashCommands,
        mockCommandContext,
        recentCommands,
      ),
    );

    await waitFor(() => {
      expect(result.current.suggestions.length).toBeGreaterThan(1);
    });

    // resume is a name match; reset is an alias match.
    // Even with recentScore boosting `clear`, name match must win.
    // resume は名前一致、reset はエイリアス一致。recentScore が `clear` を押し上げても、
    // 名前一致が勝たなければならない。
    const names = result.current.suggestions.map((s) => s.value);
    const resumeIndex = names.indexOf('resume');
    const clearIndex = names.indexOf('clear');
    expect(resumeIndex).toBeGreaterThanOrEqual(0);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(resumeIndex).toBeLessThan(clearIndex);
  });
});
