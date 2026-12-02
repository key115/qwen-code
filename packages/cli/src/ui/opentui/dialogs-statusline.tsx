/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/statusline` コマンドで開く「ステータスライン設定」ダイアログの OpenTUI 版。
// ink 版 packages/cli/src/ui/components/StatusLineDialog.tsx と同じ機能を、共通部品
// （dialogs-shared.tsx の useDialogSelect / DialogSelect / DialogFrame）で組み立てている。
// 表示項目のチェック切り替え（Space）、文字入力によるインクリメンタル検索、プレビュー表示、
// Enter での保存（settings の ui.statusLine に書き込み）を行う。
// 選択肢の定義や保存形式への変換は ../status-line-model.ts、プレビュー行の生成は
// ../statusLinePresets.ts が担当する。呼び出し元: opentui-dialog-mount.tsx。

import { useMemo, useRef, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import type { StatusLineState } from '../hooks/useStatusLine.js';
import {
  buildInitialSelectedKeys,
  buildConfigFromKeys,
  getEffectiveStatusLineScope,
  getPreviewData,
  STATUS_LINE_OPTIONS,
  STATUS_LINE_DIALOG_FIXED_ROWS,
} from '../status-line-model.js';
import { buildStatusLinePresetLines } from '../statusLinePresets.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import { truncateToWidth } from '../utils/textUtils.js';
import {
  DialogFrame,
  DialogSelect,
  dialogAreaWidth,
  dialogContentWidth,
  useDialogSelect,
} from './dialogs-shared.js';
import { toOriginalKey } from './key-map.js';
import { C } from './theme.js';

// 【補足】引数は分割代入（destructuring）で受け取り、`availableTerminalHeight = 18` は既定値。
// `UseHistoryManagerReturn['addItem']` はインデックスアクセス型で「addItem プロパティの関数型」を指す。
export function OpenTuiStatusLineDialog({
  config,
  settings,
  state,
  addItem,
  onClose,
  availableTerminalHeight = 18,
}: {
  config: Config;
  settings: LoadedSettings;
  state?: StatusLineState;
  addItem: UseHistoryManagerReturn['addItem'];
  onClose: () => void;
  availableTerminalHeight?: number;
}) {
  const { width } = useTerminalDimensions();
  // 【補足】full: 見出し・検索欄・プレビュー・ヒントなどの固定行（STATUS_LINE_DIALOG_FIXED_ROWS）に加えて
  // 最低 1 行のリストを表示できる高さがあるか。足りなければ枠なしの「リストだけ」の縮小表示になり、
  // 検索入力も無効になる。budget はテキストを切り詰める桁数（表示モードに応じて枠の内側か外側か）。
  const full = availableTerminalHeight >= STATUS_LINE_DIALOG_FIXED_ROWS + 1;
  const budget = Math.max(
    0,
    full ? dialogContentWidth(width) : dialogAreaWidth(width) - 2,
  );
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(() =>
    buildInitialSelectedKeys(settings),
  );
  // 【補足】selected（チェック済みのキー一覧）を state と ref の両方に持つ。ref は Enter での保存や
  // Space の連打時に、再描画を待たずに最新の選択を読むため。
  const selectedRef = useRef(selected);
  // 【補足】検索文字列で選択肢を絞り込む（区切り行 separator は検索結果から除外）。
  // useMemo は依存値が変わったときだけ再計算するメモ化。
  const items = useMemo(() => {
    const search = query.trim().toLowerCase();
    return !full || !search
      ? STATUS_LINE_OPTIONS
      : STATUS_LINE_OPTIONS.filter(
          (item) =>
            !item.separator &&
            `${item.label} ${item.key}`.toLowerCase().includes(search),
        );
  }, [query, full]);
  const preset = useMemo(() => buildConfigFromKeys(selected), [selected]);
  const preview = state
    ? buildStatusLinePresetLines(preset, getPreviewData(config, state))
    : [];
  const maxItemsToShow = Math.max(
    1,
    Math.min(
      10,
      full
        ? availableTerminalHeight - STATUS_LINE_DIALOG_FIXED_ROWS
        : availableTerminalHeight,
    ),
  );
  // 【補足】Enter で呼ばれる保存処理:
  //  1. 書き込み先スコープ（System/Workspace/User 等）を getEffectiveStatusLineScope で決める
  //  2. 選択キーから設定オブジェクトを作り、既存の hideContextIndicator だけは引き継ぐ
  //     （スプレッド構文 `...` でオブジェクトをマージ。条件付きで空オブジェクトを混ぜる定番の書き方）
  //  3. settings.setValue で 'ui.statusLine' に保存し、履歴に INFO メッセージを追加
  //  4. チャット記録サービスにスラッシュコマンドの結果として記録し、ダイアログを閉じる
  const save = () => {
    const scope = getEffectiveStatusLineScope(settings);
    const old = settings.forScope(scope).settings.ui?.statusLine;
    const saved = {
      ...buildConfigFromKeys(selectedRef.current),
      ...(typeof old?.hideContextIndicator === 'boolean'
        ? { hideContextIndicator: old.hideContextIndicator }
        : {}),
    };
    settings.setValue(scope, 'ui.statusLine', saved);
    const feedback: HistoryItemWithoutId & Record<string, unknown> = {
      type: MessageType.INFO,
      text: `Status line preset saved to ${scope.toLowerCase()} settings.`,
    };
    addItem(feedback, Date.now());
    config.getChatRecordingService?.()?.recordSlashCommand({
      phase: 'result',
      rawCommand: '/statusline',
      outputHistoryItems: [feedback],
    });
    onClose();
  };
  const list = useDialogSelect({
    items,
    numbers: false,
    maxItemsToShow,
    onSelect: save,
  });
  // 【補足】Space / クリックで行のチェックを反転する。配列は新しいものを作って置き換える（React の不変更新）。
  const toggle = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    const old = selectedRef.current;
    const next = old.includes(item.key)
      ? old.filter((key) => key !== item.key)
      : [...old, item.key];
    selectedRef.current = next;
    setSelected(next);
  };
  // 【補足】ダイアログ全体のキー処理（↑/↓/Enter は useDialogSelect 側が処理する）:
  //  - Esc: 検索文字があればクリア、なければ閉じる
  //  - Space: ハイライト行のチェック切り替え
  //  - Backspace/Delete: 検索文字を 1 文字削除
  //  - 印字可能な ASCII 1 文字（'!'〜'~'）: 検索文字に追加。ただし j/k はリスト移動用なので除外
  useKeyboard((event) => {
    const key = toOriginalKey(event);
    if (key.name === 'escape') {
      if (full && query) setQuery('');
      else onClose();
    } else if (key.name === 'space' || key.sequence === ' ') {
      toggle(list.activeIndexRef.current);
    } else if (full && (key.name === 'backspace' || key.name === 'delete')) {
      setQuery((value) => value.slice(0, -1));
    } else if (
      full &&
      !['j', 'k', 'up', 'down', 'return'].includes(key.name) &&
      !key.ctrl &&
      !key.meta &&
      key.sequence.length === 1 &&
      key.sequence >= '!' &&
      key.sequence <= '~'
    ) {
      setQuery((value) => value + key.sequence);
    }
  });
  // 【補足】本体の描画。full のときだけ見出し・検索欄・プレビュー・操作ヒントを出す。
  // `<>...</>` は React のフラグメント（余分なラッパー要素を作らないグループ化）。
  // attributes={1} は太字（TextAttributes.BOLD）、{2} は薄字（TextAttributes.DIM）を表す OpenTUI のテキスト属性ビット。
  const body = (
    <>
      {full && (
        <>
          <text fg={C.text} attributes={1}>
            {truncateToWidth('Configure Status Line', budget)}
          </text>
          <text fg={C.dim}>
            {truncateToWidth(
              'Select which items to display in the status line.',
              budget,
            )}
          </text>
          <box marginTop={1} flexDirection="column">
            <text fg={C.dim}>{truncateToWidth('Type to search', budget)}</text>
            <text>{truncateToWidth(query ? `> ${query}` : '>', budget)}</text>
          </box>
        </>
      )}
      <box marginTop={full ? 1 : 0} flexDirection="column">
        {items.length ? (
          <DialogSelect
            items={items}
            activeIndex={list.activeIndex}
            scrollOffset={list.scrollOffset}
            maxItemsToShow={maxItemsToShow}
            showNumbers={false}
            onHover={list.highlightIndex}
            onSelectIndex={(index) => {
              list.highlightIndex(index);
              toggle(index);
            }}
            onWheel={(direction) =>
              list.setActiveIndex(
                Math.max(
                  0,
                  Math.min(
                    items.length - 1,
                    list.activeIndexRef.current + (direction === 'up' ? -1 : 1),
                  ),
                ),
              )
            }
            renderLabel={(item, { isSelected, titleColor }) => (
              <text
                fg={
                  !isSelected && !item.disabled && selected.includes(item.key)
                    ? C.accent
                    : titleColor
                }
              >
                {truncateToWidth(
                  item.separator
                    ? `    ${item.label}`
                    : `${selected.includes(item.key) ? '[x]' : '[ ]'} ${item.label}`,
                  Math.max(0, budget - 2),
                )}
              </text>
            )}
          />
        ) : (
          <text fg={C.dim}>
            {truncateToWidth('No preset items match.', budget)}
          </text>
        )}
      </box>
      {full && (
        <>
          <box marginTop={1} flexDirection="column">
            <text fg={C.dim}>{truncateToWidth('Preview', budget)}</text>
            {preview.length ? (
              preview.map((line, index) => (
                <text
                  key={index}
                  fg={preset.useThemeColors ? C.accent : undefined}
                  attributes={preset.useThemeColors ? 0 : 2}
                >
                  {truncateToWidth(line, budget)}
                </text>
              ))
            ) : (
              <text fg={C.dim}>
                {truncateToWidth(
                  'Select at least one item to show a status line.',
                  budget,
                )}
              </text>
            )}
          </box>
          <box marginTop={1}>
            <text fg={C.dim}>
              {truncateToWidth(
                'Use up/down to navigate, space to select, enter to confirm, esc to cancel.',
                budget,
              )}
            </text>
          </box>
        </>
      )}
    </>
  );
  return full ? (
    <DialogFrame>{body}</DialogFrame>
  ) : (
    <box flexDirection="column" flexShrink={0} paddingLeft={1} paddingRight={1}>
      {body}
    </box>
  );
}
