/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: windowTitle.ts（端末のウィンドウ/タブのタイトル文字列生成）のユニットテスト。
// 本体は ui/AppContainer.tsx から呼ばれ、エージェントの状態（待機中/作業中/確認待ち）とセッション名を
// 「◇ セッション名 | Ready」のような形でタイトルに表示する。
// タイトルは常に 80 文字にそろえる（空白で埋める）仕様で、長い場合は '…' で切り詰め、制御文字は除去する。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { BRAND_CLI_NAME } from '@qwen-code/core';
import {
  computeTerminalTitle,
  createProvisionalTerminalTitle,
  isWindowsTerminalHost,
  type TerminalTitleOptions,
} from './windowTitle.js';
import { StreamingState } from '../ui/types.js';

// 【補足】Windows 系の端末ホストかの判定。ネイティブ Windows（win32）か、WSL 等から
// Windows Terminal 内で動いている（WT_SESSION がある）場合に true になる。
describe('isWindowsTerminalHost', () => {
  it('detects native Windows', () => {
    expect(isWindowsTerminalHost('win32', undefined)).toBe(true);
  });

  it('detects Windows Terminal from WSL', () => {
    expect(isWindowsTerminalHost('linux', 'wt-session-id')).toBe(true);
  });

  it('does not classify ordinary macOS or Linux terminals as Windows hosts', () => {
    expect(isWindowsTerminalHost('darwin', undefined)).toBe(false);
    expect(isWindowsTerminalHost('linux', undefined)).toBe(false);
  });
});

describe('computeTerminalTitle', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 状態ごとの記号と文言（◇ Ready / ✦ Working / ▲ Action Required）と、useDynamicTitle=false の
  // 旧形式「ブランド名 (セッション名)」を確認する。exact=true の行だけ完全一致、他は部分一致で比較し、
  // どの場合も長さが 80 文字であることを確かめる。
  it.each([
    {
      description: 'idle state title',
      args: {
        streamingState: StreamingState.Idle,
        isConfirming: false,
        sessionTitle: 'Fix terminal titles',
        useDynamicTitle: true,
      } as TerminalTitleOptions,
      expected: '◇ Fix terminal titles | Ready',
    },
    {
      description: 'legacy title when useDynamicTitle is false',
      args: {
        streamingState: StreamingState.Responding,
        isConfirming: false,
        sessionTitle: 'Fix terminal titles',
        useDynamicTitle: false,
      } as TerminalTitleOptions,
      expected: `${BRAND_CLI_NAME} (Fix terminal titles)`.padEnd(80, ' '),
      exact: true,
    },
    {
      description: 'active state title with "Working"',
      args: {
        streamingState: StreamingState.Responding,
        isConfirming: false,
        sessionTitle: 'Fix terminal titles',
        useDynamicTitle: true,
      } as TerminalTitleOptions,
      expected: '✦ Fix terminal titles | Working',
    },
    {
      description: 'action required state when confirming',
      args: {
        streamingState: StreamingState.Idle,
        isConfirming: true,
        sessionTitle: 'Fix terminal titles',
        useDynamicTitle: true,
      } as TerminalTitleOptions,
      expected: '▲ Fix terminal titles | Action Required',
    },
  ])('should return $description', ({ args, expected, exact }) => {
    const title = computeTerminalTitle(args);
    if (exact) {
      expect(title).toBe(expected);
    } else {
      expect(title).toContain(expected);
    }
    expect(title.length).toBe(80);
  });

  // 【補足】セッション名が長すぎる場合、状態表示（| Working）を残すためにセッション名側を '…' で切り詰める。
  it('should truncate a long session title before the status description', () => {
    const longSessionTitle = 'A'.repeat(100);
    const title = computeTerminalTitle({
      streamingState: StreamingState.Responding,
      isConfirming: false,
      sessionTitle: longSessionTitle,
      useDynamicTitle: true,
    });

    expect(title.length).toBe(80);
    expect(title).toContain('… | Working');
  });

  // 【補足】NUL・BEL・ESC などの制御文字は空白に置き換える。タイトル設定のエスケープシーケンス
  // （OSC 0 ... BEL）が途中で終わって端末が誤動作するのを防ぐため。
  it('should strip control characters from the title', () => {
    const title = computeTerminalTitle({
      streamingState: StreamingState.Responding,
      isConfirming: false,
      sessionTitle: 'BadTitle\x00 With\x07Control\x1BChars',
      useDynamicTitle: true,
    });

    expect(title).toContain(
      '✦ BadTitle With Control Chars | Working',
    );
    expect(title).not.toContain('\x00');
    expect(title).not.toContain('\x07');
    expect(title).not.toContain('\x1B');
    expect(title.length).toBe(80);
  });

  // 【補足】環境変数 CLI_TITLE が設定されていれば、セッション名より優先してタイトルに使う。
  it('should prioritize CLI_TITLE over the session title', () => {
    vi.stubEnv('CLI_TITLE', 'EnvOverride');

    const title = computeTerminalTitle({
      streamingState: StreamingState.Idle,
      isConfirming: false,
      sessionTitle: 'Fix terminal titles',
      useDynamicTitle: true,
    });

    expect(title).toContain('◇ EnvOverride | Ready');
    expect(title).not.toContain('Fix terminal titles');
    expect(title.length).toBe(80);
  });

  // 【補足】セッション名・CLI_TITLE のどちらが長すぎても 80 文字に収まり、'… | Ready' が残ること。
  it.each([
    {
      name: 'session title',
      sessionTitle: 'A'.repeat(100),
      expected: '◇ AAAAA',
    },
    {
      name: 'CLI_TITLE',
      sessionTitle: 'Fix terminal titles',
      envTitle: 'B'.repeat(100),
      expected: '◇ BBBBB',
    },
  ])(
    'should truncate very long $name to fit within 80 characters',
    ({ sessionTitle, envTitle, expected }) => {
      if (envTitle) {
        vi.stubEnv('CLI_TITLE', envTitle);
      }

      const title = computeTerminalTitle({
        streamingState: StreamingState.Idle,
        isConfirming: false,
        sessionTitle,
        useDynamicTitle: true,
      });

      expect(title.length).toBe(80);
      expect(title).toContain(expected);
      expect(title).toContain('… | Ready');
    },
  );

  // 【補足】旧形式でも括弧内のセッション名を切り詰め、閉じ括弧 ')' を残すこと。
  it('should truncate a long session title when useDynamicTitle is false', () => {
    const longSessionTitle = 'C'.repeat(100);
    const title = computeTerminalTitle({
      streamingState: StreamingState.Responding,
      isConfirming: false,
      sessionTitle: longSessionTitle,
      useDynamicTitle: false,
    });

    expect(title.length).toBe(80);
    expect(title).toContain(`${BRAND_CLI_NAME} (CCCCC`);
    expect(title).toContain('…)');
  });

  // 【補足】仮タイトル: AI がセッション名を付けるまでの間、ユーザーが送信したプロンプトから
  // 改行・制御文字・余分な空白を除いた 1 行のタイトルを作る。
  it('creates a compact provisional title from the submitted prompt', () => {
    expect(
      createProvisionalTerminalTitle(
        '  Fix terminal\nwindow\x07 titles across platforms  ',
      ),
    ).toBe('Fix terminal window titles across platforms');
  });

  // 【補足】仮タイトルは状態表示の余地を残すため最大 60 文字（末尾 '…'）に切り詰める。
  it('truncates provisional titles to leave room for status text', () => {
    const title = createProvisionalTerminalTitle('A'.repeat(100));

    expect(title).toHaveLength(60);
    expect(title?.endsWith('…')).toBe(true);
  });
});
