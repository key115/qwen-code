/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
} from '@qwen-code/qwen-code-core';
import { HooksListStep } from './HooksListStep.js';
import type { HookEventDisplayInfo } from './types.js';

// 【補足】このファイルの役割:
// /hooks 管理ダイアログの最初の画面「フックイベント一覧」（HooksListStep.tsx）のテスト。
// 各イベント（PreToolUse, PostToolUse 等）の行に短い説明と設定済みフック件数を出すこと、
// 空状態、読み取り専用である旨と settings.json での編集案内、
// 再読み込みの案内（hooksReloadable が true のときだけ）、キー操作のヒント、
// 選択矢印、件数に応じた番号の右寄せ（' 1.' と '10.'）を検証する。

// 【補足】i18n のモック。件数入りの文言（単数/複数）だけ補間し、他はキーをそのまま返す。
vi.mock('../../../i18n/index.js', () => ({
  t: vi.fn((key: string, options?: { count?: string }) => {
    if (key === '{{count}} hook configured' && options?.count) {
      return `${options.count} hook configured`;
    }
    if (key === '{{count}} hooks configured' && options?.count) {
      return `${options.count} hooks configured`;
    }
    return key;
  }),
}));

vi.mock('../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 120, rows: 24 })),
}));

vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'white',
      secondary: 'gray',
      accent: 'cyan',
    },
    status: {
      success: 'green',
      error: 'red',
    },
  },
}));

describe('HooksListStep', () => {
  // 【補足】指定イベントに configCount 件の command フックを持つ表示情報を作る。
  // フックがあれば '*' マッチャーの 1 グループにまとめ、0 件ならグループ自体を空にする。
  // `Array(n).fill(null).map(...)` は長さ n の配列を作って各要素を生成する定番の書き方。
  const createMockHookInfo = (
    event: HookEventName,
    configCount = 0,
  ): HookEventDisplayInfo => {
    const configs = Array(configCount)
      .fill(null)
      .map((_, i) => ({
        config: {
          command: `hook-${i}`,
          type: HookType.Command as const,
        },
        source: HooksConfigSource.User,
        sourceDisplay: 'User Settings',
        matcher: '*',
        enabled: true,
      }));
    return {
      event,
      shortDescription: `Description for ${event}`,
      description: `Detailed description for ${event}`,
      exitCodes: [
        { code: 0, description: 'Success' },
        { code: 2, description: 'Block' },
      ],
      matcherGroups: configs.length > 0 ? [{ matcher: '*', configs }] : [],
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render empty state when no hooks', () => {
    const { lastFrame } = render(
      <HooksListStep hooks={[]} selectedIndex={0} hooksReloadable />,
    );

    expect(lastFrame()).toContain('No hook events found');
  });

  it('should render list of hooks', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse),
      createMockHookInfo(HookEventName.PostToolUse),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('Hooks');
    expect(output).toContain(HookEventName.PreToolUse);
    expect(output).toContain(HookEventName.PostToolUse);
  });

  // 【補足】フックが設定されたイベントには件数「(3)」を表示し、0 件のイベントには「(0)」を出さないこと。
  it('should show config count for hooks with configs', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse, 3),
      createMockHookInfo(HookEventName.PostToolUse, 0),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('(3)');
    expect(output).not.toContain('(0)');
  });

  it('should show singular form for single hook', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse, 1),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('1 hook configured');
  });

  it('should show read-only message', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('read-only');
    expect(output).toContain('settings.json');
  });

  // 【補足】hooksReloadable のとき、「メニューを開き直すとフック定義を再読み込みする」ことと、
  // 「フックの制御設定と HTTP セキュリティ設定は再起動が必要」なことを案内すること。
  // 文言が端末幅で折り返される可能性があるため、空白類を 1 つの空白にまとめてから比較している。
  it('explains how to reload definitions and which settings require a restart', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const flattened = lastFrame()?.replace(/\s+/g, ' ');
    expect(flattened).toContain('Reopen this menu to reload hook definitions.');
    expect(flattened).toContain(
      'Hook controls and HTTP security settings require a restart.',
    );
  });

  // 【補足】再読み込みできるフックシステムが無い（hooksReloadable=false）ときは、
  // 実行できない操作を案内しないよう再読み込みの文言を省くこと。読み取り専用の案内は残す。
  it('omits the reload notice when no hook system can reload', () => {
    const hooks = [createMockHookInfo(HookEventName.PreToolUse)];
    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable={false} />,
    );

    expect(lastFrame()).toContain('read-only');
    expect(lastFrame()).not.toContain('Reopen this menu');
  });

  it('should show keyboard hints', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('Enter to select');
    expect(output).toContain('Esc to cancel');
  });

  it('should show selection indicator for first item', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse),
      createMockHookInfo(HookEventName.PostToolUse),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('❯');
  });

  it('should display hook short descriptions', () => {
    const hooks: HookEventDisplayInfo[] = [
      createMockHookInfo(HookEventName.PreToolUse),
    ];

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain('Description for PreToolUse');
  });

  // 【補足】項目が 10 件あると番号の桁数が 2 になるので、1 桁の番号は ' 1.' のように
  // 左に空白を詰めて桁をそろえること。イベント名は '0'〜'9' のダミー文字列を HookEventName として使う。
  it('should pad index numbers based on total count', () => {
    const hooks: HookEventDisplayInfo[] = Array(10)
      .fill(null)
      .map((_, i) => createMockHookInfo(`${i}` as HookEventName));

    const { lastFrame } = render(
      <HooksListStep hooks={hooks} selectedIndex={0} hooksReloadable />,
    );

    const output = lastFrame();
    expect(output).toContain(' 1.');
    expect(output).toContain('10.');
  });
});
