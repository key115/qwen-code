/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 対話 UI が使う「プロジェクトの実行環境（runtime = Config + 設定 + テーマエラー）」を保持し、
// 別プロジェクトのセッションを再開（resume）するときに runtime を安全に作り直すフック。
// 主な呼び出し元: packages/harness/cli/src/interactiveCli.tsx の AppWrapper 内 useInteractiveProject(...)。
// runtime が undefined の間は AppWrapper がアプリ本体（AppContainer）を描画しないため、
// 「runtime を undefined にする → 古い UI がアンマウントされる」という React の仕組みを使って切り替えを順序立てている。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionResumeData } from '@qwen-code/core';
import { runLogger } from '@qwen-code/core';
import type {
  InteractiveProjectRuntime,
  RebuildInteractiveProject,
} from '../../interactiveProjectRuntime.js';
import type { SessionResumeOptions } from './useSessionResume.js';
import {
  clearSettingsCache,
  restoreLoadedEnvironment,
} from '../../config/settings.js';

export function useInteractiveProject(
  initial: InteractiveProjectRuntime,
  rebuild?: RebuildInteractiveProject,
) {
  const [runtime, setRuntime] = useState<InteractiveProjectRuntime | undefined>(
    initial,
  );
  const [error, setError] = useState<Error>();
  const [resumedSessionData, setResumedSessionData] =
    useState<SessionResumeData>();
  const [resumeOptions, setResumeOptions] = useState<SessionResumeOptions>();
  // 【補足】Promise の resolve 関数を ref に保存しておき、別の場所（エフェクトや子コンポーネントからの通知）で
  // 呼ぶことで「await で特定のイベントを待つ」仕組みを作っている。
  // - unmounted: runtime が undefined になり、古い UI のアンマウントが反映されたら resolve される。
  // - completed: 新しい runtime で起動時の再開処理が終わったら成否付きで resolve される（onInitialResumeComplete 経由）。
  // - switching: 切り替え中の多重実行を防ぐフラグ。
  const unmounted = useRef<(() => void) | undefined>(undefined);
  const completed = useRef<((success: boolean) => void) | undefined>(undefined);
  const switching = useRef(false);
  const initialPromptSubmitted = useRef(false);

  // 【補足】runtime が undefined になった描画のコミット後に実行される＝古い子ツリーのアンマウントが済んだ合図。
  useEffect(() => {
    if (!runtime) {
      unmounted.current?.();
      unmounted.current = undefined;
    }
  }, [runtime]);

  // 【補足】セッション再開の手順:
  // 1. runtime を undefined にして古いプロジェクトの UI をアンマウントし、それを待つ。
  // 2. rebuild() で選択されたセッション用の新しい runtime を作る。
  // 3. 再開データと共に新しい runtime をセットし、新しい UI からの再開完了通知（completed）を待つ。
  // 4. 失敗なら新しい UI も外し、新しい Config を破棄（dispose）して、環境変数と設定キャッシュを元に戻してからエラーにする。
  // 5. 例外は error state に入れて false を返す（呼び出し側は失敗メッセージを表示する）。
  // 前提が揃わない（rebuild 未指定・runtime なし・切り替え中）なら何もせず false。
  const resume = useCallback(
    async (
      data: SessionResumeData,
      options: SessionResumeOptions,
    ): Promise<boolean> => {
      if (!rebuild || !runtime || switching.current) return false;
      switching.current = true;
      const previous = runtime;
      // 等待旧项目子树卸载，避免 Provider 的订阅继续消费已经 dispose 的 Config。
      // 旧プロジェクトの子ツリーがアンマウントされるのを待つ。Provider の購読が、破棄（dispose）済みの Config を使い続けないようにするため。
      const didUnmount = new Promise<void>((resolve) => {
        unmounted.current = resolve;
      });
      setRuntime(undefined);
      await didUnmount;
      try {
        const next = await rebuild(previous.config, data);
        const didResume = new Promise<boolean>((resolve) => {
          completed.current = resolve;
        });
        setResumedSessionData(data);
        setResumeOptions(options);
        setRuntime(next);
        const success = await didResume;
        if (!success) {
          // Resume 失败的子树会先关闭 Writer，再通知此处释放项目资源。
          // 再開に失敗した子ツリーは、先に Writer（セッション記録の書き込み）を閉じてから、ここにプロジェクト資源の解放を通知する。
          const didFailUnmount = new Promise<void>((resolve) => {
            unmounted.current = resolve;
          });
          setRuntime(undefined);
          await didFailUnmount;
          try {
            await next.config.dispose();
          } finally {
            restoreLoadedEnvironment();
            clearSettingsCache();
          }
          throw new Error('Failed to restore the selected session.');
        }
        return true;
      } catch (cause) {
        const failure =
          cause instanceof Error ? cause : new Error(String(cause));
        runLogger.warn('[session.resume] project_rebuild_failed', failure);
        setError(failure);
        return false;
      } finally {
        completed.current = undefined;
        switching.current = false;
      }
    },
    [rebuild, runtime],
  );

  const onInitialResumeComplete = useCallback((success: boolean) => {
    completed.current?.(success);
  }, []);

  return {
    runtime,
    error,
    resumedSessionData,
    resumeOptions,
    resume,
    onInitialResumeComplete,
    initialPromptSubmitted,
  };
}
