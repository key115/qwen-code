/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { Box, Text } from 'ink';
import type { HistoryItem, HistoryItemUser } from '../types.js';
import { theme } from '../semantic-colors.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { truncateText } from '../utils/sessionPickerUtils.js';
import { isRewindableUserTurn } from '../utils/historyMapping.js';
import { t } from '../../i18n/index.js';
import type { FileHistoryService, DiffStats } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `/rewind`（または Esc 2 回押し等のショートカット）で開く
// 「巻き戻し」選択 UI。過去のユーザーターン（自分が送ったプロンプト）を一覧から選び、
// その時点まで会話とファイル変更を戻す。
// - 開閉と巻き戻しの実処理は packages/cli/src/ui/AppContainer.tsx（openRewindSelector /
//   handleRewindConfirm）、描画は packages/cli/src/ui/components/DialogManager.tsx。
// - ファイル変更の差分統計は core の FileHistoryService（ファイルチェックポイント機能）から取得する。
// 画面は 3 つのフェーズを持つ（下の RewindSelector の JSDoc 参照）。

// 【補足】復元方法: 'both'（コードと会話）/ 'conversation'（会話のみ）/ 'code'（コードのみ）/
// 'cancel'（やめる）。呼び出し元（AppContainer）の onRewind にそのまま渡される。
export type RestoreOption = 'both' | 'conversation' | 'code' | 'cancel';

export interface RewindSelectorProps {
  history: HistoryItem[];
  onRewind: (userItem: HistoryItem, option: RestoreOption) => void;
  onCancel: () => void;
  fileCheckpointingEnabled: boolean;
  fileHistoryService: FileHistoryService;
}

// 【補足】一覧に同時表示するターン数の上限。これを超えるとスクロールする。
const MAX_VISIBLE_ITEMS = 7;

// 【補足】履歴から「巻き戻し先にできるユーザーターン」だけを抽出する。
// isRewindableUserTurn（../utils/historyMapping.ts）は promptId または rewindId を持つ
// 本物のユーザー入力だけを true にする（ID が無いと会話記録と対応付けられないため）。
function getUserTurns(history: HistoryItem[]): HistoryItem[] {
  return history.filter(isRewindableUserTurn);
}

interface TurnItemViewProps {
  item: HistoryItem;
  isSelected: boolean;
  isFirst: boolean;
  isLast: boolean;
  showScrollUp: boolean;
  showScrollDown: boolean;
  maxPromptWidth: number;
  turnNumber: number;
}

// 【補足】一覧の 1 行（「#番号 プロンプト冒頭」）を描画する。先頭/末尾行にはスクロール可能を示す ↑/↓ を付ける。
function TurnItemView({
  item,
  isSelected,
  isFirst,
  isLast,
  showScrollUp,
  showScrollDown,
  maxPromptWidth,
  turnNumber,
}: TurnItemViewProps): React.JSX.Element {
  const showUpIndicator = isFirst && showScrollUp;
  const showDownIndicator = isLast && showScrollDown;

  const prefix = isSelected
    ? '› '
    : showUpIndicator
      ? '↑ '
      : showDownIndicator
        ? '↓ '
        : '  ';

  const promptText = item.text || '(empty prompt)';
  const truncatedPrompt = truncateText(promptText, maxPromptWidth);

  return (
    <Box flexDirection="column" marginBottom={isLast ? 0 : 1}>
      <Box>
        <Text
          color={
            isSelected
              ? theme.text.accent
              : showUpIndicator || showDownIndicator
                ? theme.text.secondary
                : undefined
          }
          bold={isSelected}
        >
          {prefix}
        </Text>
        <Text color={theme.text.secondary}>{`#${turnNumber} `}</Text>
        <Text
          color={isSelected ? theme.text.accent : theme.text.primary}
          bold={isSelected}
        >
          {truncatedPrompt}
        </Text>
      </Box>
    </Box>
  );
}

interface RestoreOptionItem {
  key: RestoreOption;
  label: string;
  detail?: string;
}

// 【補足】差分統計から、表示する復元方法の選択肢を組み立てる。
// ファイル変更がある場合だけ「コードと会話」「コードのみ」を出し、詳細に
// 「(+追加行 -削除行 in N files)」を添える。変更が無ければ「会話のみ」と「やめる」だけになる。
// `diffStats!` は「hasChanges が true ならここは undefined でない」ことをコンパイラに伝える非 null アサーション。
function getRestoreOptions(
  diffStats: DiffStats | undefined,
): RestoreOptionItem[] {
  const hasChanges = !!diffStats && diffStats.filesChanged.length > 0;

  const options: RestoreOptionItem[] = [];

  if (hasChanges) {
    const fileCount = diffStats!.filesChanged.length;
    const detail = t(
      fileCount === 1
        ? '(+{{insertions}} -{{deletions}} in {{count}} file)'
        : '(+{{insertions}} -{{deletions}} in {{count}} files)',
      {
        insertions: String(diffStats!.insertions),
        deletions: String(diffStats!.deletions),
        count: String(fileCount),
      },
    );
    options.push({
      key: 'both',
      label: t('Restore code and conversation'),
      detail,
    });
  }

  options.push({
    key: 'conversation',
    label: t('Restore conversation only'),
  });

  if (hasChanges) {
    options.push({
      key: 'code',
      label: t('Restore code only'),
    });
  }

  options.push({
    key: 'cancel',
    label: t('Never mind'),
  });

  return options;
}

/**
 * Multi-phase rewind selector:
 * 1. Pick list — choose which user turn to rewind to
 * 2. Restore options — choose what to restore (when file checkpointing enabled)
 * 3. Confirm — Y/N confirm (when file checkpointing disabled, legacy fallback)
 *
 * 日本語
 * 複数フェーズからなる巻き戻しセレクター:
 * 1. 選択リスト — どのユーザーターンまで巻き戻すかを選ぶ
 * 2. 復元オプション — 何を復元するかを選ぶ（ファイルチェックポイントが有効な場合）
 * 3. 確認 — Y/N で確認する（ファイルチェックポイントが無効な場合の旧来のフォールバック）
 * 【補足】どのフェーズかは state で決まる: restoreItem が非 null ならフェーズ 2、
 * confirmItem が非 null ならフェーズ 3、どちらも null ならフェーズ 1。
 * キーハンドラーもフェーズごとに 3 つ登録し、isActive で現在のフェーズのものだけを有効にしている。
 */
export function RewindSelector({
  history,
  onRewind,
  onCancel,
  fileCheckpointingEnabled,
  fileHistoryService,
}: RewindSelectorProps) {
  const { columns: width, rows: height } = useTerminalSize();
  const userTurns = useMemo(() => getUserTurns(history), [history]);

  // 【補足】初期選択は最新（最後）のターン。
  const [selectedIndex, setSelectedIndex] = useState(userTurns.length - 1);
  // Legacy confirm (when file checkpointing is off)
  // 旧来の確認フェーズ用（ファイルチェックポイントが無効な場合）
  const [confirmItem, setConfirmItem] = useState<HistoryItem | null>(null);
  // Restore option phase (when file checkpointing is on)
  // 復元オプションフェーズ用（ファイルチェックポイントが有効な場合）
  const [restoreItem, setRestoreItem] = useState<HistoryItem | null>(null);
  const [restoreOptionIndex, setRestoreOptionIndex] = useState(0);
  const [diffStats, setDiffStats] = useState<DiffStats | undefined>(undefined);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);

  const boxWidth = width - 4;
  const maxVisibleItems = Math.min(MAX_VISIBLE_ITEMS, userTurns.length);

  // 【補足】選択行がなるべく表示範囲の中央に来るようにスクロール位置を計算し、
  // 0 〜 (総数 − 表示数) の範囲に丸める。
  const scrollOffset = useMemo(() => {
    if (userTurns.length <= maxVisibleItems) return 0;
    const halfVisible = Math.floor(maxVisibleItems / 2);
    let offset = selectedIndex - halfVisible;
    offset = Math.max(0, offset);
    offset = Math.min(userTurns.length - maxVisibleItems, offset);
    return offset;
  }, [userTurns.length, maxVisibleItems, selectedIndex]);

  const visibleTurns = useMemo(
    () => userTurns.slice(scrollOffset, scrollOffset + maxVisibleItems),
    [userTurns, scrollOffset, maxVisibleItems],
  );
  const showScrollUp = scrollOffset > 0;
  const showScrollDown = scrollOffset + maxVisibleItems < userTurns.length;

  const restoreOptions = useMemo(
    () => getRestoreOptions(diffStats),
    [diffStats],
  );

  // Load diff stats when entering restore option phase
  // 復元オプションフェーズに入ったときに差分統計を読み込む
  // 【補足】選んだターンの promptId を鍵に、そのターン以降のファイル変更量を非同期に計算する。
  // promptId が無ければ差分なし扱い。cancelled フラグで古い結果による上書きを防ぐ。
  // `as HistoryItemUser` は型アサーション（実行時変換ではなくコンパイラへの型の指示）。
  useEffect(() => {
    if (!restoreItem || !fileCheckpointingEnabled) return;
    const promptId = (restoreItem as HistoryItemUser).promptId;
    if (!promptId) {
      setDiffStats(undefined);
      setLoadingDiff(false);
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    fileHistoryService
      .getDiffStats(promptId)
      .then((stats) => {
        if (!cancelled) {
          setDiffStats(stats);
          setRestoreOptionIndex(0);
          setLoadingDiff(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDiffStats(undefined);
          setRestoreOptionIndex(0);
          setLoadingDiff(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [restoreItem, fileCheckpointingEnabled, fileHistoryService]);

  // Legacy confirm handler
  // 旧来の確認フェーズのハンドラー
  // 【補足】onRewind は同期関数の型だが、実際には Promise を返しうるため Promise.resolve() で包み、
  // 完了（成功・失敗とも）まで isRestoring で「復元中…」表示とキー入力の無視を行う。
  const handleConfirmSelect = useCallback(
    (confirmed: boolean) => {
      if (confirmed && confirmItem) {
        setIsRestoring(true);
        Promise.resolve(onRewind(confirmItem, 'conversation'))
          .catch(() => {})
          .finally(() => setIsRestoring(false));
      } else {
        setConfirmItem(null);
      }
    },
    [confirmItem, onRewind],
  );

  // Pick-list key handler
  // 選択リストのキーハンドラー（Esc/Ctrl+C で閉じる、Enter で次フェーズへ、↑↓で移動）
  useKeypress(
    (key) => {
      const { name, ctrl } = key;

      if (name === 'escape' || (ctrl && name === 'c')) {
        onCancel();
        return;
      }

      if (name === 'return') {
        const selected = userTurns[selectedIndex];
        if (selected) {
          if (fileCheckpointingEnabled) {
            setRestoreItem(selected);
            setRestoreOptionIndex(0);
          } else {
            setConfirmItem(selected);
          }
        }
        return;
      }

      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => Math.min(userTurns.length - 1, prev + 1));
        return;
      }
    },
    { isActive: confirmItem === null && restoreItem === null },
  );

  // Restore option key handler
  // 復元オプションのキーハンドラー（Esc で選択リストへ戻る。差分計算中は Enter と移動を無視する）
  useKeypress(
    (key) => {
      if (isRestoring) return;

      const { name, ctrl } = key;

      if (name === 'escape' || (ctrl && name === 'c')) {
        setRestoreItem(null);
        setDiffStats(undefined);
        return;
      }

      if (loadingDiff) return;

      if (name === 'return') {
        const option = restoreOptions[restoreOptionIndex];
        if (option) {
          if (option.key === 'cancel') {
            setRestoreItem(null);
            setDiffStats(undefined);
          } else {
            setIsRestoring(true);
            Promise.resolve(onRewind(restoreItem!, option.key))
              .catch(() => {})
              .finally(() => setIsRestoring(false));
          }
        }
        return;
      }

      if (name === 'up' || name === 'k') {
        setRestoreOptionIndex((prev) => Math.max(0, prev - 1));
        return;
      }

      if (name === 'down' || name === 'j') {
        setRestoreOptionIndex((prev) =>
          Math.min(restoreOptions.length - 1, prev + 1),
        );
        return;
      }
    },
    { isActive: restoreItem !== null },
  );

  // Legacy confirm key handler
  // 旧来の確認フェーズのキーハンドラー（Enter/Y で確定、Esc/N で戻る）
  useKeypress(
    (key) => {
      if (isRestoring) return;

      const { name, ctrl, sequence } = key;

      if (name === 'escape' || (ctrl && name === 'c')) {
        setConfirmItem(null);
        return;
      }

      if (name === 'return' || sequence === 'y' || sequence === 'Y') {
        handleConfirmSelect(true);
        return;
      }

      if (sequence === 'n' || sequence === 'N') {
        handleConfirmSelect(false);
        return;
      }
    },
    { isActive: confirmItem !== null },
  );

  if (userTurns.length === 0) {
    return (
      <Box flexDirection="column" width={boxWidth}>
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={theme.border.default}
          width={boxWidth}
        >
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {t('No user turns to rewind to.')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  // Restore option phase
  // 復元オプションフェーズの描画
  if (restoreItem) {
    const promptPreview = truncateText(
      restoreItem.text || '(empty)',
      boxWidth - 10,
    );
    return (
      <Box flexDirection="column" width={boxWidth}>
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={theme.border.default}
          width={boxWidth}
        >
          <Box paddingX={1}>
            <Text bold color={theme.text.primary}>
              {t('Rewind Conversation')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
          </Box>
          <Box paddingX={1} flexDirection="column">
            <Box marginBottom={1}>
              <Text color={theme.text.primary}>{t('Rewind to: ')}</Text>
              <Text color={theme.text.accent} bold>
                {promptPreview}
              </Text>
            </Box>
            {loadingDiff ? (
              <Text color={theme.text.secondary}>
                {t('Computing file changes...')}
              </Text>
            ) : isRestoring ? (
              <Text color={theme.text.secondary}>{t('Restoring...')}</Text>
            ) : (
              <Box flexDirection="column">
                {restoreOptions.map((option, idx) => {
                  const isSelected = idx === restoreOptionIndex;
                  const prefix = isSelected ? '› ' : '  ';
                  return (
                    <Box key={option.key}>
                      <Text
                        color={
                          isSelected ? theme.text.accent : theme.text.primary
                        }
                        bold={isSelected}
                      >
                        {prefix}
                        {option.label}
                      </Text>
                      {option.detail && (
                        <Text color={theme.text.secondary}>
                          {' '}
                          {option.detail}
                        </Text>
                      )}
                    </Box>
                  );
                })}
                {restoreOptions.some(
                  (o) => o.key === 'code' || o.key === 'both',
                ) ? (
                  <Box marginTop={1}>
                    <Text color={theme.text.secondary} dimColor>
                      {t(
                        'Rewinding does not affect files edited manually or via shell commands.',
                      )}
                    </Text>
                  </Box>
                ) : (
                  // No file-restore options were offered. Most likely either
                  // (a) the chosen turn has no captured edits, or (b) the
                  // turn predates this process / came from a resumed session
                  // whose snapshots were not rehydrated. Either way the
                  // "Restore code" path is not actionable for this turn —
                  // surface that explicitly so the user is not left
                  // wondering why the option is missing.
                  //
                  // 日本語
                  // ファイル復元の選択肢が出ていない。考えられる原因はおそらく、
                  // (a) 選んだターンに記録された編集が無い、または (b) そのターンがこの
                  // プロセスより前のもの／スナップショットが復元されていない再開セッション由来のもの、
                  // のどちらか。いずれにせよ、このターンでは「コードを復元」は実行できない —
                  // 選択肢が無い理由をユーザーが悩まないよう、明示的に表示する。
                  <Box marginTop={1}>
                    <Text color={theme.text.secondary} dimColor>
                      {t(
                        'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).',
                      )}
                    </Text>
                  </Box>
                )}
              </Box>
            )}
          </Box>
          <Box>
            <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
          </Box>
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {t('↑↓ to navigate · Enter to select · Esc to go back')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  // Legacy confirm phase (when file checkpointing is off)
  // 旧来の確認フェーズの描画（ファイルチェックポイントが無効な場合）
  if (confirmItem) {
    const promptPreview = truncateText(
      confirmItem.text || '(empty)',
      boxWidth - 10,
    );
    return (
      <Box flexDirection="column" width={boxWidth}>
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={theme.border.default}
          width={boxWidth}
        >
          <Box paddingX={1}>
            <Text bold color={theme.text.primary}>
              {t('Rewind Conversation')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
          </Box>
          <Box paddingX={1} flexDirection="column">
            <Box marginBottom={1}>
              <Text color={theme.text.primary}>{t('Rewind to: ')}</Text>
              <Text color={theme.text.accent} bold>
                {promptPreview}
              </Text>
            </Box>
            <Text color={theme.status.warning}>
              {t(
                'This will remove all conversation after this turn. The prompt will be pre-populated in the input for editing.',
              )}
            </Text>
          </Box>
          <Box>
            <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
          </Box>
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {t('Enter/Y to confirm · Esc/N to go back')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  // Pick-list phase
  // 選択リストフェーズの描画
  // 【補足】以下の JSX 内にある英語コメント（{/* ... */}）の訳:
  // Header = ヘッダー（タイトルとターン数）、Separator = 区切り線、
  // Turn list = ターン一覧、Footer = フッター（操作ヒント）
  return (
    <Box
      flexDirection="column"
      width={boxWidth}
      height={height - 1}
      overflow="hidden"
    >
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.border.default}
        width={boxWidth}
        height={height - 1}
        overflow="hidden"
      >
        {/* Header */}
        <Box paddingX={1}>
          <Text bold color={theme.text.primary}>
            {t('Rewind Conversation')}
          </Text>
          <Text color={theme.text.secondary}>
            {' '}
            {t('({{count}} turns)', { count: String(userTurns.length) })}
          </Text>
        </Box>

        {/* Separator */}
        <Box>
          <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
        </Box>

        {/* Turn list */}
        <Box flexDirection="column" flexGrow={1} paddingX={1} overflow="hidden">
          {visibleTurns.map((item, visibleIndex) => {
            const actualIndex = scrollOffset + visibleIndex;
            return (
              <TurnItemView
                key={item.id}
                item={item}
                isSelected={actualIndex === selectedIndex}
                isFirst={visibleIndex === 0}
                isLast={visibleIndex === visibleTurns.length - 1}
                showScrollUp={showScrollUp}
                showScrollDown={showScrollDown}
                maxPromptWidth={boxWidth - 10}
                turnNumber={actualIndex + 1}
              />
            );
          })}
        </Box>

        {/* Separator */}
        <Box>
          <Text color={theme.border.default}>{'─'.repeat(boxWidth - 2)}</Text>
        </Box>

        {/* Footer */}
        <Box paddingX={1}>
          <Text color={theme.text.secondary}>
            {t('↑↓ to navigate · Enter to select · Esc to cancel')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
