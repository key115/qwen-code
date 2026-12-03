/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CommandKind,
  type SlashCommand,
  type CommandContext,
} from './types.js';
import {
  DiffBrowser,
  type DiffBrowserState,
} from '../components/DiffBrowser.js';
import { DiffFileView } from '../components/DiffFileView.js';
import type { DiffFile } from '../utils/gitDiff.js';

// 【補足】このファイルの役割: スラッシュコマンド /diff の定義。未コミットの git 変更を
// DiffBrowser（変更ファイル一覧）で表示し、ファイルを選ぶと DiffFileView で差分を全画面表示する。
// 全画面表示を閉じると一覧ダイアログに戻る。読み取りのみなので応答中でも実行可（isSafeConcurrent）。
export const diffCommand: SlashCommand = {
  name: 'diff',
  description: 'Show uncommitted git changes',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: (context: CommandContext) => {
    // The layout unmounts the browser during full-screen previews. Keep its
    // state for this invocation only, so returning restores the review position.
    // 全画面プレビュー中は一覧をアンマウントする。
    // このコマンド実行中だけ状態を保ち、一覧に戻ったときにレビューの位置を復元する。
    const browserState: DiffBrowserState = { query: '' };
    // 【補足】onOpenFile: 一覧でファイルを選ぶと、差分ビューを全画面コンポーネントとして表示する。
    return {
      type: 'custom_dialog',
      component: (
        <DiffBrowser
          state={browserState}
          onClose={() => context.ui.removeComponent()}
          onOpenFile={(file: DiffFile) => {
            context.ui.setFullScreenComponent(
              <DiffFileView
                file={file}
                onClose={() => context.ui.removeFullScreenComponent()}
              />,
            );
          }}
        />
      ),
    };
  },
};
