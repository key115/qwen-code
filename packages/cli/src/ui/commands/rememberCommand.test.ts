/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/remember <text>` スラッシュコマンド（rememberCommand.ts）の単体テスト。
// このコマンドは自分でファイルを書かず、「この内容を記憶して」というプロンプトを LLM に送る
// （type: 'submit_prompt'）。検証する主な分岐:
//   - 引数なし / Config 未ロード → エラーメッセージを返す
//   - 管理メモリ（managed memory）が使える → メモリシステムへの保存を指示するプロンプト
//   - 使えない（--bare モード）→ QWEN.md への追記を指示し、書き込み後にコンテキストファイルを
//     再読込させるフラグ refreshContextFilesOnWrite: true を付ける
// config は必要なメソッドだけを vi.fn() で持つ部分モックにして分岐を切り替えている。
import { describe, expect, it, vi } from 'vitest';
import { rememberCommand } from './rememberCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('rememberCommand', () => {
  // 【補足】`rememberCommand.action?.(...)` はオプショナルチェーン呼び出し。action が
  // undefined なら呼ばずに undefined を返す（SlashCommand 型で action は省略可能なため）。
  it('returns error when no argument is given', () => {
    const context = createMockCommandContext();
    const result = rememberCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('/remember'),
    });
  });

  it('returns error when config is not loaded', () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = rememberCommand.action?.(context, 'something');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
  });

  // 【補足】管理メモリ経路では、プロンプトに「memory system」への言及があり、
  // `<user-content>` タグで囲まないこと、QWEN.md 再読込フラグが付かないことを確認する。
  it('routes to managed memory when available', () => {
    const context = createMockCommandContext({
      services: {
        config: {
          isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
        },
      },
    });
    const result = rememberCommand.action?.(context, 'user prefers dark mode');
    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: expect.stringContaining('user prefers dark mode'),
    });
    expect((result as { content: string }).content).toContain('memory system');
    expect((result as { content: string }).content).not.toContain(
      '<user-content>',
    );
    expect(result).not.toHaveProperty('refreshContextFilesOnWrite');
  });

  // 【補足】管理メモリが無い（bare モード）場合の代替経路。QWEN.md に書かせ、その後
  // refreshContextFilesOnWrite でコンテキストファイル由来の指示（システムプロンプトに入る
  // メモリ）を再読み込みさせる。これがないと書いた内容が次のターンに反映されない。
  it('falls back to QWEN.md in bare mode', () => {
    const context = createMockCommandContext({
      services: {
        config: {
          isManagedMemoryAvailable: vi.fn().mockReturnValue(false),
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
        },
      },
    });
    const result = rememberCommand.action?.(context, 'some fact');
    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: expect.stringContaining('some fact'),
    });
    expect((result as { content: string }).content).toContain('QWEN.md');
    expect(result).toHaveProperty('refreshContextFilesOnWrite', true);
  });

  // 【補足】supportedModes に 'acp'（Agent Client Protocol: IDE などの外部クライアント経由の
  // 実行モード）が含まれることを確認。含まれないと ACP 経由ではこのコマンドが使えない。
  it('declares acp in supportedModes', () => {
    expect(rememberCommand.supportedModes).toEqual(['interactive', 'acp']);
  });
});
