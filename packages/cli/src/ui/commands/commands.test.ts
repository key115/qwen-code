/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  isValidStackedSkillPrefix,
  parseSlashCommand,
  parseStackedSlashCommands,
} from './commands.js';
import { CommandKind, type SlashCommand } from './types.js';
// 【補足】このファイルの役割: スラッシュコマンドの文字列解析（commands.ts）のテスト。
// - parseSlashCommand(): `/config set theme dark` を「実行するコマンド（set）」「引数（theme dark）」
//   「正式名での経路（['config', 'set']）」に分解する。別名・サブコマンド・未知コマンド・空白の扱いを検証。
// - isValidStackedSkillPrefix(): 入力補完で「2 つ目以降のスキル候補を出してよい入力か」を判定する。
// - parseStackedSlashCommands(): `/feat-dev /e2e-testing 本文` のように複数のスキルを重ねた入力から、
//   スキル一覧（最大 5 個）と残りの本文を取り出す。1 個だけなら「重ねていない」扱いで空を返す点に注意。
// どれも純粋関数（副作用なし）なので、モックのコマンド定義を渡して戻り値を確認するだけのテストになっている。

// Mock command structure for testing
// テスト用のモックのコマンド構成。
// 【補足】組み込みの help、ファイル由来の commit、別名 cfg とサブコマンド set / reset（別名 r）を持つ config。
// `readonly SlashCommand[]` は読み取り専用配列型で、テスト内で誤って書き換えるのを防ぐ。
const mockCommands: readonly SlashCommand[] = [
  {
    name: 'help',
    description: 'Show help',
    action: async () => {},
    kind: CommandKind.BUILT_IN,
  },
  {
    name: 'commit',
    description: 'Commit changes',
    action: async () => {},
    kind: CommandKind.FILE,
  },
  {
    name: 'config',
    description: 'Manage configuration',
    altNames: ['cfg'],
    subCommands: [
      {
        name: 'set',
        description: 'Set configuration',
        action: async () => {},
        kind: CommandKind.BUILT_IN,
      },
      {
        name: 'reset',
        description: 'Reset configuration',
        altNames: ['r'],
        action: async () => {},
        kind: CommandKind.BUILT_IN,
      },
    ],
    kind: CommandKind.BUILT_IN,
  },
];

// 【補足】parseSlashCommand() の検証。commandToExecute は実行対象（見つからなければ undefined）、
// args はコマンド名の後ろの引数文字列、canonicalPath は別名を正式名に直した経路。
describe('parseSlashCommand', () => {
  it('should parse a simple command without arguments', () => {
    const result = parseSlashCommand('/help', mockCommands);
    expect(result.commandToExecute?.name).toBe('help');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['help']);
  });

  it('should parse a simple command with arguments', () => {
    const result = parseSlashCommand(
      '/commit -m "Initial commit"',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('commit');
    expect(result.args).toBe('-m "Initial commit"');
    expect(result.canonicalPath).toEqual(['commit']);
  });

  it('should parse a subcommand', () => {
    const result = parseSlashCommand('/config set', mockCommands);
    expect(result.commandToExecute?.name).toBe('set');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['config', 'set']);
  });

  it('should parse a subcommand with arguments', () => {
    const result = parseSlashCommand('/config set theme dark', mockCommands);
    expect(result.commandToExecute?.name).toBe('set');
    expect(result.args).toBe('theme dark');
    expect(result.canonicalPath).toEqual(['config', 'set']);
  });

  it('should handle a command alias', () => {
    const result = parseSlashCommand('/cfg set theme dark', mockCommands);
    expect(result.commandToExecute?.name).toBe('set');
    expect(result.args).toBe('theme dark');
    expect(result.canonicalPath).toEqual(['config', 'set']);
  });

  it('should handle a subcommand alias', () => {
    const result = parseSlashCommand('/config r', mockCommands);
    expect(result.commandToExecute?.name).toBe('reset');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['config', 'reset']);
  });

  // 【補足】未知のコマンドでは実行対象は undefined、経路は空になる。
  it('should return undefined for an unknown command', () => {
    const result = parseSlashCommand('/unknown', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
    expect(result.args).toBe('unknown');
    expect(result.canonicalPath).toEqual([]);
  });

  // 【補足】サブコマンド名が未知なら親コマンド（config）を実行対象とし、残りはすべて引数として渡す。
  it('should return the parent command if subcommand is unknown', () => {
    const result = parseSlashCommand(
      '/config unknownsub some args',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('config');
    expect(result.args).toBe('unknownsub some args');
    expect(result.canonicalPath).toEqual(['config']);
  });

  it('should handle extra whitespace', () => {
    const result = parseSlashCommand(
      '  /config   set  theme dark  ',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('set');
    expect(result.args).toBe('theme dark');
    expect(result.canonicalPath).toEqual(['config', 'set']);
  });

  // 【補足】引数内部の連続空白は保持される（引数の意味を変えないため）。
  it('should preserve whitespace inside command arguments', () => {
    const result = parseSlashCommand('/commit foo  bar', mockCommands);
    expect(result.commandToExecute?.name).toBe('commit');
    expect(result.args).toBe('foo  bar');
    expect(result.canonicalPath).toEqual(['commit']);
  });

  it('should return undefined if query does not start with a slash', () => {
    const result = parseSlashCommand('help', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
  });

  it('should handle an empty query', () => {
    const result = parseSlashCommand('', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
  });

  it('should handle a query with only a slash', () => {
    const result = parseSlashCommand('/', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual([]);
  });
});

// Mock commands that include skill-type entries for stacked-skill tests
// 重ねたスキル（stacked skill）のテスト用に、スキル型の項目を含むモックのコマンド。
// 【補足】スキル 6 個（うち structured-debugging は別名 debug を持つ）を追加し、上限 5 個の超過も試せるようにしている。
const mockCommandsWithSkills: readonly SlashCommand[] = [
  ...mockCommands,
  {
    name: 'feat-dev',
    description: 'Feature development workflow',
    action: async () => {},
    kind: CommandKind.SKILL,
  },
  {
    name: 'e2e-testing',
    description: 'End-to-end testing',
    action: async () => {},
    kind: CommandKind.SKILL,
  },
  {
    name: 'bugfix',
    description: 'Bug fix workflow',
    action: async () => {},
    kind: CommandKind.SKILL,
  },
  {
    name: 'review',
    description: 'Code review',
    action: async () => {},
    kind: CommandKind.SKILL,
  },
  {
    name: 'simplify',
    description: 'Simplify code',
    action: async () => {},
    kind: CommandKind.SKILL,
  },
  {
    name: 'structured-debugging',
    description: 'Structured debugging',
    altNames: ['debug'],
    action: async () => {},
    kind: CommandKind.SKILL,
  },
];

// 【補足】isValidStackedSkillPrefix() の検証。入力の先頭が「スキル名（または別名）と空白・改行の並びだけ」で、
// まだ上限に達していなければ true（＝次のスキル候補を補完で出してよい）。
describe('isValidStackedSkillPrefix', () => {
  it('accepts one or more leading skills and aliases', () => {
    expect(
      isValidStackedSkillPrefix('/feat-dev ', mockCommandsWithSkills),
    ).toBe(true);
    expect(
      isValidStackedSkillPrefix('/feat-dev\n/debug ', mockCommandsWithSkills),
    ).toBe(true);
  });

  // 【補足】スキル以外のコマンド、未知のコマンド、スキルの後に本文が始まっている入力では false。
  it('rejects non-skill, unknown, and prompt-text prefixes', () => {
    expect(isValidStackedSkillPrefix('/help ', mockCommandsWithSkills)).toBe(
      false,
    );
    expect(isValidStackedSkillPrefix('/unknown ', mockCommandsWithSkills)).toBe(
      false,
    );
    expect(
      isValidStackedSkillPrefix('/feat-dev implement ', mockCommandsWithSkills),
    ).toBe(false);
  });

  // 【補足】モデル専用（userInvocable: false）や非表示（hidden）のスキルはユーザーが重ねられないので false。
  it('rejects non-user-invocable and hidden skills', () => {
    const restrictedSkills: readonly SlashCommand[] = [
      ...mockCommandsWithSkills,
      {
        name: 'model-only',
        description: 'Model-only skill',
        kind: CommandKind.SKILL,
        userInvocable: false,
      },
      {
        name: 'hidden-skill',
        description: 'Hidden skill',
        kind: CommandKind.SKILL,
        hidden: true,
      },
    ];

    expect(isValidStackedSkillPrefix('/model-only ', restrictedSkills)).toBe(
      false,
    );
    expect(isValidStackedSkillPrefix('/hidden-skill ', restrictedSkills)).toBe(
      false,
    );
  });

  // 【補足】すでに上限の 5 個が並んでいる場合は、これ以上補完できないので false。
  it('rejects a prefix that already contains the maximum skill count', () => {
    expect(
      isValidStackedSkillPrefix(
        '/feat-dev /e2e-testing /bugfix /review /simplify ',
        mockCommandsWithSkills,
      ),
    ).toBe(false);
  });
});

// 【補足】parseStackedSlashCommands() の検証。skills は検出したスキル、remainingText は残りの本文、
// exceededMax は 5 個を超えて指定されたかどうか。
describe('parseStackedSlashCommands', () => {
  // 【補足】スキルが 1 個だけなら「重ねていない」ので空を返し、入力全体を remainingText に残す
  // （通常のスラッシュコマンド処理に任せるため）。
  it('should return empty for a single skill (not stacked)', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev implement X',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(0);
    expect(result.remainingText).toBe('/feat-dev implement X');
    expect(result.exceededMax).toBe(false);
  });

  it('should detect two stacked skills', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing implement X',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]?.name).toBe('feat-dev');
    expect(result.skills[1]?.name).toBe('e2e-testing');
    expect(result.remainingText).toBe('implement X');
    expect(result.exceededMax).toBe(false);
  });

  it('should detect three stacked skills with remaining text', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing /bugfix fix the login page',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(3);
    expect(result.skills[0]?.name).toBe('feat-dev');
    expect(result.skills[1]?.name).toBe('e2e-testing');
    expect(result.skills[2]?.name).toBe('bugfix');
    expect(result.remainingText).toBe('fix the login page');
  });

  it('should detect five skills at the maximum', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing /bugfix /review /simplify do it',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(5);
    expect(result.remainingText).toBe('do it');
    expect(result.exceededMax).toBe(false);
  });

  // 【補足】6 個目以降はスキルとして扱わず、exceededMax を立てて remainingText に残す。
  it('should cap at five skills and set exceededMax when six are given', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing /bugfix /review /simplify /structured-debugging do it',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(5);
    expect(result.exceededMax).toBe(true);
    expect(result.remainingText).toContain('/structured-debugging');
  });

  it('should stop at a non-skill token', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /help do something',
      mockCommandsWithSkills,
    );
    // Only feat-dev is a skill before /help (which is BUILT_IN), so only 1 skill → not stacked
    // /help（BUILT_IN）の前にあるスキルは feat-dev の 1 個だけなので、重ねた扱いにならない。
    expect(result.skills).toHaveLength(0);
  });

  it('should stop at an unknown /token', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /nonexistent do something',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(0);
  });

  it('should return empty when input does not start with /', () => {
    const result = parseStackedSlashCommands(
      'feat-dev /e2e-testing',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(0);
    expect(result.remainingText).toBe('feat-dev /e2e-testing');
  });

  it('should return empty for an empty query', () => {
    const result = parseStackedSlashCommands('', mockCommandsWithSkills);
    expect(result.skills).toHaveLength(0);
    expect(result.remainingText).toBe('');
  });

  it('should handle skills with no remaining text', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.remainingText).toBe('');
  });

  it('should support alt names (aliases)', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /debug trace the issue',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]?.name).toBe('feat-dev');
    expect(result.skills[1]?.name).toBe('structured-debugging');
    expect(result.remainingText).toBe('trace the issue');
  });

  it('should handle extra whitespace between tokens', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev   /e2e-testing   implement X',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]?.name).toBe('feat-dev');
    expect(result.skills[1]?.name).toBe('e2e-testing');
    expect(result.remainingText).toBe('implement X');
  });

  // 【補足】コマンド一覧にスキルが 1 つもなければ、重ねたスキルとしては何も検出しない。
  it('should return empty when the command list has no skills', () => {
    const result = parseStackedSlashCommands(
      '/help /commit',
      mockCommands, // only BUILT_IN and FILE commands, no SKILL （BUILT_IN と FILE のコマンドだけで、SKILL はない）
    );
    expect(result.skills).toHaveLength(0);
    expect(result.remainingText).toBe('/help /commit');
  });

  it('should treat first non-skill word as remaining text (not stacked)', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev implement /e2e-testing',
      mockCommandsWithSkills,
    );
    // Only one skill (feat-dev), "implement" is not a skill → not stacked
    // スキルは feat-dev の 1 個だけ。"implement" はスキルではないので重ねた扱いにならない。
    expect(result.skills).toHaveLength(0);
  });

  it('should handle trailing whitespace after skills', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing   ',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.remainingText).toBe('');
  });

  it('should handle leading whitespace in query', () => {
    const result = parseStackedSlashCommands(
      '  /feat-dev /e2e-testing do it  ',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]?.name).toBe('feat-dev');
    expect(result.skills[1]?.name).toBe('e2e-testing');
    expect(result.remainingText).toBe('do it');
  });

  it('should return empty for a lone slash', () => {
    const result = parseStackedSlashCommands('/', mockCommandsWithSkills);
    expect(result.skills).toHaveLength(0);
  });

  it('should return empty for double slash (//)', () => {
    const result = parseStackedSlashCommands('//', mockCommandsWithSkills);
    expect(result.skills).toHaveLength(0);
  });

  it('should break on empty token after slash in stacked position', () => {
    // e.g. "/feat-dev / something" — the "/" token has no name
    // 例: "/feat-dev / something" — "/" のトークンには名前がない。
    const result = parseStackedSlashCommands(
      '/feat-dev / something',
      mockCommandsWithSkills,
    );
    // Only one skill before the bare "/" → not stacked
    // 名前のない "/" より前にスキルは 1 個だけなので、重ねた扱いにならない。
    expect(result.skills).toHaveLength(0);
  });

  it('should handle exactly MAX_STACKED_SKILLS without exceededMax', () => {
    // 5 skills = exactly the limit
    // スキル 5 個 = ちょうど上限。
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing /bugfix /review /simplify',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(5);
    expect(result.exceededMax).toBe(false);
    expect(result.remainingText).toBe('');
  });

  it('should keep the 6th token in remainingText when exceeded', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev /e2e-testing /bugfix /review /simplify /structured-debugging extra text',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(5);
    expect(result.exceededMax).toBe(true);
    expect(result.remainingText).toBe('/structured-debugging extra text');
  });

  it('should handle tabs between skill tokens', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev\t/e2e-testing\timplement X',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]?.name).toBe('feat-dev');
    expect(result.skills[1]?.name).toBe('e2e-testing');
    expect(result.remainingText).toBe('implement X');
  });

  it('should handle mixed whitespace (spaces and tabs) between tokens', () => {
    const result = parseStackedSlashCommands(
      '/feat-dev \t /e2e-testing \t implement X',
      mockCommandsWithSkills,
    );
    expect(result.skills).toHaveLength(2);
    expect(result.remainingText).toBe('implement X');
  });
});
