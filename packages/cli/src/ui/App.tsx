/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { Box, useIsScreenReaderEnabled } from 'ink';
import { useUIState } from './contexts/UIStateContext.js';
import { useSettings } from './contexts/SettingsContext.js';
import { CORRUPTED_SUFFIX } from '../config/settings.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { StreamingContext } from './contexts/StreamingContext.js';
import { QuittingDisplay } from './components/QuittingDisplay.js';
import { SettingsCorruptedDialog } from './components/SettingsCorruptedDialog.js';
import { ScreenReaderAppLayout } from './layouts/ScreenReaderAppLayout.js';
import { DefaultAppLayout } from './layouts/DefaultAppLayout.js';
import fs from 'node:fs';

// 【補足】このファイルの役割: TUI（Ink による端末 UI）のルートコンポーネント App。
// packages/cli/src/ui/AppContainer.tsx が各種 Context（UIState・Settings 等）を用意したうえで <App /> を
// 描画する。App 自身は状態をほぼ持たず、次の 3 通りの画面を出し分けるだけの薄い層:
// 1. 終了処理中（quittingMessages あり）→ QuittingDisplay
// 2. ワークスペース設定ファイルが壊れていた → SettingsCorruptedDialog（復元して終了 / 破棄して続行）
// 3. 通常時 → スクリーンリーダー有効なら ScreenReaderAppLayout、そうでなければ DefaultAppLayout
// 【補足】React の関数コンポーネント: 関数が JSX（画面の宣言的な記述）を返し、状態が変わるたびに再実行される。
// useState / useUIState などの use〜 は「フック（hook）」で、描画の間で値を保持・購読する仕組み。
export const App = () => {
  const uiState = useUIState();
  const settings = useSettings();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  // 【補足】破損ダイアログを「続行」で閉じたかどうかのローカル状態。
  // `const [値, 更新関数] = useState(初期値)` は配列の分割代入で、更新関数を呼ぶと再描画される。
  const [dismissed, setDismissed] = useState(false);

  if (uiState.quittingMessages) {
    return <QuittingDisplay />;
  }

  // Render corrupted dialog at the top level, before any other UI
  // 破損ダイアログは他のどの UI よりも先に、最上位で描画する
  // 【補足】settings.corruptedPath は、ワークスペースの settings.json が不正な JSON だったときに
  // packages/cli/src/config/settings.ts が退避した「<元ファイル>.corrupted」のパス。
  // - onExit（終了）: 退避コピーを元のパスへ書き戻して破損状態に戻し、退避コピーを削除して終了コード 1 で終了。
  //   書き戻しに失敗しても内容が既に同一なら復元済みとみなす。本当に失敗したら退避コピーは残して終了する。
  // - onContinue（続行）: 退避コピーを削除し、空のワークスペース設定のまま続行する【推測】。
  //   settings.corruptionDialogDismissed を立てて、以降このダイアログを再表示しないようにする。
  // StreamingContext.Provider は子コンポーネントへ現在のストリーミング状態を配る（Context = 依存の受け渡し機構）。
  if (settings.corruptedPath && !dismissed) {
    return (
      <StreamingContext.Provider value={uiState.streamingState}>
        <Box marginX={2}>
          <SettingsCorruptedDialog
            corruptedPath={settings.corruptedPath}
            wasRecovered={settings.wasRecovered}
            onExit={() => {
              if (
                settings.corruptedPath &&
                fs.existsSync(settings.corruptedPath)
              ) {
                const settingsPath = settings.corruptedPath.slice(
                  0,
                  -CORRUPTED_SUFFIX.length,
                );
                try {
                  fs.copyFileSync(settings.corruptedPath, settingsPath);
                } catch (e) {
                  let alreadyRestored = false;
                  try {
                    alreadyRestored = fs
                      .readFileSync(settingsPath)
                      .equals(fs.readFileSync(settings.corruptedPath));
                  } catch {
                    // Retain the copy when either file cannot be compared.
                    // どちらかのファイルを比較できない場合は退避コピーを残す。
                  }
                  if (!alreadyRestored) {
                    writeStderrLine(
                      `Failed to restore corrupted file: ${e instanceof Error ? e.message : String(e)}`,
                    );
                    process.exit(1);
                    return;
                  }
                }
                try {
                  fs.unlinkSync(settings.corruptedPath);
                } catch (e) {
                  writeStderrLine(
                    `Settings restored, but could not remove ${settings.corruptedPath}: ${e instanceof Error ? e.message : String(e)}`,
                  );
                }
              }
              process.exit(1);
            }}
            onContinue={() => {
              if (
                settings.corruptedPath &&
                fs.existsSync(settings.corruptedPath)
              ) {
                try {
                  fs.unlinkSync(settings.corruptedPath);
                } catch (e) {
                  writeStderrLine(
                    `Could not remove ${settings.corruptedPath}: ${e instanceof Error ? e.message : String(e)}`,
                  );
                }
              }
              settings.corruptionDialogDismissed = true;
              setDismissed(true);
            }}
          />
        </Box>
      </StreamingContext.Provider>
    );
  }

  // 【補足】通常時のレイアウト選択。スクリーンリーダー利用時はアクセシビリティ向けの簡素なレイアウトを使う。
  return (
    <StreamingContext.Provider value={uiState.streamingState}>
      {isScreenReaderEnabled ? <ScreenReaderAppLayout /> : <DefaultAppLayout />}
    </StreamingContext.Provider>
  );
};
