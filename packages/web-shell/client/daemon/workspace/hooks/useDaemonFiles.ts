/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonGlobOptions, DaemonWorkspaceActions } from '../types.js';

// 【補足】このファイルの役割: ワークスペース内ファイル操作（glob 検索・バイト読み込み・書き込み・編集・
// stat・ディレクトリ一覧）の関数だけを DaemonWorkspaceActions から取り出して返す React フック。
// 状態（loading 等）は持たず、関数を渡すだけ。daemon-react-sdk.ts 経由で外部公開される。
// 実体は DaemonWorkspaceProvider.tsx の workspaceActions（デーモンの /file 系 REST ルートを呼ぶ）。

// 【補足】戻り値型の `Pick<T, 'a' | 'b'>` は T から指定キーだけを持つ型を作るユーティリティ型。
// `& { glob: ... }` は交差型（intersection type）で、globWorkspace の別名 glob を追加している。
// `DaemonWorkspaceActions['globWorkspace']` はインデックスアクセス型で、そのメソッドの型そのものを指す。
export function useDaemonFiles(): Pick<
  DaemonWorkspaceActions,
  | 'globWorkspace'
  | 'readFileBytes'
  | 'writeFile'
  | 'editFile'
  | 'stat'
  | 'listDirectory'
> & { glob: DaemonWorkspaceActions['globWorkspace'] } {
  const actions = useDaemonWorkspaceActions();
  return {
    glob: actions.globWorkspace,
    globWorkspace: actions.globWorkspace,
    readFileBytes: actions.readFileBytes,
    writeFile: actions.writeFile,
    editFile: actions.editFile,
    stat: actions.stat,
    listDirectory: actions.listDirectory,
  };
}

export type { DaemonGlobOptions };
