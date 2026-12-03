/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendNotification } from './notificationService.js';
import type { TerminalNotification } from '../ui/hooks/useTerminalNotification.js';

// 【補足】このファイルの役割: ./notificationService.ts の sendNotification() の単体テスト。
// sendNotification() は、ユーザーの注意が必要なとき（承認待ち・応答完了など。呼び出し元は
// packages/cli/src/ui/hooks/useAttentionNotifications.ts）にデスクトップ通知を出す関数で、
// 利用中のターミナル（iTerm2 / kitty / Ghostty / その他）に応じた通知方式を選ぶ。
// ここでは「ターミナル判定 → どの通知メソッドを呼び、どの結果文字列を返すか」の対応と、
// 無効時・非 TTY 時・例外時のフォールバックを検証する。実際のエスケープシーケンス出力は行わない。

// 【補足】utils/osc.js のうち、ターミナル判定（detectTerminal）と kitty 用通知 ID 生成（generateKittyId）だけを
// モックに置き換え、他はそのまま使う（importOriginal で本物を取り込みスプレッドで上書き）。
// これでテストごとに「どのターミナル上で動いているか」を自由に切り替えられ、kitty の ID も 42 に固定できる。

vi.mock('../utils/osc.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../utils/osc.js')>();
  return {
    ...original,
    detectTerminal: vi.fn(() => 'unknown'),
    generateKittyId: vi.fn(() => 42),
  };
});

// 【補足】トップレベル await（ESM で使える）で、モック済みモジュールから detectTerminal を取り出す。
// `{ a: b }` の分割代入は「a を b という名前で受け取る」意味。
const { detectTerminal: mockedDetectTerminal } = await import(
  '../utils/osc.js'
);

// 【補足】TerminalNotification（ターミナルへ通知シーケンスを書き込むフックの戻り値）の偽物。
// 各メソッドは呼ばれたかどうか・引数を記録するだけの vi.fn()。
function createMockTerminal(): TerminalNotification {
  return {
    notifyITerm2: vi.fn(),
    notifyKitty: vi.fn(),
    notifyGhostty: vi.fn(),
    notifyBell: vi.fn(),
    writeTerminalSequence: vi.fn(() => true),
  };
}

describe('sendNotification', () => {
  let terminal: TerminalNotification;

  // 【補足】sendNotification は stdout が TTY（対話端末）でないと通知しないため、各テストの前に
  // isTTY を true に差し替え、後で元に戻す。テスト実行環境（CI など）は非 TTY のことが多いのでこの準備が必要。
  const origIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    terminal = createMockTerminal();
    vi.mocked(mockedDetectTerminal).mockReturnValue('unknown');
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: origIsTTY,
      configurable: true,
    });
  });

  // 【補足】第 3 引数 enabled=false（設定で通知オフ）なら何も出さず 'disabled' を返す。
  it('returns disabled when not enabled', () => {
    const result = sendNotification({ message: 'test' }, terminal, false);
    expect(result).toBe('disabled');
    expect(terminal.notifyBell).not.toHaveBeenCalled();
  });

  // 【補足】ここから 3 件は、対応ターミナルごとに専用の通知（iTerm2: OSC 9、kitty: OSC 99、Ghostty: OSC 777）を
  // 呼ぶことを確認する。kitty だけは通知 ID（モックで 42）が付く。
  it('sends iTerm2 notification for iTerm.app', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('iTerm.app');
    const result = sendNotification(
      { message: 'test', title: 'Title' },
      terminal,
      true,
    );
    expect(result).toBe('iterm2');
    expect(terminal.notifyITerm2).toHaveBeenCalledWith({
      message: 'test',
      title: 'Title',
    });
  });

  it('sends kitty notification for kitty', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('kitty');
    const result = sendNotification(
      { message: 'test', title: 'Title' },
      terminal,
      true,
    );
    expect(result).toBe('kitty');
    expect(terminal.notifyKitty).toHaveBeenCalledWith({
      message: 'test',
      title: 'Title',
      id: 42,
    });
  });

  it('sends ghostty notification for ghostty', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('ghostty');
    const result = sendNotification(
      { message: 'test', title: 'Title' },
      terminal,
      true,
    );
    expect(result).toBe('ghostty');
    expect(terminal.notifyGhostty).toHaveBeenCalledWith({
      message: 'test',
      title: 'Title',
    });
  });

  // 【補足】OSC 通知に対応しない macOS 標準ターミナルや判定不能なターミナルでは、ベル（BEL 文字）にフォールバックする。
  it('falls back to bell for Apple_Terminal', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('Apple_Terminal');
    const result = sendNotification({ message: 'test' }, terminal, true);
    expect(result).toBe('terminal_bell');
    expect(terminal.notifyBell).toHaveBeenCalled();
  });

  it('falls back to bell for unknown terminal', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('unknown');
    const result = sendNotification({ message: 'test' }, terminal, true);
    expect(result).toBe('terminal_bell');
    expect(terminal.notifyBell).toHaveBeenCalled();
  });

  // 【補足】title を省略すると 'Qwen Code' が通知タイトルになる。
  it('uses default title when not provided', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('iTerm.app');
    sendNotification({ message: 'test' }, terminal, true);
    expect(terminal.notifyITerm2).toHaveBeenCalledWith({
      message: 'test',
      title: 'Qwen Code',
    });
  });

  // 【補足】書き込みが例外を投げても呼び出し元に伝播させず 'error' を返す（通知失敗で CLI を落とさないため）。
  it('returns error when notification method throws', () => {
    vi.mocked(mockedDetectTerminal).mockReturnValue('iTerm.app');
    vi.mocked(terminal.notifyITerm2).mockImplementation(() => {
      throw new Error('write failed');
    });
    const result = sendNotification({ message: 'test' }, terminal, true);
    expect(result).toBe('error');
  });

  // 【補足】出力がパイプ/ファイルにリダイレクトされている（非 TTY）ときは、エスケープシーケンスが
  // 出力を汚すので通知を送らない。
  it('returns disabled when stdout is not a TTY', () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
    const result = sendNotification({ message: 'test' }, terminal, true);
    expect(result).toBe('disabled');
    expect(terminal.notifyBell).not.toHaveBeenCalled();
  });
});
