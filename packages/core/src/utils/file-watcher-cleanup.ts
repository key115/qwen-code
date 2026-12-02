/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイル監視（file watcher、chokidar 等）を閉じる処理を一元化する。
// macOS では watcher.close() が FSEvents ストリームを同期的に作り直すため遅く、プロセス終了時の
// 後片付けをブロックしてしまう。そこで「終了直前」フラグが立っていれば close せずリスナー解除だけにする。
// 主な利用箇所: closeFileWatcher は packages/cli/src/config/settingsWatcher.ts、
// packages/core/src/skills/skill-manager.ts など。prepareFileWatchersForProcessExit は
// packages/cli/src/ui/AppContainer.tsx、packages/cli/src/acp-integration/acpAgent.ts などの終了処理から呼ばれる。
// 【補足】モジュールスコープの変数（Java の static フィールドに相当）でプロセス全体の状態を保持している。
let exitingProcess = false;

/** Only call when the CLI will exit after resource cleanup. （リソースの後片付けの後に CLI が終了する場合にのみ呼ぶこと。） */
export function prepareFileWatchersForProcessExit(): void {
  exitingProcess = process.platform === 'darwin';
}

export function closeFileWatcher(
  watcher:
    | {
        close(): void | Promise<void>;
        removeAllListeners(event: string): unknown;
      }
    | undefined,
): Promise<void> {
  if (!watcher) return Promise.resolve();
  if (exitingProcess) {
    // macOS closes rebuild the native FSEvents stream synchronously. During
    // final process exit, the OS can reclaim handles without blocking the
    // writer/lock/subprocess cleanup that still needs to run.
    //
    // 日本語
    // macOS では close 時にネイティブの FSEvents ストリームが同期的に再構築される。
    // 最終的なプロセス終了時であれば、OS がハンドルを回収してくれるので、まだ実行が必要な
    // writer・ロック・サブプロセスの後片付けをブロックせずに済む。
    // 【補足】close() を呼ばない代わりに 'all' / 'change' イベントのリスナーを外し、
    // 終了処理中にファイル変更コールバックが走らないようにしている。
    watcher.removeAllListeners('all');
    watcher.removeAllListeners('change');
    return Promise.resolve();
  }
  return Promise.resolve(watcher.close());
}
