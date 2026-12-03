/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: terminalUtils.ts の getColorDepth()/isLowColorDepth() の単体テスト。
// 端末の色深度（24=TrueColor, 8=256 色）を環境変数（COLORTERM・TERM・STY・TMUX・TERMCAP）から判定し、
// 色数が少ない端末向けの代替表示（InputFrame.tsx などのフォールバック）に切り替えるかを決める。
// 特に GNU screen は COLORTERM=truecolor を受け継いでも実際には 24 ビット色を通さないことがあるため、
// screen 内では 8 に落とす、という例外ルールを中心に検証している。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';
import {
  getColorDepth,
  isLowColorDepth,
  resetAppleTerminalCache,
} from './terminalUtils.js';

describe('terminalUtils', () => {
  const originalGetColorDepth = process.stdout.getColorDepth;

  // 【補足】各テストで process.stdout.getColorDepth を偽関数に差し替えるので、テスト後に本物へ戻す。
  // vi.stubEnv で変えた環境変数と Apple Terminal 判定のキャッシュもここで元に戻す。
  afterEach(() => {
    process.stdout.getColorDepth = originalGetColorDepth;
    resetAppleTerminalCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // 【補足】screen/tmux の外では COLORTERM=truecolor を信用し、stdout が 8 と報告しても 24 を返すこと。
  // （Node.js の getColorDepth() は代替画面などで過小報告することがあるため、環境変数を優先する）
  it('trusts COLORTERM truecolor outside terminal multiplexers', () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('STY', '');
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TERMCAP', '');
    process.stdout.getColorDepth = vi.fn(() => 8);

    expect(getColorDepth()).toBe(24);
    expect(isLowColorDepth()).toBe(false);
  });

  // 【補足】GNU screen 内（STY が設定されている）では、COLORTERM や stdout が 24 と言っても 8 に制限すること。
  it('does not trust forced truecolor inside GNU screen', () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'screen-256color');
    vi.stubEnv('STY', '1234.pts-0.host');
    vi.stubEnv('TMUX', '');
    process.stdout.getColorDepth = vi.fn(() => 24);

    expect(getColorDepth()).toBe(8);
    expect(isLowColorDepth()).toBe(true);
  });

  // 【補足】STY が無い場合（sudo などで環境変数が落ちたとき【推測】）でも、TERMCAP が 'SC|screen|' で
  // 始まれば screen と判定すること。
  it('detects GNU screen from TERMCAP when STY is unavailable', () => {
    vi.stubEnv('COLORTERM', '24bit');
    vi.stubEnv('TERM', 'screen');
    vi.stubEnv('STY', '');
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TERMCAP', 'SC|screen|VT 100/ANSI X3.64 virtual terminal:\\');
    process.stdout.getColorDepth = vi.fn(() => 24);

    expect(getColorDepth()).toBe(8);
    expect(isLowColorDepth()).toBe(true);
  });

  // 【補足】ユーザーが <ブランド接頭辞>SCREEN_TRUECOLOR=1 で明示的に要求した場合は、screen 内でも 24 を許すこと。
  // BRAND_FIXED_ENV_PREFIX は製品名に応じた環境変数の接頭辞（core/src/config/brand.ts で定義）。
  it('allows GNU screen truecolor when explicitly requested', () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'screen-256color');
    vi.stubEnv('STY', '1234.pts-0.host');
    vi.stubEnv(`${BRAND_FIXED_ENV_PREFIX}SCREEN_TRUECOLOR`, '1');
    process.stdout.getColorDepth = vi.fn(() => 8);

    expect(getColorDepth()).toBe(24);
  });
});
