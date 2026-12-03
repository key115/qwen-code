/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import React, { act } from 'react';
import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import { Help } from './Help.js';
import type { SlashCommand } from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import type { HelpTab } from '../contexts/UIActionsContext.js';

// 【補足】このファイルの役割: Help コンポーネント（/help や「?」で開くヘルプ画面）の単体テスト。
// ヘルプは general（一般・ショートカット）/ commands（組み込みコマンド）/ custom-commands
// （スキル・カスタム・プラグイン・MCP 由来のコマンド）の 3 タブ構成で、
// Tab/Shift+Tab でのタブ切り替え、↑↓/PageUp/PageDown でのスクロール、Esc での終了を持つ。
// テストでは各タブの表示内容（隠しコマンドの除外、出所ラベル、並び順）とキー操作を検証する。

// 【補足】テスト用のスラッシュコマンド一覧。出所（source）と種別（kind）を一通り揃え、
// どのタブに振り分けられるかを確認できるようにしている。hidden: true のコマンドや
// 隠しサブコマンド（hidden-child）はヘルプに出てはいけない。
const mockCommands: readonly SlashCommand[] = [
  {
    name: 'test',
    description: 'A test command',
    kind: CommandKind.BUILT_IN,
    source: 'builtin-command',
    sourceLabel: 'Built-in',
    supportedModes: ['interactive'],
    argumentHint: '[value]',
    altNames: ['alias-one', 'alias-two'],
  },
  {
    name: 'review',
    description: 'Review changed code',
    kind: CommandKind.SKILL,
    source: 'bundled-skill',
    sourceLabel: 'Skill',
    supportedModes: ['interactive', 'non_interactive', 'acp'],
    argumentHint: '[pr-number]',
    modelInvocable: true,
  },
  {
    name: 'custom',
    description: 'A custom command',
    kind: CommandKind.FILE,
    source: 'skill-dir-command',
    sourceLabel: 'Custom',
    sourceDetail: 'custom',
  },
  {
    name: 'plugin-cmd',
    description: 'A plugin command',
    kind: CommandKind.FILE,
    source: 'plugin-command',
    sourceLabel: 'Plugin: demo',
  },
  {
    name: 'mcp-prompt',
    description: 'An MCP prompt',
    kind: CommandKind.MCP_PROMPT,
    source: 'mcp-prompt',
    sourceLabel: 'MCP: demo',
  },
  {
    name: 'hidden',
    description: 'A hidden command',
    hidden: true,
    kind: CommandKind.BUILT_IN,
    source: 'builtin-command',
  },
  {
    name: 'parent',
    description: 'A parent command',
    kind: CommandKind.BUILT_IN,
    source: 'builtin-command',
    sourceLabel: 'Built-in',
    subCommands: [
      {
        name: 'visible-child',
        description: 'A visible child command',
        kind: CommandKind.BUILT_IN,
      },
      {
        name: 'hidden-child',
        description: 'A hidden child command',
        hidden: true,
        kind: CommandKind.BUILT_IN,
      },
    ],
  },
];

// 【補足】キー入力の購読者を保持する集合。下の vi.mock で KeypressContext を差し替え、
// Help が subscribe したハンドラーをここに溜める。sendKey() で全ハンドラーへ疑似キーを配る。
// 本物の KeypressContext は stdin の生バイト列を解析するが、テストではキー名を直接渡せて簡単になる。
const keypressSubscribers = new Set<(key: KeypressTestKey) => void>();
type KeypressTestKey = {
  name: string;
  shift?: boolean;
};

vi.mock('../contexts/KeypressContext.js', () => ({
  useKeypressContext: () => ({
    subscribe: (handler: (key: KeypressTestKey) => void) => {
      keypressSubscribers.add(handler);
    },
    unsubscribe: (handler: (key: KeypressTestKey) => void) => {
      keypressSubscribers.delete(handler);
    },
  }),
}));

// 【補足】疑似キー入力を送るヘルパー。act() で包むのは、ハンドラー内で起きる React の状態更新を
// 確実に画面へ反映させてから次のアサーションに進むため。
function sendKey(key: KeypressTestKey) {
  act(() => {
    for (const handler of keypressSubscribers) {
      handler(key);
    }
  });
}

// 【補足】対話モードの Help を動かすためのテスト用ラッパー（ハーネス）。Help 自体は
// activeTab を外から受け取る「制御されたコンポーネント（controlled component）」なので、
// useState でタブ状態を持ち、onTabChange で更新する親の役を演じる。
const InteractiveHelpHarness = ({
  onClose,
  commands = mockCommands,
  initialTab = 'general',
}: {
  onClose: () => void;
  commands?: readonly SlashCommand[];
  initialTab?: HelpTab;
}) => {
  const [tab, setTab] = React.useState<HelpTab>(initialTab);
  return (
    <Help
      commands={commands}
      width={130}
      activeTab={tab}
      onTabChange={setTab}
      onClose={onClose}
      isInteractive
    />
  );
};

describe('Help Component', () => {
  // 【補足】既定では general タブが開き、3 つのタブ名・ショートカット一覧・
  // 「Esc to cancel」が表示されることを確認する。
  it('renders Claude Code style tabs and the general page by default', () => {
    const { lastFrame } = render(<Help commands={mockCommands} width={100} />);
    const output = lastFrame();

    expect(output).toContain('Qwen Code');
    expect(output).toContain('general');
    expect(output).toContain('commands');
    expect(output).toContain('custom-commands');
    expect(output).toContain('Shortcuts');
    expect(output).toContain('Esc to cancel');
    expect(output).not.toContain('/help commands');
  });

  // 【補足】commands タブには組み込みコマンドだけを出す（引数ヒント・対応モード・
  // 表示可能なサブコマンド付き）。隠しコマンドやカスタムコマンドは出さない。
  it('renders built-in commands in the commands tab without custom command clutter', () => {
    const { lastFrame } = render(
      <Help commands={mockCommands} width={110} activeTab="commands" />,
    );
    const output = lastFrame();

    expect(output).toContain('Built-in Commands');
    expect(output).toContain('/test [value]');
    expect(output).toContain('[interactive]');
    expect(output).toContain('/parent');
    expect(output).toContain('visible-child');
    expect(output).not.toContain('hidden-child');
    expect(output).not.toContain('/hidden');
    expect(output).not.toContain('/custom');
  });

  // 【補足】custom-commands タブには、同梱スキル・カスタム・プラグイン・MCP 由来のコマンドを
  // 見出し別に出し、出所ラベル（[Skill] 等）、全モード対応（[all]）、モデルからも呼べる
  // （[model]: modelInvocable）印を付ける。組み込みコマンドは出さない。
  it('renders custom, skill, plugin, and MCP commands in the custom tab', () => {
    const { lastFrame } = render(
      <Help commands={mockCommands} width={130} activeTab="custom-commands" />,
    );
    const output = lastFrame();

    expect(output).toContain('Bundled Skills');
    expect(output).toContain('Custom Commands');
    expect(output).toContain('Plugin Commands');
    expect(output).toContain('MCP Commands');
    expect(output).toContain('/review [pr-number]');
    expect(output).toContain('[Skill]');
    expect(output).toContain('[all]');
    expect(output).toContain('[model]');
    expect(output).toContain('/custom');
    expect(output).toContain('[Custom]');
    expect(output).toContain('/plugin-cmd');
    expect(output).toContain('[Plugin]');
    expect(output).toContain('/mcp-prompt');
    expect(output).toContain('[MCP]');
    expect(output).not.toContain('/test');
  });

  it('orders help commands alphabetically regardless of completionPriority', () => {
    // Skill priority is scoped to the /skills listing; /help intentionally
    // stays alphabetical so a high-priority skill can't push a built-in
    // command around in the help view.
    // スキルの優先度（completionPriority）は /skills 一覧の中だけで効く。/help は意図的に
    // アルファベット順のままにし、優先度の高いスキルがヘルプ画面で組み込みコマンドの
    // 位置を動かせないようにしている。
    const commands: SlashCommand[] = [
      {
        name: 'alpha',
        description: 'Default priority skill',
        kind: CommandKind.SKILL,
        source: 'bundled-skill',
        sourceLabel: 'Skill',
      },
      {
        name: 'zeta',
        description: 'High priority skill',
        kind: CommandKind.SKILL,
        source: 'bundled-skill',
        sourceLabel: 'Skill',
        completionPriority: 100,
      },
      {
        name: 'beta',
        description: 'Default priority skill',
        kind: CommandKind.SKILL,
        source: 'bundled-skill',
        sourceLabel: 'Skill',
      },
    ];

    const { lastFrame } = render(
      <Help commands={commands} width={130} activeTab="custom-commands" />,
    );
    const output = lastFrame() ?? '';

    expect(output.indexOf('/alpha')).toBeLessThan(output.indexOf('/beta'));
    expect(output.indexOf('/beta')).toBeLessThan(output.indexOf('/zeta'));
  });

  // 【補足】Tab で次のタブ、Shift+Tab で前のタブに移ることを確認する。
  it('switches tabs with Tab and Shift+Tab when interactive', () => {
    const onClose = vi.fn();
    const { lastFrame } = render(<InteractiveHelpHarness onClose={onClose} />);

    expect(lastFrame()).toContain('Shortcuts');

    sendKey({ name: 'tab' });
    expect(lastFrame()).toContain('Built-in Commands');

    sendKey({ name: 'tab' });
    expect(lastFrame()).toContain('Custom Commands');

    sendKey({ name: 'tab', shift: true });
    expect(lastFrame()).toContain('Built-in Commands');
  });

  // 【補足】画面に収まらない長い一覧（12 件）は、↓ で 1 行ずつ、PageDown/PageUp で
  // ページ単位にスクロールできること。最初は末尾（cmd-11）が見えず、スクロール案内が出る。
  it('scrolls long command lists with the up and down keys', () => {
    const manyCommands: SlashCommand[] = Array.from(
      { length: 12 },
      (_, index): SlashCommand => ({
        name: `cmd-${String(index).padStart(2, '0')}`,
        description: `Command ${index} description`,
        kind: CommandKind.BUILT_IN,
        source: 'builtin-command',
        sourceLabel: 'Built-in',
      }),
    );
    const { lastFrame } = render(
      <InteractiveHelpHarness
        onClose={vi.fn()}
        commands={manyCommands}
        initialTab="commands"
      />,
    );

    expect(lastFrame()).toContain('/cmd-00');
    expect(lastFrame()).not.toContain('/cmd-11');
    expect(lastFrame()).toContain('Use ↑/↓ to scroll');

    sendKey({ name: 'down' });
    sendKey({ name: 'down' });
    expect(lastFrame()).not.toContain('/cmd-00');

    sendKey({ name: 'pagedown' });
    expect(lastFrame()).toContain('/cmd-11');

    sendKey({ name: 'pageup' });
    expect(lastFrame()).toContain('/cmd-00');
  });

  // 【補足】タブを切り替えたらスクロール位置を先頭に戻すこと。戻さないと、
  // 新しいタブの先頭（skill-00）が見えない状態で開いてしまう。
  it('resets scroll position when switching command tabs', () => {
    const mixedCommands: SlashCommand[] = [
      ...Array.from(
        { length: 12 },
        (_, index): SlashCommand => ({
          name: `builtin-${String(index).padStart(2, '0')}`,
          description: `Built-in ${index} description`,
          kind: CommandKind.BUILT_IN,
          source: 'builtin-command',
          sourceLabel: 'Built-in',
        }),
      ),
      ...Array.from(
        { length: 12 },
        (_, index): SlashCommand => ({
          name: `skill-${String(index).padStart(2, '0')}`,
          description: `Skill ${index} description`,
          kind: CommandKind.SKILL,
          source: 'bundled-skill',
          sourceLabel: 'Skill',
        }),
      ),
    ];
    const { lastFrame } = render(
      <InteractiveHelpHarness
        onClose={vi.fn()}
        commands={mixedCommands}
        initialTab="commands"
      />,
    );

    sendKey({ name: 'pagedown' });
    expect(lastFrame()).not.toContain('/builtin-00');

    sendKey({ name: 'tab' });
    expect(lastFrame()).toContain('/skill-00');
  });

  // 【補足】Esc で onClose が 1 回だけ呼ばれ、ヘルプが閉じられること。
  it('closes with Escape when interactive', () => {
    const onClose = vi.fn();
    render(<InteractiveHelpHarness onClose={onClose} />);

    sendKey({ name: 'escape' });

    expect(onClose).toHaveBeenCalledOnce();
  });
});
