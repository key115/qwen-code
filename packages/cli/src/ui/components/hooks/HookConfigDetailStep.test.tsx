/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core';
import { HookConfigDetailStep } from './HookConfigDetailStep.js';
import type { HookEventDisplayInfo, HookConfigDisplayInfo } from './types.js';

// 【補足】このファイルの役割:
// /hooks 管理ダイアログで個々のフック設定を選んだときに表示される詳細画面
// （HookConfigDetailStep.tsx）のテスト。表示される各項目（Event / Type / Source /
// Extension / Command / Name / Desc / Matcher / ヘルプ文 / Esc ヒント）が、
// 設定元（User・Project・Extensions）やイベント種別に応じて正しく出し分けられることを検証する。
// この画面は読み取り専用で、変更・削除は設定ファイルを直接編集するよう案内する。

// 【補足】i18n の t() はキーをそのまま返し、端末サイズ・配色は固定値にして描画を安定させる。
vi.mock('../../../i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));

vi.mock('../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 100, rows: 24 })),
}));

vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'white',
      secondary: 'gray',
      accent: 'cyan',
    },
    border: {
      default: 'gray',
    },
  },
}));

describe('HookConfigDetailStep', () => {
  // 【補足】Stop イベント（応答を締めくくる直前に発火）の表示情報。exitCodes は
  // フックの終了コードごとの意味（0 = 出力非表示、2 = stderr をモデルに見せて会話継続 等）。
  const createMockHookEvent = (): HookEventDisplayInfo => ({
    event: HookEventName.Stop,
    shortDescription: 'Right before Qwen Code concludes its response',
    description: '',
    exitCodes: [
      { code: 0, description: 'stdout/stderr not shown' },
      {
        code: 2,
        description: 'show stderr to model and continue conversation',
      },
      { code: 'Other', description: 'show stderr to user only' },
    ],
    matcherGroups: [],
  });

  // 【補足】command 型フックの表示用設定を作る。設定元・表示名・設定ファイルのパスを差し替えられる。
  const createMockHookConfig = (
    source: HooksConfigSource = HooksConfigSource.User,
    sourceDisplay = 'User Settings',
    sourcePath?: string,
  ): HookConfigDisplayInfo => ({
    config: {
      type: HookType.Command,
      command: '/path/to/hook.sh',
    },
    source,
    sourceDisplay,
    sourcePath,
    enabled: true,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render hook details title', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Hook details');
  });

  it('should render event name', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Event:');
    expect(lastFrame()).toContain(HookEventName.Stop);
  });

  it('should render hook type', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Type:');
    expect(lastFrame()).toContain('command');
  });

  it('should render source for User Settings', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(HooksConfigSource.User);

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Source:');
    expect(lastFrame()).toContain('User Settings');
  });

  // 【補足】設定元が Project の場合は「Local Settings」と表示されること。
  // sourceDisplay には 'User Settings' が入ったままなので、ラベルは sourceDisplay ではなく
  // source（設定元の種別）から決まっていることも間接的に確認できる。
  it('should render source for Local Settings', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(HooksConfigSource.Project);

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Local Settings');
  });

  // 【補足】拡張機能由来のフックは、Source に Extensions と拡張のディレクトリパス（sourcePath）を表示し、
  // 別途「Extension:」欄に拡張名を表示すること（次のテスト）。拡張以外ではこの欄を出さない。
  it('should render source for Extensions with path', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(
      HooksConfigSource.Extensions,
      'ralph-wiggum',
      '/Users/test/.qwen/extensions/ralph-wiggum',
    );

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Extensions');
    expect(lastFrame()).toContain('/Users/test/.qwen/extensions/ralph-wiggum');
  });

  it('should render Extension field for extensions', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(
      HooksConfigSource.Extensions,
      'ralph-wiggum',
    );

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Extension:');
    expect(lastFrame()).toContain('ralph-wiggum');
  });

  it('should not render Extension field for non-extensions', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(HooksConfigSource.User);

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    const output = lastFrame();
    const extensionMatch = output?.match(/Extension:/g);
    expect(extensionMatch).toBeNull();
  });

  it('should render command', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Command:');
    expect(lastFrame()).toContain('/path/to/hook.sh');
  });

  // 【補足】任意項目の name / description は、設定されているときだけ Name: / Desc: 欄に表示される。
  it('should render hook name if present', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
        name: 'My Hook',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Name:');
    expect(lastFrame()).toContain('My Hook');
  });

  it('should render hook description if present', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
        description: 'A test hook',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Desc:');
    expect(lastFrame()).toContain('A test hook');
  });

  it('should render help text', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('To modify or remove this hook');
  });

  it('should render Esc hint', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Esc to go back');
  });

  // 【補足】Matcher 欄のテスト群。マッチャーは「どのツールに対して発火するか」の絞り込み
  // （例: 'Bash' なら Bash ツールのときだけ）。PreToolUse のようにマッチャーを使えるイベントでは
  // 表示し、未指定なら全対象を意味する '*' を表示する。Stop のようにマッチャーを使わない
  // イベントでは、設定に matcher があっても欄自体を表示しない。
  it('should render Matcher field for matcher-capable events', () => {
    const hookEvent = {
      ...createMockHookEvent(),
      event: HookEventName.PreToolUse,
    };
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      matcher: 'Bash',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Matcher:');
    expect(lastFrame()).toContain('Bash');
  });

  it('should render Matcher as * when matcher is missing for matcher-capable events', () => {
    const hookEvent = {
      ...createMockHookEvent(),
      event: HookEventName.PreToolUse,
    };
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Matcher:');
    expect(lastFrame()).toContain('*');
  });

  it('should not render Matcher field for non-matcher events', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      matcher: '*',
      enabled: true,
    };

    const output =
      render(
        <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
      ).lastFrame() ?? '';

    expect(output).not.toContain('Matcher:');
  });

  // 【補足】代表的な複数のイベント種別で、イベント名がそのまま表示されることをループで確認する。
  it('should handle different event types', () => {
    const events = [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.UserPromptSubmit,
      HookEventName.SessionStart,
    ];

    for (const event of events) {
      const hookEvent: HookEventDisplayInfo = {
        event,
        shortDescription: 'Test',
        description: '',
        exitCodes: [],
        matcherGroups: [],
      };
      const hookConfig = createMockHookConfig();

      const { lastFrame } = render(
        <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
      );

      expect(lastFrame()).toContain(event);
    }
  });
});
