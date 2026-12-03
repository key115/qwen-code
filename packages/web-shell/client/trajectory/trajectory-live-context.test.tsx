// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useTrajectoryLiveSnapshot } from './trajectory-live-context';
import type { TrajectoryLiveSnapshot } from './trajectory-live-store';

// 【補足】このファイルの役割: trajectory/trajectory-live-context.tsx の useTrajectoryLiveSnapshot() フックを検証する。
// トラジェクトリのライブ状態（実行中のリクエスト/ツール等）は Provider 経由で配られるが、Provider が無い画面
// （読み取り専用の表示など）でもフックを呼べる必要がある。その場合は「利用不可（unavailable）」の空スナップショットを返す。
// 【補足】vi.mock で trajectory-live-store.js の読み込み自体を例外にしている。読み取り専用の利用側がライブストアの
// 実行時コード（ランタイム）を読み込んでいないこと（バンドルに含めずに済むこと）を、読み込まれたら失敗する形で保証している。
// `import type` は型だけの import でコンパイル後に消えるので、このモックには引っかからない。
vi.mock('./trajectory-live-store.js', () => {
  throw new Error('Read-only consumers must not load the live store runtime');
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】Provider 無しで 2 回描画し、どちらも同じオブジェクト（参照が同一 = toBe）の unavailable スナップショットが
// 返ることを確認する。毎回新しいオブジェクトを返すと、それに依存する useMemo / useEffect が無駄に再実行されるため。
it('provides a stable unavailable snapshot without a live provider or runtime', () => {
  const snapshots: TrajectoryLiveSnapshot[] = [];
  function Probe() {
    snapshots.push(useTrajectoryLiveSnapshot());
    return null;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() => root.render(<Probe />));
    act(() => root.render(<Probe />));
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toBe(snapshots[0]);
    expect(snapshots[0]).toEqual({
      status: 'unavailable',
      requests: { entries: new Map() },
      tools: { entries: new Map() },
      hooks: { entries: new Map() },
      hookPromptIds: new Map(),
      incomplete: false,
      truncated: false,
    });
  } finally {
    act(() => root.unmount());
  }
});
