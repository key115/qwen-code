/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agents 画面のランタイム/共有スレッド部分（./agents-route.tsx の
// AgentsRoute）を「初回表示時にだけ読み込む」ための薄いラッパー。
// 呼び出し元は client/components/agents/AgentsManagerPage.tsx（<LazyAgentsRoute ... /> として描画）。
// React.lazy + 動的 import() により、ビルド時に別チャンク（別 JS ファイル）へ分割される。

import { lazy, Suspense } from 'react';
import type { AgentsRouteProps } from './agents-route';

// The roster, runtime and enrollment UI loads on first visit, so none of it
// sits in the main chunk.
// ロスター（エージェント一覧）、ランタイム、登録（enrollment）の UI は初回訪問時に読み込まれるので、
// どれもメインチャンクには含まれない。
// 【補足】React.lazy は default export を持つモジュールを要求するため、名前付き export の
// AgentsRoute を { default: ... } に詰め替えて返している。
const AgentsRoute = lazy(async () => {
  const module = await import('./agents-route');
  return { default: module.AgentsRoute };
});

// 【補足】読み込み中は Suspense の fallback（null = 何も表示しない）が使われる。
// props は AgentsRoute へそのまま転送する（`import type` なので型だけ参照し、実行時の依存は作らない）。
export function LazyAgentsRoute(props: AgentsRouteProps) {
  return (
    <Suspense fallback={null}>
      <AgentsRoute {...props} />
    </Suspense>
  );
}
