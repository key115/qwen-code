/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import type { UIState } from '../contexts/UIStateContext.js';
import { MultiSelect } from './shared/MultiSelect.js';
import {
  buildStatusLinePresetLines,
  type StatusLinePresetConfig,
} from '../statusLinePresets.js';
import {
  buildInitialSelectedKeys,
  buildConfigFromKeys,
  getEffectiveStatusLineScope,
  getPreviewData,
  STATUS_LINE_OPTIONS,
  STATUS_LINE_DIALOG_FIXED_ROWS,
} from '../status-line-model.js';

// 【補足】このファイルの役割: `/statusline` コマンドで開く「ステータスライン設定」ダイアログ。
// 入力欄下部のステータスライン（モデル名・トークン数・ブランチ名など）に何を表示するかを
// 複数選択（MultiSelect）で選ばせ、ライブプレビューを見せて、Enter で settings に保存する。
// - 開く: packages/cli/src/ui/commands/statuslineCommand.ts → UIState.isStatusLineDialogOpen。
// - 描画: packages/cli/src/ui/components/DialogManager.tsx がダイアログ状態に応じてこのコンポーネントを返す。
// - 選択肢・初期値・保存形式への変換・プレビュー用データは ui/status-line-model.ts、
//   プレビュー行の組み立ては ui/statusLinePresets.ts の buildStatusLinePresetLines() が担当する。

// 【補足】props:
// - settings: 読み込み済み設定（保存先スコープの判定と setValue に使う）。
// - config: コア設定（プレビュー用のモデル名取得、スラッシュコマンド結果の記録に使う）。
// - uiState: プレビュー用のセッション統計・ブランチ名などを持つ UI 状態。
// - addItem: 履歴（チャット画面）に「保存しました」メッセージを追加する関数。
// - onSaved: 保存後に呼ぶ任意のコールバック（ステータスライン再描画の通知）。`?:` は省略可能プロパティ。
// - onClose: ダイアログを閉じる。availableTerminalHeight: ダイアログに使える行数。
interface StatusLineDialogProps {
  settings: LoadedSettings;
  config: Config;
  uiState: UIState;
  addItem: UseHistoryManagerReturn['addItem'];
  onSaved?: (config: StatusLinePresetConfig) => void;
  onClose: () => void;
  availableTerminalHeight?: number;
}

export function StatusLineDialog({
  settings,
  config,
  uiState,
  addItem,
  onSaved,
  onClose,
  availableTerminalHeight,
}: StatusLineDialogProps): React.JSX.Element {
  // 【補足】query: 検索文字列。selectedKeys: チェックされた項目キーの配列。
  // useState に関数を渡す形（遅延初期化）は、初回描画時だけ buildInitialSelectedKeys() を実行するため。
  // 初期値は現在の settings（ui.statusLine）から復元する。
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>(() =>
    buildInitialSelectedKeys(settings),
  );

  // 【補足】高さが足りる場合だけ「フルレイアウト」（枠線・タイトル・検索欄・プレビュー・操作説明）を表示する。
  // 足りない場合は選択リストのみの簡易表示になり、検索入力も無効になる。
  // `??` は null/undefined のときだけ右辺を使う演算子（|| と違い 0 はそのまま使う）。
  const terminalHeight = availableTerminalHeight ?? 18;
  const hasFullLayout = terminalHeight >= STATUS_LINE_DIALOG_FIXED_ROWS + 1;

  // 【補足】検索文字列で選択肢を絞り込む（ラベルとキーの部分一致、大文字小文字無視）。
  // 絞り込み中は区切り線（separator）を除外する。useMemo は依存値が変わったときだけ再計算するメモ化。
  const filteredOptions = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!hasFullLayout || !normalizedQuery) {
      return STATUS_LINE_OPTIONS;
    }
    return STATUS_LINE_OPTIONS.filter(
      ({ key, label, separator }) =>
        !separator && `${label} ${key}`.toLowerCase().includes(normalizedQuery),
    );
  }, [hasFullLayout, query]);

  // 【補足】選択キー → 保存用設定（StatusLinePresetConfig）→ プレビュー行、の順に派生させる。
  // プレビューは現在のセッションの実データ（getPreviewData）を使うので、実際の表示に近い見た目になる。
  const presetConfig = useMemo(
    () => buildConfigFromKeys(selectedKeys),
    [selectedKeys],
  );
  const previewData = useMemo(
    () => getPreviewData(config, uiState),
    [config, uiState],
  );
  const previewLines = useMemo(
    () => buildStatusLinePresetLines(presetConfig, previewData),
    [presetConfig, previewData],
  );

  // 【補足】Enter で確定したときの保存処理:
  // 1. 保存先スコープを決める（System に設定があれば System、信頼済みワークスペースに設定があれば
  //    Workspace、それ以外は User。getEffectiveStatusLineScope() 参照）。実際に効いている層を書き換えるため。
  // 2. 既存設定の hideContextIndicator（このダイアログでは編集しない項目）を引き継いで上書き消去を防ぐ。
  //    `...(cond ? { x } : {})` はスプレッド構文で、条件が真のときだけプロパティを追加する書き方。
  // 3. settings.setValue() で保存し、onSaved?.() で通知（`?.()` は関数が undefined なら呼ばない）。
  // 4. 履歴に INFO メッセージを追加し、チャット記録サービスにも /statusline の結果として記録する
  //    （セッション再開時に表示を再現するため【推測】）。
  // 5. ダイアログを閉じる。
  const handleConfirm = useCallback(() => {
    const effectiveScope = getEffectiveStatusLineScope(settings);
    const statusLine =
      settings.forScope(effectiveScope).settings.ui?.statusLine;
    const hideContextIndicator =
      statusLine && typeof statusLine === 'object'
        ? statusLine.hideContextIndicator
        : undefined;
    const savedConfig = {
      ...presetConfig,
      ...(typeof hideContextIndicator === 'boolean'
        ? { hideContextIndicator }
        : {}),
    };
    settings.setValue(effectiveScope, 'ui.statusLine', savedConfig);
    onSaved?.(savedConfig);
    const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
      type: MessageType.INFO,
      text: `Status line preset saved to ${effectiveScope.toLowerCase()} settings.`,
    };
    addItem(feedbackItem, Date.now());
    config.getChatRecordingService?.()?.recordSlashCommand({
      phase: 'result',
      rawCommand: '/statusline',
      outputHistoryItems: [feedbackItem],
    });
    onClose();
  }, [addItem, config, onClose, onSaved, presetConfig, settings]);

  // 【補足】キー入力処理（useKeypress は stdin のキーイベントを購読するフック）:
  // - Esc: 検索文字列があればクリア、無ければダイアログを閉じる（2 段階のキャンセル）。
  // - Backspace/Delete: 検索文字列を 1 文字削除。
  // - j/k/↑/↓/Enter: MultiSelect 側が処理するので、ここでは検索文字として扱わず無視する。
  //   （そのため j と k は検索語に入力できない点に注意。）
  // - それ以外の印字可能な ASCII 1 文字（'!'〜'~'、Ctrl/Meta なし）: 検索文字列に追加。
  //   スペースは範囲外なので、MultiSelect の選択トグルとして使われる。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        if (hasFullLayout && query) {
          setQuery('');
          return;
        }
        onClose();
        return;
      }

      if (
        hasFullLayout &&
        (key.name === 'backspace' || key.name === 'delete')
      ) {
        setQuery((current) => current.slice(0, -1));
        return;
      }

      if (
        key.name === 'j' ||
        key.name === 'k' ||
        key.name === 'up' ||
        key.name === 'down' ||
        key.name === 'return'
      ) {
        return;
      }

      if (
        hasFullLayout &&
        !key.ctrl &&
        !key.meta &&
        key.sequence.length === 1 &&
        key.sequence >= '!' &&
        key.sequence <= '~'
      ) {
        setQuery((current) => `${current}${key.sequence}`);
      }
    },
    { isActive: true },
  );

  // 【補足】リストに一度に表示する項目数。固定部分（タイトル・プレビュー等）の行数を引いた残りで、
  // 最小 1・最大 10 に収める。簡易レイアウトでは使える高さ全体をリストに使う。
  const maxItemsToShow = Math.max(
    1,
    Math.min(
      10,
      hasFullLayout
        ? terminalHeight - STATUS_LINE_DIALOG_FIXED_ROWS
        : terminalHeight,
    ),
  );

  return (
    <Box
      borderStyle={hasFullLayout ? 'round' : undefined}
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={1}
      paddingY={hasFullLayout ? 1 : 0}
      width="100%"
    >
      {hasFullLayout && (
        <>
          <Text bold wrap="truncate">
            Configure Status Line
          </Text>
          <Text color={theme.text.secondary} wrap="truncate">
            Select which items to display in the status line.
          </Text>

          <Box marginTop={1} flexDirection="column">
            <Text color={theme.text.secondary} wrap="truncate">
              Type to search
            </Text>
            <Text wrap="truncate">{query ? `> ${query}` : '>'}</Text>
          </Box>
        </>
      )}

      <Box marginTop={hasFullLayout ? 1 : 0} flexDirection="column">
        {filteredOptions.length > 0 ? (
          <MultiSelect
            items={filteredOptions}
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
            onConfirm={handleConfirm}
            showNumbers={false}
            checkedText="[x]"
            showActiveMarker
            truncateLabels
            maxItemsToShow={maxItemsToShow}
          />
        ) : (
          <Text color={theme.text.secondary} wrap="truncate">
            No preset items match.
          </Text>
        )}
      </Box>

      {hasFullLayout && (
        <>
          <Box marginTop={1} flexDirection="column">
            <Text color={theme.text.secondary} wrap="truncate">
              Preview
            </Text>
            {previewLines.length > 0 ? (
              previewLines.map((line, index) => (
                <Text
                  key={`${line}-${index}`}
                  color={
                    presetConfig.useThemeColors ? theme.text.accent : undefined
                  }
                  dimColor={!presetConfig.useThemeColors}
                  wrap="truncate"
                >
                  {line}
                </Text>
              ))
            ) : (
              <Text color={theme.text.secondary} wrap="truncate">
                Select at least one item to show a status line.
              </Text>
            )}
          </Box>

          <Box marginTop={1}>
            <Text color={theme.text.secondary} wrap="truncate">
              Use up/down to navigate, space to select, enter to confirm, esc to
              cancel
            </Text>
          </Box>
        </>
      )}
    </Box>
  );
}
