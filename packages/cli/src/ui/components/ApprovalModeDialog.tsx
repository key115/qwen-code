/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  ApprovalMode,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { getScopeMessageForSetting } from '../../config/dialogScopeUtils.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { ScopeSelector } from './shared/ScopeSelector.js';
import { t } from '../../i18n/index.js';
import {
  formatApprovalModeDescription,
  formatApprovalModeName,
} from '../utils/approvalModeDisplay.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';

// 【補足】このファイルの役割: /approval-mode で開く「承認モード選択ダイアログ」。
// ツール実行時に確認を求めるかどうか（ApprovalMode: plan / default / auto-edit / auto / yolo 等）を選び、
// どのスコープ（User = ユーザー全体の設定 / Workspace = プロジェクト単位の設定）に保存するかも選ばせる。
// Tab で「モード選択」と「スコープ選択」の 2 画面を切り替え、Enter で確定、Esc でキャンセル。
// 主な呼び出し元: components/DialogManager.tsx（onSelect で設定保存と承認モード反映を行う）。
// 後半の行数計算は、端末が低いときでもスクロール矢印やフッターヒントが潰れないようにするためのもの。

interface ApprovalModeDialogProps {
  /** Callback function when an approval mode is selected （承認モードが選ばれたときのコールバック。Esc でキャンセルされた場合は mode が undefined） */
  onSelect: (mode: ApprovalMode | undefined, scope: SettingScope) => void;

  /** The settings object （設定オブジェクト） */
  settings: LoadedSettings;

  /** Current approval mode （現在の承認モード） */
  currentMode: ApprovalMode;

  /** Available terminal height for layout calculations （レイアウト計算に使える端末の高さ） */
  availableTerminalHeight?: number;
}

// 【補足】レイアウト用の定数群（単位はすべて端末の行数）。
// MIN_HEIGHT_* は「この高さ以上あるときだけ、空行（spacer）やフッターヒントを表示する」閾値。
const DEFAULT_MAX_MODE_ITEMS_TO_SHOW = 10;
const MIN_HEIGHT_WITH_MODE_SPACER = 9;
const MIN_HEIGHT_WITH_FOOTER_HINT = 10;
// Rows consumed by the border, vertical padding, and title before the list.
// リストより前で、枠線・上下の余白（padding）・タイトルが消費する行数。
const MODE_LIST_CHROME_ROWS = 5;
const MODE_SPACER_ROWS = 1;
const FOOTER_HINT_ROWS = 2;
// Warning margin plus up to two wrapped text rows at the normal dialog width.
// 警告の上マージン 1 行と、通常のダイアログ幅で折り返された警告文（最大 2 行）の合計。
const WORKSPACE_PRIORITY_WARNING_ROWS = 3;
const MIN_HEIGHT_WITH_WARNING_FOOTER_HINT = 12;

export function ApprovalModeDialog({
  onSelect,
  settings,
  currentMode,
  availableTerminalHeight,
}: ApprovalModeDialogProps): React.JSX.Element {
  // Start with User scope by default
  // 既定ではユーザー（User）スコープから始める
  const [selectedScope, setSelectedScope] = useState<SettingScope>(
    SettingScope.User,
  );

  // Track the currently highlighted approval mode
  // 現在ハイライト（カーソル位置）されている承認モードを追跡する
  const [highlightedMode, setHighlightedMode] = useState<ApprovalMode>(
    currentMode || ApprovalMode.DEFAULT,
  );

  // Generate approval mode items with inline descriptions
  // 説明文を同じ行に含めた承認モードの選択肢を生成する
  const modeItems = APPROVAL_MODES.map((mode) => ({
    label: `${formatApprovalModeName(mode)} - ${formatApprovalModeDescription(
      mode,
    )}`,
    value: mode,
    key: mode,
  }));

  // Generate scope message for approval mode setting
  // 承認モード設定についてのスコープメッセージ（他スコープで設定済みである旨など）を生成する
  const otherScopeModifiedMessage = getScopeMessageForSetting(
    'tools.approvalMode',
    selectedScope,
    settings,
  );

  // Check if user scope is selected but workspace has the setting
  // ユーザースコープを選んでいるのに、ワークスペース側にも設定がある場合を検出する
  // 【補足】ワークスペース設定がユーザー設定より優先されるため、このままではユーザー側の変更が効かない。
  // その旨を警告表示するためのフラグ。判定はメッセージ文字列に 'workspace' を含むかで行っている。
  const showWorkspacePriorityWarning =
    selectedScope === SettingScope.User &&
    otherScopeModifiedMessage.toLowerCase().includes('workspace');

  // 【補足】ここから maxModeItemsToShow までは高さ予算の計算。手順:
  //   1. 高さ制限（constrainedHeight）があれば、空行・フッターヒントを出せるかを閾値で判定
  //   2. 枠・タイトル・警告などリスト以外が使う行数（chrome）を合計
  //   3. フッターを出すとリストが 2 行以下になりスクロール矢印（上下 2 行分）が出せなくなる場合は、
  //      フッターヒントを諦めてリスト側に行を回す（footerWouldHideScrollArrows）
  //   4. 残り行数からリストの表示件数を決め、項目が収まらないときだけスクロール矢印を表示する
  // constrainedHeight が undefined（制限なし）のときは既定値（最大 10 件）で表示する。
  const constrainedHeight = clampDialogHeight(availableTerminalHeight);
  const showModeSpacer =
    constrainedHeight === undefined ||
    constrainedHeight >= MIN_HEIGHT_WITH_MODE_SPACER;
  const preferredShowFooterHint =
    constrainedHeight === undefined ||
    constrainedHeight >=
      (showWorkspacePriorityWarning
        ? MIN_HEIGHT_WITH_WARNING_FOOTER_HINT
        : MIN_HEIGHT_WITH_FOOTER_HINT);
  const warningRows = showWorkspacePriorityWarning
    ? WORKSPACE_PRIORITY_WARNING_ROWS
    : 0;
  const modeListChromeHeightWithoutFooter =
    MODE_LIST_CHROME_ROWS +
    (showModeSpacer ? MODE_SPACER_ROWS : 0) +
    warningRows;
  const rowsWithPreferredFooter =
    constrainedHeight === undefined
      ? undefined
      : Math.max(
          1,
          constrainedHeight -
            modeListChromeHeightWithoutFooter -
            (preferredShowFooterHint ? FOOTER_HINT_ROWS : 0),
        );
  const rowsWithoutFooter =
    constrainedHeight === undefined
      ? undefined
      : Math.max(1, constrainedHeight - modeListChromeHeightWithoutFooter);
  const footerWouldHideScrollArrows =
    !showWorkspacePriorityWarning &&
    preferredShowFooterHint &&
    rowsWithPreferredFooter !== undefined &&
    rowsWithoutFooter !== undefined &&
    rowsWithPreferredFooter <= 2 &&
    rowsWithoutFooter > 2 &&
    rowsWithoutFooter < modeItems.length;
  const showFooterHint =
    preferredShowFooterHint && !footerWouldHideScrollArrows;
  const modeListChromeHeight =
    modeListChromeHeightWithoutFooter + (showFooterHint ? FOOTER_HINT_ROWS : 0);
  const modeListRows =
    constrainedHeight === undefined
      ? undefined
      : Math.max(1, constrainedHeight - modeListChromeHeight);
  const showModeScrollArrows =
    modeListRows !== undefined &&
    modeListRows > 2 &&
    modeListRows < modeItems.length;
  const maxModeItemsToShow =
    constrainedHeight === undefined
      ? DEFAULT_MAX_MODE_ITEMS_TO_SHOW
      : Math.max(
          1,
          Math.min(
            DEFAULT_MAX_MODE_ITEMS_TO_SHOW,
            modeItems.length,
            (modeListRows ?? 1) - (showModeScrollArrows ? 2 : 0),
          ),
        );

  // Find the index of the current mode
  // 現在のモードのインデックスを探す（見つからなければ 0 番目を初期位置にする）
  const initialModeIndex = modeItems.findIndex(
    (item) => item.value === highlightedMode,
  );
  const safeInitialModeIndex = initialModeIndex >= 0 ? initialModeIndex : 0;

  const handleModeSelect = useCallback(
    (mode: ApprovalMode) => {
      onSelect(mode, selectedScope);
    },
    [onSelect, selectedScope],
  );

  const handleModeHighlight = (mode: ApprovalMode) => {
    setHighlightedMode(mode);
  };

  const handleScopeHighlight = useCallback((scope: SettingScope) => {
    setSelectedScope(scope);
  }, []);

  // 【補足】setMode はこの下の useState で宣言されているが、コールバックが実際に呼ばれるのは描画後なので問題ない
  // （const の一時的デッドゾーン（TDZ）に当たるのは宣言前に「実行」した場合だけ）。
  const handleScopeSelect = useCallback((scope: SettingScope) => {
    setSelectedScope(scope);
    setMode('mode');
  }, []);

  // 【補足】'mode' | 'scope' は文字列リテラルのユニオン型で、どちらのサブ画面を表示中かを表す（Java の enum 相当）。
  const [mode, setMode] = useState<'mode' | 'scope'>('mode');

  useKeypress(
    (key) => {
      if (key.name === 'tab') {
        setMode((prev) => (prev === 'mode' ? 'scope' : 'mode'));
      }
      if (key.name === 'escape') {
        onSelect(undefined, selectedScope);
      }
    },
    { isActive: true },
  );

  // 【補足】JSX 内の既存コメントの訳:
  // - "Approval Mode Selection" → 承認モードの選択欄
  // - "Warning when workspace setting will override user setting"
  //   → ワークスペース設定がユーザー設定を上書きしてしまう場合の警告
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
      height={constrainedHeight}
      overflow="hidden"
    >
      {mode === 'mode' ? (
        <Box flexDirection="column" flexGrow={1}>
          {/* Approval Mode Selection */}
          <Text bold={mode === 'mode'} wrap="truncate">
            {mode === 'mode' ? '> ' : '  '}
            {t('Approval Mode')}{' '}
            <Text color={theme.text.secondary}>
              {otherScopeModifiedMessage}
            </Text>
          </Text>
          {showModeSpacer && <Box height={1} />}
          <RadioButtonSelect
            items={modeItems}
            initialIndex={safeInitialModeIndex}
            onSelect={handleModeSelect}
            onHighlight={handleModeHighlight}
            isFocused={mode === 'mode'}
            maxItemsToShow={maxModeItemsToShow}
            showScrollArrows={showModeScrollArrows}
            showNumbers={mode === 'mode'}
          />
          {/* Warning when workspace setting will override user setting */}
          {showWorkspacePriorityWarning && (
            <Box marginTop={1}>
              <Text color={theme.status.warning} wrap="wrap">
                ⚠{' '}
                {t(
                  'Workspace approval mode exists and takes priority. User-level change will have no effect.',
                )}
              </Text>
            </Box>
          )}
        </Box>
      ) : (
        <ScopeSelector
          onSelect={handleScopeSelect}
          onHighlight={handleScopeHighlight}
          isFocused={mode === 'scope'}
          initialScope={selectedScope}
        />
      )}
      {showFooterHint && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} wrap="truncate">
            {mode === 'mode'
              ? t('(Use Enter to select, Tab to configure scope)')
              : t('(Use Enter to apply scope, Tab to go back)')}
          </Text>
        </Box>
      )}
    </Box>
  );
}
