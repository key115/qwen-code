/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /diff ダイアログ（ui/components/DiffDialog.tsx）の「Current」タブ用に、
// 作業ツリーと HEAD の差分（ファイルごとの統計と hunk）を git から読み込むフック。
// 実際の git 呼び出しはコアの utils/gitDiff.ts（fetchGitDiff / fetchGitDiffHunks）が行う。
// シェル実行がサンドボックス化されている場合は git を実行せず、空の結果を返す。
import { ConfigContext } from '../contexts/ConfigContext.js';
import { useContext, useEffect, useState } from 'react';
import type { StructuredPatchHunk as Hunk } from 'diff';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  fetchGitDiff,
  fetchGitDiffHunks,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { GitDiffResult } from '@qwen-code/qwen-code-core/utils/gitDiff.js';

const debugLogger = createDebugLogger('DiffDialog');

export interface CurrentDiffData {
  /** `null` ⇒ not a git repo / HEAD missing / mid-rebase / etc. （`null` は git リポジトリでない、HEAD がない、rebase 中などを表す。） */
  result: GitDiffResult | null;
  // 【補足】キーはファイルパス、値はそのファイルの差分 hunk（変更ブロック）の配列。
  hunks: Map<string, Hunk[]>;
  loading: boolean;
}

/**
 * Loads "working tree vs HEAD" stats and hunks **once at mount**. Mirrors
 * the data shape `fetchGitDiff` already returns so renderers can be
 * driven from a single contract — see `DiffDialog`.
 *
 * Snapshot semantics: the dialog's "Current" tab reflects the state at
 * the moment `/diff` was opened, not the live worktree. Re-fetching on
 * every render would flicker the UI as users navigate between sources;
 * users who want a fresh view can close and reopen `/diff`. The
 * `cwd`-only dependency reinforces this — typing in another shell pane
 * does not retrigger the fetch.
 *
 * Failures are swallowed and surfaced as the empty result (the dialog
 * displays an explanatory empty-state instead of crashing), matching
 * how non-interactive `/diff` already behaves. We log them at the debug
 * level so an operator can still trace permission flips, corrupt index
 * files, or other git failures.
 *
 * 日本語
 * 「作業ツリー vs HEAD」の統計と hunk を **マウント時に 1 回だけ** 読み込む。
 * `fetchGitDiff` が既に返しているデータ形状に合わせているので、描画側は単一の契約で動かせる（`DiffDialog` を参照）。
 *
 * スナップショットの意味論: ダイアログの「Current」タブは、ライブの作業ツリーではなく
 * `/diff` を開いた時点の状態を表す。レンダリングのたびに再取得すると、ユーザーがソース間を移動するたびに
 * UI がちらつく。最新の内容を見たい場合は `/diff` を閉じて開き直せばよい。依存が `cwd` のみであることも
 * この方針を補強しており、別のシェルペインで入力しても再取得は起きない。
 *
 * 失敗は握りつぶして空の結果として表に出す（ダイアログはクラッシュせず、説明付きの空状態を表示する）。
 * これは非対話モードの `/diff` の既存の挙動と一致する。ただし debug レベルでログを残すので、
 * 運用者は権限の変化、壊れた index ファイル、その他の git の失敗を追跡できる。
 */
export function useDiffData(cwd: string | undefined): CurrentDiffData {
  const config = useContext(ConfigContext);
  const sandboxed = Boolean(config?.getShellExecutionSandbox?.());
  const [result, setResult] = useState<GitDiffResult | null>(null);
  const [hunks, setHunks] = useState<Map<string, Hunk[]>>(new Map());
  const [loading, setLoading] = useState(true);

  // 【補足】非同期処理の典型パターン:
  //   1. cancelled フラグを用意し、クリーンアップ（アンマウントや cwd 変化）で true にする。
  //   2. 統計と hunk の取得を Promise.all で並行実行する。各 Promise は個別に .catch して既定値に変換するので、
  //      片方が失敗してももう片方の結果は使える。
  //   3. 完了時に cancelled なら setState しない（アンマウント後の状態更新を防ぐ）。
  useEffect(() => {
    let cancelled = false;
    if (!cwd || sandboxed) {
      setResult(null);
      setHunks(new Map());
      setLoading(false);
      return;
    }
    setLoading(true);
    Promise.all([
      fetchGitDiff(cwd).catch((err) => {
        debugLogger.debug(`fetchGitDiff failed: ${err}`);
        return null;
      }),
      fetchGitDiffHunks(cwd).catch((err) => {
        debugLogger.debug(`fetchGitDiffHunks failed: ${err}`);
        return new Map<string, Hunk[]>();
      }),
    ])
      .then(([statsRes, hunksRes]) => {
        if (cancelled) return;
        setResult(statsRes);
        setHunks(hunksRes);
        setLoading(false);
      })
      .catch((err) => {
        // Defense-in-depth: each inner promise already swallows its own
        // errors, but a setState during unmount or a future refactor could
        // still throw here. Log and unstick `loading` rather than letting
        // the rejection propagate to the default-handler.
        //
        // 日本語
        // 多重防御: 内側の各 Promise は既に自分のエラーを握りつぶしているが、アンマウント中の setState や
        // 将来のリファクタリングによって、ここで例外が出る可能性は残る。拒否（rejection）を既定のハンドラまで
        // 伝播させず、ログを残して `loading` が true のまま固まらないようにする。
        debugLogger.debug(`useDiffData pipeline failed: ${err}`);
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, sandboxed]);

  return { result, hunks, loading };
}
