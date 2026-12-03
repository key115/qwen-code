/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { HooksDisabledStep } from './HooksDisabledStep.js';

// 【補足】このファイルの役割:
// 設定 disableAllHooks によりフック機能全体が無効化されているとき、/hooks ダイアログが
// 代わりに表示する案内画面（HooksDisabledStep.tsx）のテスト。設定済みフック件数
// （単数形/複数形/0 件/大きな数）、無効化中に何が起きないかの説明、再有効化の方法
// （settings.json の disableAllHooks を変更）、Esc ヒントが表示されることを検証する。

// Mock i18n module
// （訳）i18n モジュールをモック化する。
// 【補足】件数を埋め込む翻訳キー（{{count}}）だけは補間した文字列を返し、それ以外はキーをそのまま返す。
vi.mock('../../../i18n/index.js', () => ({
  t: vi.fn((key: string, options?: { count?: string }) => {
    // Handle pluralization
    // （訳）単数形/複数形の出し分けを処理する。
    if (key === '{{count}} configured hook' && options?.count) {
      return `${options.count} configured hook`;
    }
    if (key === '{{count}} configured hooks' && options?.count) {
      return `${options.count} configured hooks`;
    }
    // Handle interpolation for main message
    // （訳）本文メッセージへの値の埋め込み（補間）を処理する。
    if (
      key ===
        'All hooks are currently disabled. You have {{count}} that are not running.' &&
      options?.count
    ) {
      return `All hooks are currently disabled. You have ${options.count} that are not running.`;
    }
    return key;
  }),
}));

// Mock semantic-colors
// （訳）配色テーマ（semantic-colors）をモック化し、固定の色名を返す。
vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'white',
      secondary: 'gray',
    },
    status: {
      warning: 'yellow',
      error: 'red',
      success: 'green',
    },
  },
}));

describe('HooksDisabledStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render disabled title', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={2} />,
    );

    expect(lastFrame()).toContain('Hook Configuration - Disabled');
  });

  // 【補足】件数表示のテスト群: 2 件 → 複数形、1 件 → 単数形、0 件 → 複数形（英語の規則どおり）。
  it('should show configured hooks count', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={2} />,
    );

    expect(lastFrame()).toContain('2 configured hooks');
  });

  it('should show singular form for single hook', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={1} />,
    );

    expect(lastFrame()).toContain('1 configured hook');
  });

  it('should show zero hooks message', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={0} />,
    );

    expect(lastFrame()).toContain('0 configured hooks');
  });

  // 【補足】無効化中の影響（フックのコマンドが実行されない、StatusLine が表示されない、
  // ツール操作がフックによる検証なしで進む）を説明する箇条書きが表示されること。
  it('should show explanation items', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={2} />,
    );

    const output = lastFrame();
    expect(output).toContain('When hooks are disabled:');
    expect(output).toContain('No hook commands will execute');
    expect(output).toContain('StatusLine will not be displayed');
    expect(output).toContain(
      'Tool operations will proceed without hook validation',
    );
  });

  // 【補足】再有効化の手順として、settings.json の disableAllHooks 設定に触れていること。
  it('should show re-enable instructions', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={2} />,
    );

    expect(lastFrame()).toContain('To re-enable hooks');
    expect(lastFrame()).toContain('disableAllHooks');
    expect(lastFrame()).toContain('settings.json');
  });

  it('should show Esc hint', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={2} />,
    );

    expect(lastFrame()).toContain('Esc to close');
  });

  it('should handle large hook counts', () => {
    const { lastFrame } = render(
      <HooksDisabledStep configuredHooksCount={100} />,
    );

    expect(lastFrame()).toContain('100 configured hooks');
  });
});
