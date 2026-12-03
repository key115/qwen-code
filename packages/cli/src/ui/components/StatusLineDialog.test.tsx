/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /statusline コマンドで開くステータスライン設定ダイアログ（StatusLineDialog.tsx）のテスト。
// ダイアログではプリセット項目（モデル名・git ブランチ・コンテキスト使用率など。statusLinePresets.ts の
// STATUS_LINE_PRESET_ITEMS）を検索・複数選択し、Enter で settings.json の ui.statusLine に保存する。
// 検証観点: (1) 一覧とプレビューの描画、(2) 保存先スコープ（user / workspace）の決定、
// (3) 既存設定の保持、(4) 検索入力とキー操作、(5) 端末の高さ・幅に応じたレイアウト切り替え。
import { act, type ComponentProps } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LoadedSettings, SettingScope } from '../../config/settings.js';
import type { UIState } from '../contexts/UIStateContext.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { MessageType, StreamingState } from '../types.js';
import { STATUS_LINE_PRESET_ITEMS } from '../statusLinePresets.js';
import { StatusLineDialog } from './StatusLineDialog.js';

// 【補足】一時ディレクトリに 4 層（system / system-defaults / user / workspace）の空設定を持つ LoadedSettings を作る。
// 実ファイルパスを持たせることで、保存処理（setValue → ファイル書き込み）を実際に動かしても他テストに影響しない。
function createSettings(): LoadedSettings {
  const dir = mkdtempSync(path.join(tmpdir(), 'qwen-statusline-'));
  return new LoadedSettings(
    {
      settings: {},
      originalSettings: {},
      path: path.join(dir, 'system-settings.json'),
    },
    {
      settings: {},
      originalSettings: {},
      path: path.join(dir, 'system-defaults.json'),
    },
    {
      settings: {},
      originalSettings: {},
      path: path.join(dir, 'user-settings.json'),
    },
    {
      settings: {},
      originalSettings: {},
      path: path.join(dir, 'workspace-settings.json'),
    },
    true,
    new Set(),
  );
}

// 【補足】プレビュー表示に必要な Config のメソッドだけを持つ最小スタブ。`as Config` で型を合わせている
// （TypeScript の型アサーション。Java のキャストと違い実行時チェックは行われない）。
const config = {
  getCliVersion: () => '1.2.3',
  getModel: () => 'qwen3-code-plus',
  getModelDisplayName: () => 'Qwen3 Code Plus',
  getTargetDir: () => '/repo/project',
  getContentGeneratorConfig: () => ({
    contextWindowSize: 1000,
    reasoning: { effort: 'high' },
  }),
} as Config;

// 【補足】プレビュー描画に使う UI 状態のスタブ。コンテキスト使用量 250 / ウィンドウ 1000 = 25% 使用、などの計算元になる。
const uiState = {
  currentModel: 'qwen3-code-plus',
  branchName: 'feature/pr-4087-statusline',
  streamingState: StreamingState.Idle,
  sessionStats: {
    sessionId: 'session-123',
    lastPromptTokenCount: 250,
    metrics: {
      models: {},
      files: { totalLinesAdded: 12, totalLinesRemoved: 3 },
    },
  },
} as UIState;

// 【補足】ComponentProps<typeof X> で、コンポーネント X が受け取る props の型を取り出す TypeScript の型ユーティリティ。
type DialogProps = ComponentProps<typeof StatusLineDialog>;

// 【補足】キー入力を処理するため KeypressProvider で包んだダイアログ要素を作る。overrides で任意の props を上書きできる。
function dialog(overrides: Partial<DialogProps> = {}) {
  return (
    <KeypressProvider kittyProtocolEnabled={false}>
      <StatusLineDialog
        settings={createSettings()}
        config={config}
        uiState={uiState}
        addItem={vi.fn()}
        onClose={vi.fn()}
        availableTerminalHeight={18}
        {...overrides}
      />
    </KeypressProvider>
  );
}

// 【補足】ダイアログを描画する。columns を指定した場合は仮想 stdout の列数を書き換えて再描画し、狭い端末幅を再現する。
function renderDialog(overrides: Partial<DialogProps> = {}, columns?: number) {
  const ui = dialog(overrides);
  const result = render(ui);
  if (columns !== undefined) {
    Object.defineProperty(result.stdout, 'columns', { value: columns });
    result.rerender(ui);
  }
  return result;
}

describe('StatusLineDialog', () => {
  // 【補足】初期表示: タイトル・検索欄・全プリセット項目が優先度順に並び、プレビューにモデル名と推論レベルが出ることを確認。
  it('renders a searchable preset picker with preview', () => {
    const { lastFrame } = renderDialog({ availableTerminalHeight: 25 });

    expect(lastFrame()).toContain('Configure Status Line');
    expect(lastFrame()).toContain('Type to search');
    const frame = lastFrame() ?? '';
    expect(frame).toContain('model-with-reasoning');
    expect(frame).toContain('model-only');
    expect(frame).toContain('git-branch');
    expect(frame).toContain('context-remaining');
    expect(frame).toContain('current-dir');
    expect(frame.indexOf('project-name')).toBeLessThan(
      frame.indexOf('git-branch'),
    );
    expect(frame.indexOf('git-branch')).toBeLessThan(
      frame.indexOf('model-with-reasoning'),
    );
    expect(frame.indexOf('model-with-reasoning')).toBeLessThan(
      frame.indexOf('model-only'),
    );
    expect(frame.indexOf('model-only')).toBeLessThan(
      frame.indexOf('context-remaining'),
    );
    expect(frame.indexOf('context-remaining')).toBeLessThan(
      frame.indexOf('current-dir'),
    );
    expect(lastFrame()).toContain('Preview');
    expect(lastFrame()).toContain('Qwen3 Code Plus high');
  });

  // 【補足】Enter（'\r'）で保存すると、(1) user スコープの設定に書き込まれ、(2) INFO メッセージが履歴に追加され、
  // (3) チャット記録サービスに /statusline の結果として記録され、(4) onSaved/onClose が呼ばれることを確認する。
  // stdin.write の後の setTimeout(0) 待ちは、React の状態更新と Ink の再描画を 1 ティック進めるため。
  it('persists selected presets on enter', async () => {
    const settings = createSettings();
    const addItem = vi.fn();
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const recordSlashCommand = vi.fn();
    const recordingConfig = {
      ...config,
      getChatRecordingService: () => ({ recordSlashCommand }),
    } as unknown as Config;
    const { stdin } = renderDialog({
      settings,
      config: recordingConfig,
      addItem,
      onSaved,
      onClose,
    });

    act(() => {
      stdin.write('\r');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(settings.merged.ui?.statusLine).toEqual({
      type: 'preset',
      useThemeColors: true,
      items: [
        'project-name',
        'git-branch',
        'model-with-reasoning',
        'context-used',
      ],
    });
    expect(
      settings.forScope(SettingScope.User).settings.ui?.statusLine,
    ).toEqual(settings.merged.ui?.statusLine);
    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'Status line preset saved to user settings.',
      },
      expect.any(Number),
    );
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/statusline',
      outputHistoryItems: [
        {
          type: MessageType.INFO,
          text: 'Status line preset saved to user settings.',
        },
      ],
    });
    expect(onSaved).toHaveBeenCalledWith(settings.merged.ui?.statusLine);
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】項目のチェックを外して付け直しても、保存される順序は選択した順ではなくプリセットの優先度順になることを確認。
  // （'j' で 3 つ下へ移動し、スペースで 2 回トグル = 外して付け直す）
  it('keeps preset priority order after an item is toggled off and on', async () => {
    const settings = createSettings();
    const { stdin, lastFrame } = renderDialog({ settings });

    const press = async (input: string) => {
      act(() => {
        stdin.write(input);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    await press('j');
    await press('j');
    await press('j');
    await press(' ');
    await press(' ');

    expect(lastFrame()).toContain(
      '\u279c project · git:(feature/pr-4087-statusline) · Qwen3 Code Plus high · 1.0k Context 25% used',
    );

    await press('\r');

    expect(settings.merged.ui?.statusLine).toEqual({
      type: 'preset',
      useThemeColors: true,
      items: [
        'project-name',
        'git-branch',
        'model-with-reasoning',
        'context-used',
      ],
    });
  });

  // 【補足】既存設定が workspace スコープにある場合、保存先も workspace になり（user 側には書かない）、
  // hideContextIndicator（コンテキスト使用率表示を隠すか）の値が true/false どちらでも引き継がれることを確認。
  // it.each は引数配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s は引数で置換される。
  it.each([false, true])(
    'saves hideContextIndicator=%s back to the effective workspace scope',
    async (hideContextIndicator) => {
      const settings = createSettings();
      settings.workspace.settings.ui = {
        statusLine: {
          type: 'preset',
          useThemeColors: false,
          items: ['model'],
          hideContextIndicator,
        },
      };
      settings.workspace.originalSettings.ui = settings.workspace.settings.ui;
      settings.recomputeMerged();
      const addItem = vi.fn();
      const { stdin } = renderDialog({ settings, addItem });

      act(() => {
        stdin.write('\r');
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(settings.forScope(SettingScope.User).settings.ui).toBeUndefined();
      expect(settings.forScope(SettingScope.Workspace).settings.ui).toEqual({
        statusLine: {
          type: 'preset',
          useThemeColors: false,
          items: ['model'],
          hideContextIndicator,
        },
      });
      expect(addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Status line preset saved to workspace settings.',
        },
        expect.any(Number),
      );
    },
  );

  // 【補足】type: 'command'（外部コマンドで表示を作るモード）から preset に切り替えて保存しても、
  // 明示的に設定されていた hideContextIndicator: false が失われないことを確認。
  it('preserves an explicit command indicator setting when saving a preset', async () => {
    const settings = createSettings();
    settings.workspace.settings.ui = {
      statusLine: {
        type: 'command',
        command: 'echo status',
        hideContextIndicator: false,
      },
    };
    settings.workspace.originalSettings.ui = settings.workspace.settings.ui;
    settings.recomputeMerged();
    const { stdin } = renderDialog({ settings });

    act(() => {
      stdin.write('\r');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      settings.forScope(SettingScope.Workspace).settings.ui?.statusLine,
    ).toHaveProperty('hideContextIndicator', false);
  });

  // 【補足】user スコープにだけある設定（hideContextIndicator: true）が、workspace への保存時に
  // workspace 側へコピーされないこと（スコープ間の値の漏れ防止）を確認。
  it('does not copy a user override into workspace settings', async () => {
    const settings = createSettings();
    settings.user.settings.ui = {
      statusLine: {
        type: 'preset',
        items: ['model'],
        hideContextIndicator: true,
      },
    };
    settings.workspace.settings.ui = {
      statusLine: {
        type: 'preset',
        items: ['git-branch'],
      },
    };
    settings.recomputeMerged();
    const { stdin } = renderDialog({ settings });

    act(() => {
      stdin.write('\r');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      settings.forScope(SettingScope.Workspace).settings.ui?.statusLine,
    ).not.toHaveProperty('hideContextIndicator');
    expect(
      settings.forScope(SettingScope.User).settings.ui?.statusLine,
    ).toHaveProperty('hideContextIndicator', true);
  });

  // 【補足】検索欄に文字を入力中でも、'j'/'k' はカーソル移動キーとして扱われ検索文字列に追加されないことを確認。
  it('does not append navigation keys to the search query', async () => {
    const { stdin, lastFrame } = renderDialog();

    act(() => {
      stdin.write('m');
      stdin.write('j');
      stdin.write('k');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(lastFrame()).toContain('> m');
    expect(lastFrame()).not.toContain('> mj');
    expect(lastFrame()).not.toContain('> mk');
  });

  // 【補足】区切り線（separator）は選択対象ではないので、検索結果に出てこない（「No preset items match.」になる）ことを確認。
  // vi.waitFor は条件が満たされるまでリトライする非同期待機ヘルパー。
  it('excludes the separator from search results', async () => {
    const { stdin, lastFrame } = renderDialog();

    act(() => stdin.write('separator'));

    await vi.waitFor(() =>
      expect(lastFrame()).toContain('No preset items match.'),
    );
    expect(lastFrame()).not.toMatch(/›\s+─/);
  });

  // 【補足】端末の高さ 16 行以上ならタイトル付きのフルレイアウト、15 行以下ならコンパクトレイアウトになる境界値テスト。
  // どちらの場合も描画行数が利用可能な高さを超えないことも確認する。
  it.each([
    [16, true],
    [15, false],
  ] as const)(
    'uses the expected layout at the %i-row boundary',
    (availableTerminalHeight, hasFullLayout) => {
      const { lastFrame } = renderDialog({ availableTerminalHeight });

      const frame = lastFrame() ?? '';
      expect(frame.split('\n').length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame.includes('Configure Status Line')).toBe(hasFullLayout);
    },
  );

  // 【補足】高さ 5 行のような中間的な狭さでも、行数を超えずに項目一覧を表示することを確認。
  it('uses every available row in an intermediate compact layout', () => {
    const { lastFrame } = renderDialog({ availableTerminalHeight: 5 });

    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(5);
    expect(lastFrame()).toContain('model-with-reasoning');
  });

  // 【補足】高さ 1 行の極端なレイアウトでも、'j' を項目数ぶん押せば最後の項目（session-id）までたどり着けることを確認。
  it('keeps every option reachable in a one-line layout', async () => {
    const { stdin, lastFrame } = renderDialog({ availableTerminalHeight: 1 });

    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(1);
    expect(lastFrame()).not.toContain('Configure Status Line');

    for (let i = 0; i < STATUS_LINE_PRESET_ITEMS.length; i++) {
      act(() => {
        stdin.write('j');
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(lastFrame()).toMatch(/›.*session-id/);
  });

  // 【補足】フルレイアウトで検索文字列を入力した後にコンパクトレイアウトへ縮むと、検索欄が見えないので
  // 絞り込みを一時的に無効化して全項目を表示し、再びフルレイアウトに戻ると検索文字列と絞り込みが復元されることを確認。
  it('bypasses a hidden query in compact mode and restores it', async () => {
    const settings = createSettings();
    const renderAt = (availableTerminalHeight: number) =>
      dialog({ settings, availableTerminalHeight });
    const { stdin, lastFrame, rerender } = render(renderAt(18));

    act(() => stdin.write('identifier'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lastFrame()).toContain('> identifier');
    expect(lastFrame()).toContain('session-id');
    expect(lastFrame()).not.toContain('project-name');

    rerender(renderAt(15));
    expect(lastFrame()).not.toContain('Type to search');
    expect(lastFrame()).toContain('project-name');

    rerender(renderAt(18));
    expect(lastFrame()).toContain('> identifier');
    expect(lastFrame()).toContain('session-id');
    expect(lastFrame()).not.toContain('project-name');
  });

  // 【補足】コンパクトレイアウトでも Escape（'\u001b'）でダイアログを閉じられることを確認する。
  it('closes on escape in the compact layout', async () => {
    // Below the full-layout threshold, query input and backspace are gated
    // off and MultiSelect has no escape handling of its own — the
    // fall-through to onClose() is the dialog's only dismissal path.
    //
    // 日本語
    // フルレイアウトの閾値未満では、検索入力とバックスペースは無効化されており、MultiSelect 自体も
    // Escape を処理しない。そのため onClose() へのフォールスルーがダイアログを閉じる唯一の手段になる。
    const onClose = vi.fn();
    const { stdin } = renderDialog({
      onClose,
      availableTerminalHeight: 5,
    });

    act(() => {
      stdin.write('\u001b');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】端末幅 10 列という極端に狭い状態でも、高さの予算（20 行）を超えて折り返さないことを確認。
  it('stays within the height budget at 10 columns', () => {
    const { lastFrame, unmount } = renderDialog(
      { availableTerminalHeight: 20 },
      10,
    );
    try {
      expect(lastFrame()).toContain('[x]');
      expect((lastFrame() ?? '').split('\n').length).toBeLessThanOrEqual(20);
    } finally {
      unmount();
    }
  });

  // 【補足】空プレビュー時の代替テキストが狭い幅で折り返されず切り詰められることを確認（行数が増えてレイアウトが崩れるのを防ぐ）。
  it('truncates the empty-preview fallback at narrow widths', () => {
    // With nothing selected the preview renders a 48-cell fallback text;
    // at 50 columns (46-cell content area) it must truncate, not wrap.
    //
    // 日本語
    // 何も選択していないとプレビューには 48 セル幅の代替テキストが表示される。
    // 50 列（内容領域は 46 セル）ではそれが折り返さず、切り詰められなければならない。
    const settings = createSettings();
    settings.user.settings.ui = {
      statusLine: { type: 'preset', useThemeColors: false, items: [] },
    };
    settings.recomputeMerged();
    const narrowUiState = { ...uiState, mainAreaWidth: 50 };
    const { lastFrame, unmount } = renderDialog(
      { settings, uiState: narrowUiState, availableTerminalHeight: 20 },
      50,
    );
    try {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Select at least one item');
      expect(frame.split('\n').length).toBeLessThanOrEqual(20);
    } finally {
      unmount();
    }
  });
});
