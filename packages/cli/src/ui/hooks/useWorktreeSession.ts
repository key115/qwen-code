/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のセッションが git worktree（enter_worktree ツールで作る作業用ツリー）上で
// 動作中かを、サイドカー JSON ファイルを監視して React 側へ伝えるフック。
// 呼び出し元: ui/AppContainer.tsx と ui/opentui/opentui-app-shell.tsx の useWorktreeSession(config)。
// 戻り値はフッターの worktree 表示などに使われる。ファイルの読み取りは core の
// services/worktreeSessionService.ts の readWorktreeSession()。
import { useState, useEffect } from 'react';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { WorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { readWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

/**
 * Watches the active session's WorktreeSession sidecar file and returns
 * its current contents (or `null` when no active worktree exists).
 *
 * The sidecar lives at `<chatsDir>/<sessionId>.worktree.json`. We watch the
 * directory rather than the file directly because the file may not exist
 * yet when `enter_worktree` hasn't run. Directory watchers also catch
 * rename/delete events that file watchers miss.
 *
 * Known limitation: `fs.watch` holds an inode handle to `chatsDir` at
 * mount time. If the directory is deleted out-of-band (manual cleanup,
 * antivirus quarantine, reset scripts) and then recreated, the watcher
 * does NOT re-attach to the new inode — the Footer indicator stops
 * responding to sidecar changes until the session restarts. In normal
 * use `chatsDir` is stable for the session's lifetime; if rotation
 * becomes a real failure mode, add a polling fallback or listen for
 * `watcher.on('error')` and re-run `setupWatcher`. (PR #4174 review
 * #3256239608.)
 *
 * 日本語
 * アクティブなセッションの WorktreeSession サイドカーファイルを監視し、その現在の内容を返す
 * （アクティブな worktree が無いときは `null`）。
 *
 * サイドカーは `<chatsDir>/<sessionId>.worktree.json` にある。`enter_worktree` がまだ実行されていないと
 * ファイル自体が存在しない可能性があるため、ファイルではなくディレクトリを監視する。
 * ディレクトリの監視は、ファイル監視では取りこぼすリネーム/削除イベントも捕捉できる。
 *
 * 既知の制約: `fs.watch` はマウント時点の `chatsDir` の inode ハンドルを保持する。ディレクトリが外部要因
 * （手動の掃除、アンチウイルスの隔離、リセットスクリプト）で削除されて再作成されると、ウォッチャーは
 * 新しい inode に付け直されない。そのためセッションを再起動するまで、フッターの表示がサイドカーの
 * 変更に反応しなくなる。通常の利用では `chatsDir` はセッション中ずっと変わらないので、入れ替わりが
 * 実際の障害要因になったら、ポーリングによるフォールバックを足すか、`watcher.on('error')` を監視して
 * `setupWatcher` を再実行すること。（PR #4174 のレビュー #3256239608）
 */
export function useWorktreeSession(config: Config): WorktreeSession | null {
  // 【補足】読み込んだ結果をどの sessionId のものかと組で保持する。セッションが切り替わった直後に
  // 前セッションの値を返さないよう、最後の return で sessionId を照合している。
  const [loaded, setLoaded] = useState<{
    sessionId: string;
    session: WorktreeSession | null;
  } | null>(null);
  const sessionId = config.getSessionId();

  useEffect(() => {
    // 【補足】シェル実行サンドボックス有効時は worktree 表示を行わない（監視もしない）。
    // `?.()` はメソッドが未定義なら呼ばずに undefined を返すオプショナル呼び出し。
    if (config.getShellExecutionSandbox?.()) {
      setLoaded(null);
      return;
    }
    let cancelled = false;
    let readSequence = 0;

    // 【補足】readSequence は読み込みの通し番号。監視イベントが連続して非同期読み込みが重なっても、
    // 最後に開始した読み込みの結果だけを反映する（古い結果による上書きを防ぐ）。
    // worktreeRemoved が設定されている＝worktree は削除済みなので null 扱いにする。
    const safeLoad = async () => {
      const sequence = ++readSequence;
      try {
        const filePath = config
          .getSessionService()
          .getWorktreeSessionPath(sessionId);
        const ws = await readWorktreeSession(filePath);
        if (!cancelled && sequence === readSequence) {
          setLoaded({
            sessionId,
            session: ws?.worktreeRemoved === undefined ? ws : null,
          });
        }
      } catch {
        if (!cancelled && sequence === readSequence) {
          setLoaded({ sessionId, session: null });
        }
      }
    };

    void safeLoad();

    const filePath = config
      .getSessionService()
      .getWorktreeSessionPath(sessionId);
    const dirPath = path.dirname(filePath);
    const fileName = path.basename(filePath);

    let watcher: fs.FSWatcher | undefined;

    const setupWatcher = async () => {
      try {
        await fsPromises.mkdir(dirPath, { recursive: true });
        if (cancelled) return;
        watcher = fs.watch(dirPath, (_eventType, filename) => {
          // 【補足】filename はプラットフォームによって null になり得るので、その場合も念のため再読み込みする。
          if (filename === null || filename.toString() === fileName) {
            void safeLoad();
          }
        });
        await safeLoad();
      } catch {
        // Watcher setup is best-effort
        // ウォッチャーの設定はベストエフォート（失敗しても無視する）。
      }
    };

    void setupWatcher();

    return () => {
      cancelled = true;
      watcher?.close();
    };
  }, [config, sessionId]);

  return loaded?.sessionId === sessionId ? loaded.session : null;
}
