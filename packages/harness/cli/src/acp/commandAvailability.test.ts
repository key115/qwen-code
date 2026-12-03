/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import {
  isCommandAvailableInAcp,
  toAcpSupportedCommand,
} from './commandAvailability.js';

// 【補足】このファイルの役割: commandAvailability.ts のユニットテスト。TUI（ターミナル UI）用のスラッシュコマンドのうち、
// ACP クライアント（IDE）に「使えるコマンド」として広告してよいものの選別（isCommandAvailableInAcp）と、
// 広告用の形への変換（toAcpSupportedCommand）を確認する。acpSessionHost.ts が available_commands_update 通知を
// 作るときにこの 2 関数を使う。TUI 専用のダイアログを開くコマンドが IDE に出ると、選んでも動かず利用者が困るため。

// 【補足】テスト用の SlashCommand を作るヘルパー。既定は組み込み（BUILT_IN）コマンドで、overrides で一部を上書きする。
function command(overrides: Partial<SlashCommand>): SlashCommand {
  return {
    name: 'test',
    description: 'test command',
    kind: CommandKind.BUILT_IN,
    ...overrides,
  };
}

describe('ACP command availability', () => {
  // 【補足】組み込みコマンドは許可リスト方式: rewind / rename / goal は可、help / memory / review / plan / status は不可。
  it('keeps only ACP-safe built-in commands', () => {
    expect(
      isCommandAvailableInAcp(command({ name: 'rewind' })),
    ).toBe(true);
    expect(
      isCommandAvailableInAcp(command({ name: 'rename' })),
    ).toBe(true);
    expect(
      isCommandAvailableInAcp(command({ name: 'goal' })),
    ).toBe(true);

    for (const name of ['help', 'memory', 'review', 'plan', 'status']) {
      expect(isCommandAvailableInAcp(command({ name }))).toBe(false);
    }
  });

  // 【補足】スキル・プラグイン・MCP プロンプト・動的コマンドのように「実体がプロンプト（モデルへの指示文）」の種類は、
  // IDE からでもそのまま実行できるので名前に関係なく許可される。
  it('keeps prompt-like dynamic command kinds', () => {
    expect(
      isCommandAvailableInAcp(
        command({ name: 'debug', kind: CommandKind.SKILL }),
      ),
    ).toBe(true);
    expect(
      isCommandAvailableInAcp(
        command({ name: 'todo', kind: CommandKind.PLUGIN }),
      ),
    ).toBe(true);
    expect(
      isCommandAvailableInAcp(
        command({ name: 'server-prompt', kind: CommandKind.MCP_PROMPT }),
      ),
    ).toBe(true);
    expect(
      isCommandAvailableInAcp(
        command({ name: 'dynamic-review', kind: CommandKind.DYNAMIC }),
      ),
    ).toBe(true);
  });

  // 【補足】除外されるもの: hidden（非表示）指定のコマンド（許可リストの rewind でも不可）、エージェント（AGENT）種別、
  // 繰り返し実行する 'loop'（スキル種別でも除外リストで個別に弾かれる）。
  it('excludes hidden commands, agent commands, and background loop commands', () => {
    expect(
      isCommandAvailableInAcp(command({ name: 'rewind', hidden: true })),
    ).toBe(false);
    expect(
      isCommandAvailableInAcp(
        command({ name: 'worker', kind: CommandKind.AGENT }),
      ),
    ).toBe(false);
    expect(
      isCommandAvailableInAcp(
        command({ name: 'loop', kind: CommandKind.SKILL }),
      ),
    ).toBe(false);
  });

  // 【補足】広告用の変換: rewind は ACP ではメッセージ ID を引数に取るので専用の説明文と '<message-id>' に差し替え、
  // rename には '<title>' を付ける。スキルは argNames（引数名の配列）がそのまま引数ヒントになる。
  // IDE が入力補完で引数の形を利用者に示すための情報。
  it('normalizes ACP argument hints for retained commands', () => {
    expect(toAcpSupportedCommand(command({ name: 'rewind' }))).toMatchObject({
      name: 'rewind',
      description:
        'Rewind conversation and checkpointed files to before a user message by id',
      argumentHint: '<message-id>',
    });
    expect(toAcpSupportedCommand(command({ name: 'rename' }))).toMatchObject({
      name: 'rename',
      argumentHint: '<title>',
    });
    expect(
      toAcpSupportedCommand(
        command({
          name: 'wiki-read',
          kind: CommandKind.SKILL,
          argNames: ['topic'],
        }),
      ),
    ).toMatchObject({
      name: 'wiki-read',
      argumentHint: ['topic'],
    });
  });
});
