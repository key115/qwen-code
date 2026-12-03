/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <DialogManager />（DialogManager.tsx）のテスト。
// DialogManager は UIState のフラグ（isAuthDialogOpen, isOutputStyleDialogOpen など）を見て、
// 今開くべきダイアログ（認証プロバイダー選択、出力スタイル選択、プロジェクトのフック承認、
// プロバイダー更新の確認など）を 1 つ選んで描画する振り分け役。
// 各ダイアログが端末の高さに収まるか、正しいデータ（セッションで読み込んだ選択肢）を使うか、
// キューされた次のダイアログが前回の選択状態を引き継がないか、を検証する。
import { describe, expect, it, vi } from 'vitest';
import type { Config, OutputStyleDefinition } from '@qwen-code/qwen-code-core';
import { BUILT_IN_OUTPUT_STYLES } from '@qwen-code/qwen-code-core';
import { renderWithProviders, withProviders } from '../../test-utils/render.js';
import { DialogManager } from './DialogManager.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';

// 【補足】プロジェクト側で定義されたカスタムの出力スタイル（応答の書き方の指示）のテストデータ。
const CUSTOM_STYLE: OutputStyleDefinition = {
  name: 'Reviewer',
  source: 'project',
  description: 'Reviews without editing',
  keepCodingInstructions: false,
  prompt: 'Review only.',
};

// 【補足】DialogManager が参照する UIState の既定値。overrides で開くダイアログを指定する。
const createUIState = (overrides: Partial<UIState>): UIState =>
  ({
    constrainHeight: false,
    terminalHeight: 40,
    staticExtraHeight: 0,
    mainAreaWidth: 100,
    auth: {},
    confirmUpdateExtensionRequests: [],
    settingInputRequests: [],
    pluginChoiceRequests: [],
    ...overrides,
  }) as UIState;

// 【補足】UIState と UIActions の Provider で DialogManager を包んだ JSX ツリー。rerender でも使えるよう関数にしている。
const dialogTree = (uiState: UIState) => (
  <UIStateContext.Provider value={uiState}>
    <UIActionsContext.Provider value={{ auth: {} } as UIActions}>
      <DialogManager addItem={vi.fn()} terminalWidth={100} />
    </UIActionsContext.Provider>
  </UIStateContext.Provider>
);

// 【補足】renderWithProviders（test-utils/render.js）は、設定・キー入力など共通の Provider をまとめて付けて描画するヘルパー。
const renderDialogManager = (
  uiState: UIState,
  config: Partial<Config>,
): ReturnType<typeof renderWithProviders> =>
  renderWithProviders(dialogTree(uiState), { config: config as Config });

describe('DialogManager', () => {
  // 【補足】認証プロバイダー選択ダイアログ（Connect a Provider）が、14〜40 行のどの高さでも
  // 選択肢・利用規約の表示を省略せず全体を表示することを確認する。
  // toMatch の正規表現は、「Token Plan or Standard API Key」の行の後に枠線だけの空行が続くこと（レイアウト崩れがないこと）を見ている。
  it.each([14, 24, 40])(
    'keeps the full provider menu at %i rows',
    (terminalHeight) => {
      const uiState = createUIState({
        terminalHeight,
        staticExtraHeight: 3,
        auth: { isAuthDialogOpen: true } as UIState['auth'],
      });
      const { lastFrame, unmount } = renderDialogManager(uiState, {
        getAuthType: () => undefined,
        getContentGeneratorConfig: () => ({ model: 'test-model' }),
      });
      try {
        const fullFrame = lastFrame();
        expect(fullFrame).toContain('Connect a Provider');
        expect(fullFrame).toContain('Custom Provider');
        expect(fullFrame).toContain('Terms of Services and Privacy Notice:');
        expect(fullFrame).toMatch(
          /Token Plan or Standard API Key[^\n]*\n│\s*│\n/,
        );
      } finally {
        unmount();
      }
    },
  );
  // The picker's list comes from the hook, which re-reads the style
  // directories on every open; wiring it to the built-ins instead would hide
  // every custom style and mount the rows during the disk read.
  // 日本語
  // 選択画面の一覧はフックから来ており、そのフックは開くたびにスタイルのディレクトリを読み直す。
  // これを組み込みスタイル（built-ins）に直結させてしまうと、カスタムスタイルがすべて隠れ、
  // さらにディスク読み込み中に行が描画されてしまう。
  describe('output style dialog', () => {
    // 【補足】組み込み 5 種に加え、セッションが読み込んだカスタムスタイル（6 番目の Reviewer）が選択肢に出て、
    // 現在のスタイルとして選択（›）されていること。
    it('offers the styles the session loaded, not just the built-ins', () => {
      const { lastFrame } = renderDialogManager(
        createUIState({
          isOutputStyleDialogOpen: true,
          outputStyleChoices: [...BUILT_IN_OUTPUT_STYLES, CUSTOM_STYLE],
        }),
        { getOutputStyle: vi.fn().mockReturnValue(CUSTOM_STYLE) },
      );

      expect(lastFrame()).toContain('› 6. Reviewer');
    });

    // 【補足】選択肢がまだ空（読み込み中）のときは、組み込みスタイルを仮表示せず「読み込み中」の行を出す。
    it('shows the loading row while the catalog is still empty', () => {
      const { lastFrame } = renderDialogManager(
        createUIState({
          isOutputStyleDialogOpen: true,
          outputStyleChoices: [],
        }),
        { getOutputStyle: vi.fn().mockReturnValue(undefined) },
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('Loading output styles…');
      expect(frame).not.toContain('1. default');
    });
  });

  // 【補足】プロジェクトの .qwen/settings.json に定義された未承認のフック（イベント時に実行されるスクリプト）を
  // 承認するダイアログ。フックが 40 個あっても 24 行の端末に収まるよう、先頭だけ表示して残りは「more」と省略する。
  // constrainHeight（高さ制限モード）の有無にかかわらず収まることを確認する。
  describe('project hooks approval dialog', () => {
    it.each([true, false])(
      'keeps the dialog inside a 24-row terminal (constrainHeight: %s)',
      (constrainHeight) => {
        const { lastFrame } = renderDialogManager(
          createUIState({
            constrainHeight,
            terminalHeight: 24,
            isProjectHooksApprovalDialogOpen: true,
            pendingProjectHooks: {
              approval: {
                root: '/r',
                hooks: {},
                resolved: {},
                env: { files: {}, settings: null },
              },
              lines: Array.from({ length: 40 }, (_, i) => `Stop  hook-${i}.sh`),
            },
          }),
          {},
        );

        const frame = lastFrame() ?? '';
        expect(frame.split('\n').length).toBeLessThanOrEqual(24);
        expect(frame).toContain('Untrusted hooks in .qwen/settings.json');
        expect(frame).toContain('hook-0.sh');
        expect(frame).toContain('more (see .qwen/settings.json)');
        expect(frame).toContain('Approve these hooks');
      },
    );
  });

  // 【補足】プロバイダーのモデル一覧に変更があったときに「更新しますか？」と尋ねるプロンプトのテスト。
  // request() は 1 件分の更新要求データを作るヘルパー。
  describe('provider update prompt', () => {
    const request = (id: number, providerLabel: string) => ({
      id,
      entries: [
        {
          providerLabel,
          diff: {
            added: ['new-model'],
            removed: [],
            currentModelAffected: false,
          },
        },
      ],
      onConfirm: vi.fn(),
    });

    // A queued prompt replaces the previous one in the same render, so
    // without a remount it would inherit the row highlighted there.
    // 日本語
    // キューされた次のプロンプトは同じ描画の中で前のプロンプトを置き換えるので、再マウントしないと
    // 前のプロンプトでハイライトされていた行を引き継いでしまう。
    // 【補足】ここでは ↓ キー（'\u001B[B' は下矢印の ANSI シーケンス）を 2 回送って 3 番目を選んだ状態にし、
    // 次の要求に差し替えたときに既定の 1 番目に戻っていることを確認する。vi.waitFor は条件を満たすまで再試行する。
    it('opens the next queued prompt on its default choice', async () => {
      const config = {} as Config;
      const { lastFrame, stdin, rerender } = renderDialogManager(
        createUIState({ providerUpdateRequest: request(1, 'Coding Plan') }),
        config,
      );
      stdin.write('\u001B[B');
      await new Promise((resolve) => setTimeout(resolve, 50));
      stdin.write('\u001B[B');
      await vi.waitFor(() => {
        expect(lastFrame()).toContain('› 3. Remind me later');
      });

      rerender(
        withProviders(
          dialogTree(
            createUIState({ providerUpdateRequest: request(2, 'Token Plan') }),
          ),
          { config },
        ),
      );

      await vi.waitFor(() => {
        expect(lastFrame()).toContain('Token Plan');
        expect(lastFrame()).toContain('› 1. Update all');
      });
    });
  });
});
