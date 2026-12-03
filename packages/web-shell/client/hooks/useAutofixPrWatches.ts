/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/autofix-pr` コマンドで登録された「PR 監視（autofix PR watch）」の一覧を、
// 複数ワークスペースについてデーモンから定期的（15 秒ごと）に取得するフック。
// 監視は CI ゲートの発火や自動修正ラウンドの実行に応じて状態が変わる。
// 主な利用元: App.tsx、components/dialogs/AutofixPrWatchesDialog.tsx、
// components/dialogs/ScheduledTasksDialog.tsx。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useWorkspaceActions,
  type DaemonAutofixPrWatchList,
} from '@qwen-code/web-shell/daemon-react-sdk';

/** A watch moves when a gate fires or a round runs: minutes, not seconds. （監視の状態はゲートの発火やラウンドの実行で変わり、その間隔は秒ではなく分単位なので、ポーリングは低頻度でよい） */
export const AUTOFIX_PR_WATCHES_RELOAD_MS = 15_000;

/** The key a workspace's list is under: its id, or '' for the primary. （ワークスペースの一覧を格納するキー。ワークスペース ID、プライマリなら空文字 ''） */
export function autofixPrWatchesKey(workspaceId: string | undefined): string {
  return workspaceId ?? '';
}

export interface AutofixPrWatchesState {
  /** Each workspace's watches, by `autofixPrWatchesKey`; missing while it
   * loads or when it failed.
   * （各ワークスペースの監視一覧。キーは `autofixPrWatchesKey`。読み込み中や失敗時はエントリが無い） */
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  /** The first workspace that failed, if any. （最初に失敗したワークスペースのエラーメッセージ。無ければ null） */
  error: string | null;
  loaded: boolean;
  reload: () => Promise<void>;
}

/**
 * The `/autofix-pr` watches of the given workspaces (`undefined` is the
 * primary), polled on a slow lane while `enabled`. One workspace failing
 * keeps the others.
 *
 * 日本語
 * 指定したワークスペース群（`undefined` はプライマリ）の `/autofix-pr` 監視を、`enabled` の間だけ
 * 低頻度でポーリングする。1 つのワークスペースが失敗しても、他のワークスペースの結果は残す。
 * 【補足】処理の要点:
 * - key: workspaceIds を JSON 文字列化したもの。配列が毎回新しく作られても、内容が同じなら
 *   useCallback / useEffect の依存が変わらず、ポーリングが不必要に再起動しない
 * - seqRef: 要求の通し番号。古い要求の応答が後から届いても、最新でなければ state を更新しない（競合対策）
 * - Promise.all で全ワークスペースを並列取得し、失敗したものは null にして除外する
 * - ポーリングは setInterval ではなく「完了後に setTimeout で次を予約」する方式なので、要求が重ならない
 */
export function useAutofixPrWatches(
  enabled: boolean,
  workspaceIds: ReadonlyArray<string | undefined>,
): AutofixPrWatchesState {
  const actions = useWorkspaceActions();
  const [lists, setLists] = useState<
    ReadonlyMap<string, DaemonAutofixPrWatchList>
  >(() => new Map());
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const seqRef = useRef(0);
  // Stable across renders that pass an equal list.
  // 同じ内容の一覧を渡す描画の間では値が変わらない（安定した依存キー）。
  const key = JSON.stringify(workspaceIds.map(autofixPrWatchesKey));

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    if (!enabled) return;
    let firstError: string | null = null;
    const results = await Promise.all(
      (JSON.parse(key) as string[]).map(async (id) => {
        try {
          return [
            id,
            await actions.listAutofixPrWatches(id === '' ? undefined : id),
          ] as const;
        } catch (err) {
          firstError ??= err instanceof Error ? err.message : String(err);
          return null;
        }
      }),
    );
    if (seq !== seqRef.current) return;
    setLists(
      new Map(
        results.filter(
          (entry): entry is readonly [string, DaemonAutofixPrWatchList] =>
            entry !== null,
        ),
      ),
    );
    setError(firstError);
    setLoaded(true);
  }, [actions, enabled, key]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer = 0;
    const run = async () => {
      await reload();
      if (cancelled) return;
      timer = window.setTimeout(() => void run(), AUTOFIX_PR_WATCHES_RELOAD_MS);
    };
    void run();
    return () => {
      cancelled = true;
      // A load in flight answers no one now.
      // 進行中の読み込みは、もう誰にも応答しない（通し番号を進めて、その結果を捨てさせる）。
      seqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [enabled, reload]);

  return { lists, error, loaded, reload };
}
