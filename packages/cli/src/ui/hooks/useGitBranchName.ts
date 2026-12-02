/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フッター等に表示する現在の git ブランチ名を追跡するフック。
// git サブプロセスを起動せず、コアの utils/gitDirect.ts が .git ディレクトリを直接読んで解決する。
// 更新検知は 2 段構え: (1) reflog の fs.watch（watchRepoBranch）、(2) 5 秒ごとのポーリング（取りこぼし対策）。
// 主な呼び出し元: ui/AppContainer.tsx、ui/opentui/opentui-app-shell.tsx、ui/opentui/dialogs-misc.tsx。
// primeGitBranchName() は ui/startInteractiveUI.tsx から最初の描画前に呼ばれ、結果をモジュール内 Map にキャッシュする。
import { useState, useEffect, useRef } from 'react';
import {
  resolveBranchName,
  watchRepoBranch,
} from '@qwen-code/qwen-code-core/utils/gitDirect.js';

/**
 * Polling interval (ms) for the branch-name fallback. `fs.watch` on the
 * reflog is unreliable on NFS / FUSE / Docker overlay and some Linux
 * filesystems — events can be silently dropped with no recovery path.
 * A lightweight poll every 5 s ensures the footer branch name self-heals
 * within one interval even when the watcher misses a branch switch.
 *
 * 日本語
 * ブランチ名のフォールバック用ポーリング間隔（ミリ秒）。reflog に対する `fs.watch` は
 * NFS / FUSE / Docker の overlay や一部の Linux ファイルシステムでは信頼できず、イベントが黙って失われ、
 * 回復手段もない。5 秒ごとの軽量なポーリングにより、ウォッチャーがブランチ切り替えを取りこぼしても、
 * フッターのブランチ名は 1 間隔以内に自己修復する。
 * 【補足】`5_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
 */
export const BRANCH_POLL_INTERVAL_MS = 5_000;

// 【補足】cwd → 事前解決したブランチ名 のキャッシュ（モジュールスコープなのでプロセス内で共有される）。
const primedBranchNames = new Map<string, string | undefined>();

/**
 * Resolves `cwd`'s branch ahead of the first frame, so the footer does not
 * change (and the screen reflow) right after the prompt becomes usable.
 *
 * 日本語
 * 最初のフレームより前に `cwd` のブランチを解決しておく。これにより、プロンプトが使えるようになった直後に
 * フッターが変化して画面がリフロー（再配置）するのを防ぐ。
 */
export async function primeGitBranchName(cwd: string): Promise<void> {
  primedBranchNames.set(cwd, await resolveBranchName(cwd));
}

/**
 * Tracks the current git branch (or a short commit hash when detached) for
 * `cwd`, read directly from `.git` via core's gitDirect helpers — no `git`
 * subprocess. Re-reads automatically when the repository's reflog moves
 * (branch switch, commit, reset), with a polling fallback for filesystems
 * where `fs.watch` is unreliable (#7828).
 *
 * 日本語
 * `cwd` の現在の git ブランチ（detached HEAD の場合は短いコミットハッシュ）を追跡する。
 * コアの gitDirect ヘルパーで `.git` から直接読み、`git` サブプロセスは使わない。
 * リポジトリの reflog が動いた（ブランチ切り替え、コミット、リセット）ときに自動で読み直し、
 * `fs.watch` が信頼できないファイルシステム向けにポーリングのフォールバックもある（#7828）。
 */
export function useGitBranchName(cwd: string): string | undefined {
  const [branchName, setBranchName] = useState<string | undefined>(() =>
    primedBranchNames.get(cwd),
  );
  // 【補足】非同期の refresh() から最新の branchName を参照するための ref。
  // 同じ名前なら setBranchName を呼ばず、不要な再レンダリングを避ける。
  const branchNameRef = useRef(branchName);
  branchNameRef.current = branchName;

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    // Orders concurrent refreshes (watcher callback + polling interval): a
    // read that started earlier can resolve later and would otherwise
    // overwrite a newer result with a stale branch name.
    //
    // 日本語
    // 並行する refresh（ウォッチャーのコールバックとポーリング）の順序を保証する。先に開始した読み取りが後で
    // 完了すると、新しい結果を古いブランチ名で上書きしてしまうため。
    // 【補足】世代番号（generation）方式: 開始時に番号を採番し、完了時に最新の番号と一致する場合だけ反映する。
    let refreshGeneration = 0;

    const refresh = async () => {
      const generation = ++refreshGeneration;
      const name = await resolveBranchName(cwd);
      if (
        !cancelled &&
        generation === refreshGeneration &&
        name !== branchNameRef.current
      ) {
        setBranchName(name);
      }
    };

    const init = async () => {
      await refresh();
      if (cancelled) return;
      const disposer = await watchRepoBranch(cwd, () => {
        void refresh().catch(() => {});
      });
      // The component may have unmounted while we were resolving the watcher;
      // if so, dispose immediately rather than leaking the subscription.
      //
      // 日本語
      // ウォッチャーを準備している間にコンポーネントがアンマウントされている可能性がある。
      // その場合は購読をリークさせず、すぐに破棄する。
      if (cancelled) {
        disposer();
      } else {
        dispose = disposer;
      }

      if (!cancelled) {
        pollTimer = setInterval(() => {
          void refresh().catch(() => {});
        }, BRANCH_POLL_INTERVAL_MS);
        // Don't keep the process alive just for this timer.
        // このタイマーのためだけにプロセスを生かし続けない。
        // 【補足】Node.js の unref() を呼ぶと、このタイマーだけが残っている場合でもプロセスは終了できる。
        pollTimer.unref?.();
      }
    };

    // Defensive: init() shouldn't reject (resolveBranchName / watchRepoBranch
    // swallow their own errors), but guard so a future change can't surface an
    // unhandled rejection on the render path.
    //
    // 日本語
    // 防御的措置: init() は reject しないはず（resolveBranchName / watchRepoBranch は自身のエラーを握りつぶす）だが、
    // 将来の変更でレンダリング経路に未処理の rejection が出てこないようガードしておく。
    void init().catch(() => {});

    return () => {
      cancelled = true;
      dispose?.();
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [cwd]);

  return branchName;
}
