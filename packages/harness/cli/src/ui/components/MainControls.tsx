/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面下部の「操作エリア」を描く。通常は入力欄（Composer）を出すが、
// ダイアログや権限確認（ツール実行の許可を求めるプロンプト）が必要なときは入力欄の代わりにそれらを出す。
// 呼び出し元は layouts/DefaultAppLayout.tsx（上に MainContent＝履歴、下に MainControls＝操作エリア）。
// 何を表示するかは useMainControlsMode() が 1 つに決める（同時に 2 つ出さない＝相互排他）。
// 優先順位: セッションゲート > カスタムダイアログ > 権限確認キュー > 保留中のツール確認 > DialogManager > 入力欄。
import type React from 'react';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import {
  Children,
  cloneElement,
  isValidElement,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { Box, useApp } from 'ink';
import { DialogManager } from './DialogManager.js';
import { Composer } from './Composer.js';
import { ExitWarning } from './ExitWarning.js';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';
import { PermissionQueue } from '../permissions/PermissionQueue.js';
import { usePermissionQueueItems } from '../permissions/usePermissionQueue.js';
import { PendingToolConfirmationQueue } from './PendingToolConfirmationQueue.js';
import { usePendingHistory } from '../contexts/PendingHistoryContext.js';
import { useSessionGate } from '../contexts/SessionGateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import type { UIState } from '../contexts/UIStateContext.js';

/**
 * Activates the Dialog keyboard context for dialogs that bypass DialogManager
 * (e.g. /about and full-screen command panels).
 */
// /about や全画面のコマンドパネルなど DialogManager を通らない画面に、Dialog のキー入力コンテキストを設定する。
export function DialogContextBridge({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  useRegisterKeyboardContext('Dialog', true);
  const themeRevision = useThemeRevision();
  // Refresh stored dialog elements without changing type/key or losing state.
  // 保存したダイアログ要素の種類とキーを保って更新し、内部状態を維持する。
  // 【補足】customDialog は「作成済みの React 要素」として UIState に保存されているため、テーマを変えても
  // 自動では描き直されない。テーマ変更（themeRevision）のたびに cloneElement で要素を複製し、新しい色で
  // 再描画させる。type と key が同じなので React は同じ部品とみなし、内部状態は失われない。
  // `void themeRevision;` は依存配列に入れた値を「使っている」と明示して lint 警告を避けるための書き方。
  const themedChildren = useMemo(() => {
    void themeRevision;
    return Children.map(children, (child) =>
      isValidElement(child) ? cloneElement(child) : child,
    );
  }, [children, themeRevision]);
  return <>{themedChildren}</>;
}

/**
 * Dialogs live outside MainContent, so they do not pass through MessageSlot's
 * inter-message spacing. Keep the feed-to-dialog boundary consistent here
 * instead of requiring every dialog implementation to add its own margin.
 */
// ダイアログは MainContent の外にあるため、メッセージ間の余白を設ける MessageSlot を通らない。
// 履歴とダイアログの間隔はここでそろえ、各ダイアログに同じ余白設定を持たせずに済むようにする。
function DialogSurface({
  children,
  addTopSpacing = true,
}: {
  children: React.ReactNode;
  addTopSpacing?: boolean;
}): React.JSX.Element {
  return (
    <Box flexDirection="column" marginTop={addTopSpacing ? 1 : 0}>
      {children}
    </Box>
  );
}

/**
 * Mounts the product session gate above every other control. It stays mounted
 * whether or not it shows anything, so its state survives hiding.
 */
// 製品固有のセッション確認を他の操作より優先して配置する。
// 表示するものがないときもマウントを保ち、画面を隠しても内部状態が残るようにする。
function SessionGateMount({
  visible,
}: {
  visible: boolean;
}): React.JSX.Element | null {
  // 【補足】Gate は製品ごとに差し込める部品（例: ログインや利用規約の確認画面）で、未設定なら null。
  // 表示中だけ 'Dialog' キーボードコンテキストを有効にしてキー入力を受け取る。
  const Gate = useSessionGate();
  const { onSessionGateStateChange } = useUIActions();
  useRegisterKeyboardContext('Dialog', visible);
  if (!Gate) return null;
  return (
    <Box flexDirection="column" marginTop={visible ? 1 : 0}>
      <Gate onStateChange={onSessionGateStateChange} />
    </Box>
  );
}

function PendingToolConfirmationQueueFromContext(): React.JSX.Element {
  const { pendingHistoryItems } = usePendingHistory();
  return (
    <PendingToolConfirmationQueue pendingHistoryItems={pendingHistoryItems} />
  );
}

export function useMainControlsMode(uiState: UIState) {
  const { requestViewportReset } = useApp();

  // Permission pipeline queue — rendered in the controls area so it
  // participates in the same mutual-exclusion ternary as customDialog,
  // DialogManager, and Composer.  Priority order:
  //   fullScreenDialog > customDialog > PermissionQueue >
  //   DialogManager > Composer
  // 権限確認のキューを入力操作欄に置き、他の画面や入力欄と同時に出ないようにする。
  // 優先する順は、全画面ダイアログ、カスタムダイアログ、権限確認キュー、DialogManager、Composer。
  const permissionQueueItems = usePermissionQueueItems();
  const showPermissionQueue = permissionQueueItems.length > 0;
  // Deliberately reads the published boolean rather than subscribing to the
  // pending items: MainControls wraps an un-memoized Composer, and a
  // per-delta subscription here would re-render it on every streaming chunk.
  // 処理中の項目そのものを購読せず、公開された真偽値を読む。
  // MainControls はメモ化していない Composer を包んでいるため、差分ごとに購読するとトークンが届くたびに入力欄も再描画してしまう。
  const showPendingToolConfirmationFallback =
    !showPermissionQueue && uiState.hasPendingToolConfirmation;
  // 【補足】ネストした三項演算子で、上に書いた条件ほど優先されるモード名（文字列リテラル型）を 1 つ決める。
  const controlsMode = uiState.sessionGateVisible
    ? 'session-gate'
    : uiState.customDialog
      ? 'custom-dialog'
      : showPermissionQueue
        ? 'permission-queue'
        : showPendingToolConfirmationFallback
          ? 'pending-confirmation'
          : uiState.dialogsVisible
            ? 'dialog-manager'
            : 'composer';
  // 【補足】ダイアログ等から入力欄（composer）に戻った瞬間を検出し、Ink に表示領域のリセットを依頼する。
  // ダイアログの方が背が高いことが多く、戻ったときに古い描画の残骸が画面に残るのを防ぐ【推測】。
  // useRef は再描画をまたいで値を保持する箱（state と違い、書き換えても再描画を起こさない）。
  // useLayoutEffect は描画結果が画面に出る前に同期的に走る effect。
  const previousControlsModeRef = useRef<typeof controlsMode | null>(null);

  useLayoutEffect(() => {
    const previous = previousControlsModeRef.current;
    previousControlsModeRef.current = controlsMode;

    if (
      previous !== null &&
      previous !== 'composer' &&
      controlsMode === 'composer'
    ) {
      requestViewportReset?.();
    }
  }, [controlsMode, requestViewportReset]);

  return controlsMode;
}

/** Shared dialog and permission surfaces, rendered instead of a composer. */
// 入力欄の代わりに表示する、共通のダイアログと権限確認の領域。
export const MainControlsDialogs = ({
  uiState,
}: {
  uiState: UIState;
}): React.JSX.Element => {
  const permissionQueueItems = usePermissionQueueItems();
  const showPermissionQueue = permissionQueueItems.length > 0;
  const showPendingToolConfirmationFallback =
    !showPermissionQueue && uiState.hasPendingToolConfirmation;
  return (
    <>
      {uiState.sessionGateVisible ? null : uiState.customDialog ? (
        <DialogSurface>
          <DialogContextBridge>{uiState.customDialog}</DialogContextBridge>
        </DialogSurface>
      ) : showPermissionQueue ? (
        <PermissionQueue items={permissionQueueItems} />
      ) : showPendingToolConfirmationFallback ? (
        <PendingToolConfirmationQueueFromContext />
      ) : uiState.dialogsVisible ? (
        // FolderTrustDialog keeps its own top margin because that row is part
        // of its overflow-height calculation. All other managed dialogs use
        // the shared feed-to-dialog spacing.
        // FolderTrustDialog の上余白は、内容が表示領域を超えるかの高さ計算に含まれるため、そのまま自身で管理する。
        // 他の管理対象ダイアログは履歴との間隔を共通処理に任せる。
        <DialogSurface addTopSpacing={!uiState.isFolderTrustDialogOpen}>
          <DialogManager terminalWidth={uiState.terminalWidth} />
        </DialogSurface>
      ) : null}
    </>
  );
};

// 【補足】SessionGateMount は表示の有無にかかわらず常にマウントし（状態を保持するため）、
// その下に「入力欄」か「ダイアログ類」のどちらかを出す。最後に Ctrl+C/Ctrl+D の終了警告（ExitWarning）。
export const MainControlsBody = ({
  uiState,
}: {
  uiState: UIState;
}): React.JSX.Element => {
  useThemeRevision();
  const controlsMode = useMainControlsMode(uiState);
  return (
    <>
      <SessionGateMount visible={uiState.sessionGateVisible} />
      {controlsMode === 'composer' ? (
        <Composer isFocused={true} />
      ) : (
        <MainControlsDialogs uiState={uiState} />
      )}
      <ExitWarning />
    </>
  );
};

// 【補足】mainControlsRef で操作エリアの実際の高さを測り、履歴エリアに使える高さの計算に使う【推測】。
// flexShrink/flexGrow=0 で、履歴が長くても操作エリアが押しつぶされないようにしている。
const MainControlsComponent = ({ uiState }: { uiState: UIState }) => (
  <Box
    flexDirection="column"
    ref={uiState.mainControlsRef}
    flexShrink={0}
    flexGrow={0}
    width={uiState.terminalWidth}
  >
    <MainControlsBody uiState={uiState} />
  </Box>
);
MainControlsComponent.displayName = 'MainControls';

export const MainControls = memo(MainControlsComponent);
