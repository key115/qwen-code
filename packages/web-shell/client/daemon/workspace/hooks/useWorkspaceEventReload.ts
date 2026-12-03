/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';

// 【補足】このファイルの役割: ワークスペースイベントのバージョン番号（signals.xxxVersion）が変わったときに
// リソースを再読み込みする共通 React フック。DaemonSessionProvider.tsx がデーモンからの SSE イベントを受けて
// memoryVersion / agentsVersion / settingsVersion などを加算し、その値をここに渡すと再取得が走る。
// 呼び出し元: 同ディレクトリの useDaemonAgents / useDaemonAuth / useDaemonMcp / useDaemonSkills など、
// および client/hooks/useModelConfigurations.ts、components/messages/ModelPreferencesSection.tsx。

// 【補足】引数:
//   - version: 監視するバージョン番号。undefined（Provider 外）なら何もしない。
//   - reload: 再読み込み関数（通常は useDaemonResource の reload）。
//   - active: 再読み込みを許可するか（例: 一度でもデータ取得済み、または autoLoad 指定）。
//   - autoLoad: リソース側が自動読み込み effect を持つか。true のとき二重リクエストを避ける判定に使う。
// 判定の流れ（effect が走るたびに）:
//   1. 前回値を previousRef から取り出し、今回値で上書きする。
//   2. version 未定義または非アクティブなら何もしない。
//   3. 初めて「version 定義済みかつ active」になった回は、印を付けるだけで再読み込みしない
//      （初回取得は autoLoad 側や呼び出し側の責務）。
//   4. active / reload / version のいずれも変わっていなければ何もしない（autoLoad だけの変化など）。
//   5. autoLoad で、かつ今回アクティブ化した・autoLoad になった・loader が変わった場合は、
//      リソースの自動読み込み effect がすでに取得するのでスキップ。
//   6. それ以外（純粋にイベントでバージョンが進んだ等）なら reload() を呼ぶ。
export function useWorkspaceEventReload(
  version: number | undefined,
  reload: () => Promise<unknown>,
  active: boolean,
  autoLoad = false,
): void {
  // 【補足】useRef は再レンダーをまたいで値を保持する箱（変更しても再レンダーは起きない）。
  // 前回の引数を覚えておき、どの値が変わったかで effect の挙動を変えるために使う。
  const hasMountedRef = useRef(false);
  const previousRef = useRef({ active, reload, version, autoLoad });

  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { active, reload, version, autoLoad };
    if (version === undefined || !active) return;
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    if (
      previous.active === active &&
      previous.reload === reload &&
      previous.version === version
    )
      return;
    // The resource's auto-load effect already reads on activation or a new
    // loader; an event in that same render must not start a second request.
    //
    // 日本語
    // リソース側の自動読み込み effect が、アクティブ化時や新しい loader になった時点ですでに読み込みを行う。
    // 同じレンダーでイベントが来ても、2 本目のリクエストを始めてはならない。
    if (
      autoLoad &&
      (!previous.active || !previous.autoLoad || previous.reload !== reload)
    )
      return;
    void reload();
  }, [active, autoLoad, reload, version]);
}
