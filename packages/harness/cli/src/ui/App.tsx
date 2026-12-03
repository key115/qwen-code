/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話型 TUI（Ink + React で描画するターミナル UI）の
// ルートコンポーネント App を定義する。実際の画面構成は layouts/DefaultAppLayout.tsx に任せ、
// ここでは (1) テーマ変更時の再描画、(2) ストリーミング状態の Context 配布、
// (3) /release-notes コマンドが有効なときだけ変更履歴のバックグラウンド更新、を担う。
// AppContainer.tsx（状態管理の本体）の内側で描画される。
import { memo, useEffect } from 'react';
import { startChangelogRefresh } from '../changelog/changelogRefresh.js';
import { releaseNotesCommand } from './commands/releaseNotesCommand.js';
import { useThemeRevision } from './hooks/useThemeRevision.js';
import { useUIState } from './contexts/UIStateContext.js';
import { StreamingContext } from './contexts/StreamingContext.js';
import { DefaultAppLayout } from './layouts/DefaultAppLayout.js';

const AppComponent = () => {
  // 【補足】useThemeRevision() はテーマ切り替え時に値が変わるフックで、呼ぶだけで
  // App が再レンダリングされ、新しい配色（colors.ts の getter 経由）が反映される。
  useThemeRevision();
  const uiState = useUIState();
  // 【補足】登録済みスラッシュコマンドに CLI 標準の /release-notes が含まれるかを判定する。
  // 製品（harness を組み込む側）がこのコマンドを外している場合は、変更履歴の取得自体を行わない。
  // `?.` はオプショナルチェーン（null/undefined なら undefined を返す）で、`=== true` で boolean に揃えている。
  const usesCliReleaseNotes =
    uiState.slashCommands?.some(
      (command) => command.action === releaseNotesCommand.action,
    ) === true;
  // 【補足】useEffect の戻り値は「後始末（cleanup）関数」。startChangelogRefresh() が返す
  // 停止関数を返すことで、アンマウント時やフラグ変化時に購読が解除される。
  useEffect(() => {
    if (!usesCliReleaseNotes) return undefined;
    return startChangelogRefresh();
  }, [usesCliReleaseNotes]);

  return (
    <StreamingContext.Provider value={uiState.streamingState}>
      <DefaultAppLayout />
    </StreamingContext.Provider>
  );
};

AppComponent.displayName = 'App';

// 【補足】memo() は props が変わらない限り再レンダリングを省く React の最適化（Java でいう
// 結果キャッシュに近い）。App は props を取らないため、Context やフック起因の更新でのみ再描画される。
export const App = memo(AppComponent);
