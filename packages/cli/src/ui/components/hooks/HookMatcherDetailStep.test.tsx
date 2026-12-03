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
import { HookMatcherDetailStep } from './HookMatcherDetailStep.js';
import type {
  HookConfigDisplayInfo,
  HookEventDisplayInfo,
  HookMatcherDisplayInfo,
} from './types.js';

// 【補足】このファイルの役割:
// /hooks 管理ダイアログで「イベント → マッチャー」と選んだ先の画面
// （HookMatcherDetailStep.tsx）のテスト。見出し「<イベント> - Matcher: <値>」、
// イベントの説明と終了コードの説明（この画面でも表示し続ける）、そのマッチャーに
// 登録されたフック（ハンドラー）の番号付き一覧・選択矢印・空状態を検証する。
// 画面遷移は HooksManagementDialog.tsx が管理し、この部品は渡された props を描画するだけ。

// 【補足】i18n はキーをそのまま返し、端末サイズ・配色は固定値にして描画を安定させる。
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
    status: {
      success: 'green',
      error: 'red',
    },
  },
}));

// 【補足】PreToolUse（ツール実行前）イベントの表示情報。終了コード 2 はツール呼び出しを
// ブロックする、という PreToolUse 固有の意味を持たせている。overrides で一部だけ上書きできる。
function makeEvent(
  overrides: Partial<HookEventDisplayInfo> = {},
): HookEventDisplayInfo {
  return {
    event: HookEventName.PreToolUse,
    shortDescription: 'short',
    description: 'Input to command is JSON of tool call arguments.',
    exitCodes: [
      { code: 0, description: 'stdout/stderr not shown' },
      { code: 2, description: 'show stderr to model and block tool call' },
      {
        code: 'Other',
        description: 'show stderr to user only but continue with tool call',
      },
    ],
    matcherGroups: [],
    ...overrides,
  };
}

// 【補足】マッチャー 'Bash' に属する command 型フックの表示用設定を作る。
function makeConfig(
  command: string,
  source: HooksConfigSource = HooksConfigSource.User,
): HookConfigDisplayInfo {
  return {
    config: { command, type: HookType.Command },
    source,
    sourceDisplay:
      source === HooksConfigSource.User ? 'User Settings' : 'Local Settings',
    matcher: 'Bash',
    enabled: true,
  };
}

describe('HookMatcherDetailStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the "Event - Matcher: <value>" title', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Bash',
      configs: [makeConfig('/x.sh')],
    };

    const { lastFrame } = render(
      <HookMatcherDetailStep
        hookEvent={hookEvent}
        matcherGroup={matcherGroup}
        selectedIndex={0}
      />,
    );

    expect(lastFrame()).toContain(
      `${HookEventName.PreToolUse} - Matcher: Bash`,
    );
  });

  // 【補足】マッチャーが全対象を表す '*' でも、表記を省略せず「Matcher: *」と出すこと。
  it('keeps the "Matcher:" prefix when the matcher is the * fallback', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: '*',
      configs: [makeConfig('/x.sh')],
    };

    const { lastFrame } = render(
      <HookMatcherDetailStep
        hookEvent={hookEvent}
        matcherGroup={matcherGroup}
        selectedIndex={0}
      />,
    );

    expect(lastFrame()).toContain(`${HookEventName.PreToolUse} - Matcher: *`);
  });

  // 【補足】マッチャー詳細画面に進んでも、フックに渡る入力の説明（イベント説明）と
  // 終了コードの意味を表示し続けること。フックを書く人が一番参照したい情報のため。
  it('keeps the event description visible on the matcher detail page', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Bash',
      configs: [makeConfig('/x.sh')],
    };

    const out =
      render(
        <HookMatcherDetailStep
          hookEvent={hookEvent}
          matcherGroup={matcherGroup}
          selectedIndex={0}
        />,
      ).lastFrame() ?? '';

    expect(out).toContain('Input to command is JSON of tool call arguments.');
  });

  it('renders inline exit code descriptions on the matcher detail page', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Bash',
      configs: [makeConfig('/x.sh')],
    };

    const out =
      render(
        <HookMatcherDetailStep
          hookEvent={hookEvent}
          matcherGroup={matcherGroup}
          selectedIndex={0}
        />,
      ).lastFrame() ?? '';

    expect(out).toContain('Exit code 0');
    expect(out).toContain('stdout/stderr not shown');
    expect(out).toContain('Exit code 2');
    expect(out).toContain('show stderr to model and block tool call');
    expect(out).toContain('Other exit codes');
    expect(out).toContain(
      'show stderr to user only but continue with tool call',
    );
  });

  it('renders the handler command for command hooks', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Bash',
      configs: [makeConfig('/check.sh')],
    };

    const { lastFrame } = render(
      <HookMatcherDetailStep
        hookEvent={hookEvent}
        matcherGroup={matcherGroup}
        selectedIndex={0}
      />,
    );

    const out = lastFrame() ?? '';
    expect(out).toContain('[command]');
    expect(out).toContain('/check.sh');
  });

  // 【補足】複数フックが番号付きで並び、それぞれの設定元（User Settings / Local Settings）が
  // 表示されること。マッチャー 'Edit|Write' は正規表現風の「Edit または Write」の指定。
  it('renders multiple handler rows with numbering', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Edit|Write',
      configs: [
        makeConfig('/first.sh'),
        makeConfig('/second.sh', HooksConfigSource.Project),
      ],
    };

    const { lastFrame } = render(
      <HookMatcherDetailStep
        hookEvent={hookEvent}
        matcherGroup={matcherGroup}
        selectedIndex={1}
      />,
    );

    const out = lastFrame() ?? '';
    expect(out).toContain('1.');
    expect(out).toContain('2.');
    expect(out).toContain('/first.sh');
    expect(out).toContain('/second.sh');
    expect(out).toContain('User Settings');
    expect(out).toContain('Local Settings');
  });

  it('places the selection arrow on the selected handler row', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Bash',
      configs: [makeConfig('/first.sh'), makeConfig('/second.sh')],
    };

    const { lastFrame } = render(
      <HookMatcherDetailStep
        hookEvent={hookEvent}
        matcherGroup={matcherGroup}
        selectedIndex={1}
      />,
    );

    const out = lastFrame() ?? '';
    const arrowLine = out.split('\n').find((line) => line.includes('❯'));
    expect(arrowLine).toBeDefined();
    expect(arrowLine).toContain('/second.sh');
  });

  it('renders empty state when the matcher group has no handlers', () => {
    const hookEvent = makeEvent();
    const matcherGroup: HookMatcherDisplayInfo = {
      matcher: 'Bash',
      configs: [],
    };

    const { lastFrame } = render(
      <HookMatcherDetailStep
        hookEvent={hookEvent}
        matcherGroup={matcherGroup}
        selectedIndex={0}
      />,
    );

    const out = lastFrame() ?? '';
    expect(out).toContain('No hooks configured for this matcher');
    expect(out).toContain('Esc to go back');
  });
});
