/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { branchCommand } from './branchCommand.js';
import type { CommandContext } from './types.js';
// 【補足】このファイルの役割: `/branch [name]` スラッシュコマンド（branchCommand.ts）のテスト。
// /branch は現在の会話を新しいセッションに分岐（フォーク）させるコマンドで、このファイルでは
// 前提条件の検査（設定がない・会話がない・応答中）でエラーを返すことと、条件を満たすときに
// `dialog: 'branch'` アクション（実処理は slashCommandProcessor.ts 側）を返すことを確認する。

// 【補足】テスト用の最小限の CommandContext を組み立てるヘルパー。
// - isIdle: UI がアイドル状態か（false なら応答ストリーミング中やツール確認待ちを模擬）
// - sessionExists: 現在のセッションの記録が保存済みか（sessionService.sessionExists() の戻り値）
// - noConfig: true なら config を null にして「設定が使えない」状態を模擬
// `as unknown as 型` は必要なプロパティだけのオブジェクトを無理やりその型として扱う二段キャスト。
// 型を完全に満たすモックを作る手間を省くためのテスト専用の書き方。
function makeCtx(
  overrides: {
    isIdle?: boolean;
    sessionExists?: boolean;
    noConfig?: boolean;
  } = {},
): CommandContext {
  const sessionService = {
    sessionExists: vi.fn().mockResolvedValue(overrides.sessionExists ?? true),
  };
  const config = overrides.noConfig
    ? null
    : ({
        getSessionId: () => '11111111-1111-1111-1111-111111111111',
        getSessionService: () => sessionService,
      } as unknown as NonNullable<CommandContext['services']['config']>);
  return {
    services: { config, settings: {} as never, logger: null },
    ui: {
      isIdleRef: { current: overrides.isIdle ?? true },
    } as unknown as CommandContext['ui'],
    session: { stats: {} as never, sessionShellAllowlist: new Set() },
  } as unknown as CommandContext;
}

describe('branchCommand', () => {
  // 【補足】config が無いときはエラーメッセージを返す。
  it('rejects when config is unavailable', async () => {
    const result = await branchCommand.action!(makeCtx({ noConfig: true }), '');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  // 【補足】分岐元となる会話（保存済みのセッション記録）が無いときはエラーになる。
  it('rejects when no conversation exists to branch from', async () => {
    const result = await branchCommand.action!(
      makeCtx({ sessionExists: false }),
      '',
    );
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toMatch(
      /No conversation to branch/,
    );
  });

  // 【補足】応答の生成中やツール確認待ちの最中に分岐すると新セッションの親チェーンが壊れるため、拒否する。
  it('rejects while streaming or awaiting a tool confirmation', async () => {
    const result = await branchCommand.action!(makeCtx({ isIdle: false }), '');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toMatch(/in progress/);
  });

  // 【補足】引数が空白だけなら名前なしで branch ダイアログを開く。
  it('returns dialog action with no name when args are empty', async () => {
    const result = await branchCommand.action!(makeCtx(), '   ');
    expect(result).toEqual({ type: 'dialog', dialog: 'branch' });
  });

  // 【補足】引数があれば前後の空白を取り除いて name として渡す。
  it('returns dialog action with trimmed name when args are provided', async () => {
    const result = await branchCommand.action!(makeCtx(), '  my-branch  ');
    expect(result).toEqual({
      type: 'dialog',
      dialog: 'branch',
      name: 'my-branch',
    });
  });

  // 【補足】/fork は別コマンド（バックグラウンドでのフォーク）になったため、/branch の別名ではないこと。
  it('no longer aliases /fork (now a separate background-fork command)', () => {
    expect(branchCommand.altNames ?? []).not.toContain('fork');
  });
});
