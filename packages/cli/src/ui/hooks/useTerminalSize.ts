/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末（ターミナル）の列数・行数を React コンポーネントに提供するフック。
// レイアウト計算のため多数のコンポーネント（ui/AppContainer.tsx、各種ダイアログやメッセージ表示など
// 30 以上のファイル）から useTerminalSize() として呼ばれる。
// process.stdout の 'resize' イベントをモジュール全体で 1 つだけ購読し、各フックへ配信する設計。
import { useEffect, useState } from 'react';

interface TerminalSize {
  columns: number;
  rows: number;
}

// 【補足】stdout が TTY でない（パイプ出力など）と columns/rows は undefined になるため、
// 80x24 を既定値にする。`||` は 0 や undefined のときに右辺を使う（?? と違い 0 も置き換える）。
function getTerminalSize(): TerminalSize {
  return {
    columns: process.stdout.columns || 80,
    rows: process.stdout.rows || 24,
  };
}

// A single `process.stdout` 'resize' listener is shared across every
// `useTerminalSize` instance. Each hook only adds its own `setState` callback
// to `subscribers`, so the listener count on `process.stdout` stays at 1 no
// matter how many components mount — otherwise Node emits a
// MaxListenersExceededWarning once 11+ consumers are mounted concurrently.
//
// 日本語
// `process.stdout` の 'resize' リスナーは 1 つだけ作り、すべての `useTerminalSize` インスタンスで共有する。
// 各フックは自分の `setState` コールバックを `subscribers` に追加するだけなので、
// コンポーネントがいくつマウントされても `process.stdout` のリスナー数は 1 のまま。
// そうしないと、11 個以上の利用者が同時にマウントされた時点で Node が
// MaxListenersExceededWarning（リスナー数上限超過の警告）を出してしまう。
let currentSize: TerminalSize = getTerminalSize();
const subscribers = new Set<(size: TerminalSize) => void>();

function handleResize(): void {
  currentSize = getTerminalSize();
  for (const notify of subscribers) {
    notify(currentSize);
  }
}

function subscribe(callback: (size: TerminalSize) => void): () => void {
  if (subscribers.size === 0) {
    // First subscriber: refresh the snapshot (it may be stale if the terminal
    // resized while no listener was attached) and attach the shared listener.
    // 最初の購読者: スナップショットを更新し（リスナー未登録の間に端末サイズが変わっていると
    // 古い値のままの可能性があるため）、共有リスナーを登録する。
    currentSize = getTerminalSize();
    process.stdout.on('resize', handleResize);
  }
  subscribers.add(callback);

  // 【補足】購読解除関数を返す。最後の購読者が抜けたら stdout のリスナーも外してリークを防ぐ。
  return () => {
    subscribers.delete(callback);
    if (subscribers.size === 0) {
      process.stdout.off('resize', handleResize);
    }
  };
}

/**
 * Returns the actual terminal size without any padding adjustments.
 * Components should handle their own margins/padding as needed.
 *
 * 日本語
 * パディング調整を一切しない実際の端末サイズを返す。
 * 余白やパディングは各コンポーネントが必要に応じて自分で扱うこと。
 */
export function useTerminalSize(): TerminalSize {
  // Read `process.stdout` at render time (like the original per-instance hook)
  // so the first paint is always current, even if the terminal resized while no
  // hook was subscribed and the module snapshot went stale.
  // 描画時に `process.stdout` を直接読む（元のインスタンスごとのフックと同じ挙動）ことで、
  // どのフックも購読していない間に端末サイズが変わりモジュールのスナップショットが古くなっていても、
  // 初回描画は常に最新の値になる。
  // 【補足】useState に関数（getTerminalSize）を渡すと遅延初期化となり、初回レンダー時だけ実行される。
  const [size, setSize] = useState(getTerminalSize);

  useEffect(() => {
    const unsubscribe = subscribe(setSize);
    // `subscribe` refreshes the snapshot when it attaches the listener, so sync
    // to the latest value in case a resize happened before this effect ran.
    // `subscribe` はリスナー登録時にスナップショットを更新するので、
    // この effect が走る前にリサイズが起きていた場合に備えて最新値へ同期する。
    setSize(currentSize);
    return unsubscribe;
  }, []);

  return size;
}
