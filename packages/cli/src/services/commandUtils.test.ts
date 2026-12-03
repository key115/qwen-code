/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commandUtils.ts の単体テスト。
// - getEffectiveSupportedModes(): コマンドが使える実行モード（interactive / non_interactive / acp）の決定。
//   supportedModes の明示宣言が最優先で、未宣言なら CommandKind で既定値を決める。
// - filterCommandsForMode(): モード別の絞り込み。CommandService.getCommandsForMode() や
//   nonInteractiveCliCommands.ts（非対話モード・ACP で使えるコマンドの判定）から使われる。
// - commandRestrictionNames(): 設定 slashCommands.disabled（無効化リスト）と照合する名前一覧の生成。
//   CommandService.create() と nonInteractiveCliCommands.ts が使う。
// 純粋関数のテストなのでモックは使わない。

import { describe, it, expect } from 'vitest';
import {
  commandRestrictionNames,
  getEffectiveSupportedModes,
  filterCommandsForMode,
} from './commandUtils.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

/** Minimal SlashCommand factory for tests （テスト用の最小限の SlashCommand ファクトリー） */
// 【補足】既定は組み込みコマンド（BUILT_IN）。`Partial<T>` は全プロパティを省略可能にした型で、
// テストごとに必要な項目だけを上書きする。
function makeCmd(overrides: Partial<SlashCommand>): SlashCommand {
  return {
    name: 'test',
    description: 'test command',
    kind: CommandKind.BUILT_IN,
    ...overrides,
  };
}

// 【補足】getEffectiveSupportedModes: 明示宣言（空配列も含めてそのまま返す）と、未宣言時の
// CommandKind ごとのフォールバック（BUILT_IN は対話のみ、FILE/SKILL/MCP_PROMPT は全モード）を確認する。
describe('getEffectiveSupportedModes', () => {
  // ── Explicit supportedModes ────────────────────────────────────────────
  // （訳）── supportedModes を明示した場合 ──
  it('uses explicit supportedModes when declared', () => {
    const cmd = makeCmd({ supportedModes: ['interactive'] });
    expect(getEffectiveSupportedModes(cmd)).toEqual(['interactive']);
  });

  it('supportedModes can declare all modes', () => {
    const cmd = makeCmd({
      supportedModes: ['interactive', 'non_interactive', 'acp'],
    });
    expect(getEffectiveSupportedModes(cmd)).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // 【補足】空配列は「未宣言」ではなく「どのモードでも使えない」という明示宣言として扱われる
  // （実装は `!== undefined` で判定するため、空配列でもフォールバックしない）。
  it('explicit empty supportedModes returns empty array', () => {
    const cmd = makeCmd({ supportedModes: [] });
    expect(getEffectiveSupportedModes(cmd)).toEqual([]);
  });

  // ── CommandKind fallback (no supportedModes) ───────────────────────────
  // （訳）── CommandKind によるフォールバック（supportedModes なし）──
  it('CommandKind.BUILT_IN without supportedModes falls back to interactive only', () => {
    const cmd = makeCmd({ kind: CommandKind.BUILT_IN });
    expect(getEffectiveSupportedModes(cmd)).toEqual(['interactive']);
  });

  it('CommandKind.FILE without supportedModes falls back to all modes', () => {
    const cmd = makeCmd({ kind: CommandKind.FILE });
    expect(getEffectiveSupportedModes(cmd)).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  it('CommandKind.SKILL without supportedModes falls back to all modes', () => {
    const cmd = makeCmd({ kind: CommandKind.SKILL });
    expect(getEffectiveSupportedModes(cmd)).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // 【補足】【推測】以前は MCP プロンプトのコマンドが非対話モードで使えなかった不具合があり、
  // その修正（全モードへフォールバック）の回帰テスト。
  it('CommandKind.MCP_PROMPT without supportedModes falls back to all modes (fixes original bug)', () => {
    const cmd = makeCmd({ kind: CommandKind.MCP_PROMPT });
    expect(getEffectiveSupportedModes(cmd)).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });
});

// 【補足】filterCommandsForMode: 対話専用の 'model' 以外は全モード対応、という 5 コマンドの一覧を使い、
// モードごとに残るコマンドと元の順序が保たれることを確認する。hidden（非表示）フラグはこの関数では
// 見ない（除外は呼び出し側 CommandService.getCommandsForMode の責務）ことも検証する。
describe('filterCommandsForMode', () => {
  const commands: SlashCommand[] = [
    makeCmd({
      name: 'init',
      supportedModes: ['interactive', 'non_interactive', 'acp'],
    }),
    makeCmd({
      name: 'model',
      supportedModes: ['interactive'],
    }),
    makeCmd({
      name: 'review',
      kind: CommandKind.SKILL,
      supportedModes: ['interactive', 'non_interactive', 'acp'],
    }),
    makeCmd({
      name: 'gh-prompt',
      kind: CommandKind.MCP_PROMPT,
      supportedModes: ['interactive', 'non_interactive', 'acp'],
    }),
    makeCmd({
      name: 'my-script',
      kind: CommandKind.FILE,
      supportedModes: ['interactive', 'non_interactive', 'acp'],
    }),
  ];

  it('interactive mode includes all commands', () => {
    const result = filterCommandsForMode(commands, 'interactive');
    expect(result.map((c) => c.name)).toEqual([
      'init',
      'model',
      'review',
      'gh-prompt',
      'my-script',
    ]);
  });

  it('non_interactive mode excludes interactive-only commands', () => {
    const result = filterCommandsForMode(commands, 'non_interactive');
    expect(result.map((c) => c.name)).toEqual([
      'init',
      'review',
      'gh-prompt',
      'my-script',
    ]);
  });

  it('acp mode excludes interactive-only commands', () => {
    const result = filterCommandsForMode(commands, 'acp');
    expect(result.map((c) => c.name)).toEqual([
      'init',
      'review',
      'gh-prompt',
      'my-script',
    ]);
  });

  it('non_interactive includes MCP_PROMPT commands (bug fix)', () => {
    const result = filterCommandsForMode(commands, 'non_interactive');
    expect(result.some((c) => c.name === 'gh-prompt')).toBe(true);
  });

  it('does not filter hidden commands (hidden filtering is caller responsibility)', () => {
    const withHidden = [
      ...commands,
      makeCmd({
        name: 'hidden-cmd',
        hidden: true,
        // no supportedModes → BUILT_IN fallback → interactive only
        // supportedModes なし → BUILT_IN のフォールバック → 対話モードのみ
      }),
    ];
    const result = filterCommandsForMode(withHidden, 'non_interactive');
    // filterCommandsForMode does NOT filter hidden — it only filters by mode
    // filterCommandsForMode は hidden を除外しない。モードで絞り込むだけ
    // 【補足】ここで hidden-cmd が結果に含まれない（false）のは、hidden だからではなく、
    // フォールバックで対話モード専用になっているため。テスト名の主張は次のテストで直接確認される。
    expect(result.some((c) => c.name === 'hidden-cmd')).toBe(false);
  });

  it('hidden command with explicit all-mode supportedModes still passes mode filter', () => {
    const withHidden = [
      ...commands,
      makeCmd({
        name: 'hidden-cmd',
        hidden: true,
        supportedModes: ['interactive', 'non_interactive', 'acp'],
      }),
    ];
    const result = filterCommandsForMode(withHidden, 'non_interactive');
    // filterCommandsForMode passes it through — CommandService.getCommandsForMode removes hidden
    // filterCommandsForMode はそれを通過させる。hidden の除外は CommandService.getCommandsForMode が行う
    expect(result.some((c) => c.name === 'hidden-cmd')).toBe(true);
  });

  it('returns empty array when no commands match', () => {
    const jsxOnly = [
      makeCmd({ name: 'model', supportedModes: ['interactive'] }),
    ];
    expect(filterCommandsForMode(jsxOnly, 'non_interactive')).toEqual([]);
  });
});

describe('commandRestrictionNames', () => {
  it('returns both spellings of a prefixed skill command', () => {
    expect(
      commandRestrictionNames(
        makeCmd({
          name: 'rust:pdf',
          kind: CommandKind.SKILL,
          skillDetail: { name: 'rust:pdf', authoredName: 'pdf' },
        }),
      ),
    ).toEqual(['rust:pdf', 'pdf']);
  });

  it('includes aliases and normalizes every name', () => {
    expect(
      commandRestrictionNames(
        makeCmd({ name: ' Review ', altNames: ['REV', ' r2 '] }),
      ),
    ).toEqual(['review', 'rev', 'r2']);
  });

  it('gives a non-skill command one spelling', () => {
    expect(commandRestrictionNames(makeCmd({ name: 'auth' }))).toEqual([
      'auth',
    ]);
  });
});
