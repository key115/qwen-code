/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useTerminalNotification.ts の buildTerminalNotification() が
// 端末ごとのデスクトップ通知用エスケープシーケンス（OSC 9 / OSC 99 / OSC 777 / BEL）を
// 正しい形で書き出すかを検証する単体テスト。
// 実際の stdout には書かず、書き込み関数 writeRaw をモック（vi.fn()）に差し替えて、
// 渡された文字列の中身を確認する。生成されたオブジェクトは ui/AppContainer.tsx で作られ、
// services/notificationService.ts が応答完了・承認待ちの通知に使う。
// 環境変数 TERM / TERM_PROGRAM / TMUX / STY は端末判定や tmux・screen 用のパススルー包装に
// 影響するため、各テストで明示的に設定・削除している。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildTerminalNotification } from './useTerminalNotification.js';

describe('buildTerminalNotification', () => {
  // 【補足】テストごとに process.env を書き換えるので、元の環境変数を退避しておき
  // afterEach で復元する（他のテストへの影響を防ぐ）。
  const originalEnv = { ...process.env };
  const writeRaw = vi.fn();

  afterEach(() => {
    writeRaw.mockReset();
    process.env = { ...originalEnv };
  });

  // 【補足】iTerm2 向け: OSC 9（ESC ] 9 ;）で「タイトル:\n本文」の 1 シーケンスを書くことを確認する。
  it('notifyITerm2 writes OSC 9 sequence', () => {
    process.env['TERM_PROGRAM'] = 'iTerm.app';
    delete process.env['TERM'];
    const terminal = buildTerminalNotification(writeRaw);
    terminal.notifyITerm2({ message: 'Hello', title: 'Test' });
    expect(writeRaw).toHaveBeenCalledTimes(1);
    const written = writeRaw.mock.calls[0]![0] as string;
    expect(written).toContain('Test:\nHello');
    expect(written).toContain('\x1b]9;');
  });

  // 【補足】Kitty 向け: OSC 99 はタイトル・本文・フォーカス動作を別々に送る仕様のため、
  // 同じ通知 ID（i=7）で 3 回書き込まれ、順番も title → body → focus であることを確認する。
  it('notifyKitty writes three OSC 99 sequences', () => {
    process.env['TERM'] = 'xterm-kitty';
    delete process.env['TERM_PROGRAM'];
    const terminal = buildTerminalNotification(writeRaw);
    terminal.notifyKitty({ message: 'Body', title: 'Title', id: 7 });
    expect(writeRaw).toHaveBeenCalledTimes(3);
    const calls = writeRaw.mock.calls.map((c) => c[0] as string);
    expect(calls[0]).toContain('i=7:d=0:p=title');
    expect(calls[1]).toContain('i=7:p=body');
    expect(calls[2]).toContain('i=7:d=1:a=focus');
  });

  // 【補足】Ghostty 向け: OSC 777 の「777;notify;タイトル;本文」形式で 1 回書くことを確認する。
  it('notifyGhostty writes OSC 777 sequence', () => {
    process.env['TERM_PROGRAM'] = 'ghostty';
    delete process.env['TERM'];
    const terminal = buildTerminalNotification(writeRaw);
    terminal.notifyGhostty({ message: 'Body', title: 'Title' });
    expect(writeRaw).toHaveBeenCalledTimes(1);
    const written = writeRaw.mock.calls[0]![0] as string;
    expect(written).toContain('777;notify;Title;Body');
  });

  // 【補足】ベル通知: TMUX が設定されていても BEL（\x07）は DCS パススルーで包まずにそのまま書く。
  // tmux 自身の bell-action（ウィンドウへのベル表示）を働かせるための意図的な挙動。
  it('notifyBell writes raw BEL without wrapping', () => {
    process.env['TMUX'] = '/tmp/tmux';
    const terminal = buildTerminalNotification(writeRaw);
    terminal.notifyBell();
    expect(writeRaw).toHaveBeenCalledWith('\x07');
    // BEL を DCS パススルー（\x1bPtmux...）で包んではいけない
    // BEL should NOT be wrapped in DCS passthrough
    expect(writeRaw.mock.calls[0]![0]).not.toContain('\x1bPtmux');
  });

  // 【補足】ユーザー設定のフック（hooks）が返したシーケンスを書く経路。multiplexer の外
  // （TMUX/STY なし）で、正しい OSC シーケンスならそのまま書いて true を返す。
  it('writeTerminalSequence emits valid OSC sequence', () => {
    delete process.env['TMUX'];
    delete process.env['STY'];
    const terminal = buildTerminalNotification(writeRaw);
    const result = terminal.writeTerminalSequence('\x1b]9;hello\x07');
    expect(result).toBe(true);
    expect(writeRaw).toHaveBeenCalledTimes(1);
    expect(writeRaw.mock.calls[0]![0]).toContain('\x1b]9;hello\x07');
  });

  // 【補足】エスケープシーケンスでない普通の文字列は拒否され（false）、何も書かれないこと。
  // 任意文字列を端末へ直接流し込ませないための安全策の検証。
  it('writeTerminalSequence rejects invalid sequence', () => {
    const terminal = buildTerminalNotification(writeRaw);
    const result = terminal.writeTerminalSequence('plain text');
    expect(result).toBe(false);
    expect(writeRaw).not.toHaveBeenCalled();
  });
});
