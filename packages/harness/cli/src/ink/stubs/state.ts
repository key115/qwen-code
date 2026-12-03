/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 上流のグローバル状態モジュールの代替実装。
// 「最後に利用者が操作した時刻」と「スクロール処理中かどうか」をモジュールスコープの変数で保持する。
// 呼び出し元:
// - packages/harness/cli/src/ink/components/App.tsx（入力を受けたときに updateLastInteractionTime()）
// - packages/harness/cli/src/ink/ink.tsx（flushInteractionTime()）
// スクロール関連の関数（markScrollActivity 等）は現時点でこのリポジトリからは呼ばれていない【推測: 上流互換のため】。
// 【補足】ESM のモジュールは一度だけ評価されるので、ここの `let` 変数はプロセス全体で共有されるシングルトン状態になる。
let lastInteractionTime = Date.now();

// 【補足】引数 _immediate は上流のシグネチャ互換のために受け取るだけで使わない（先頭の _ は未使用引数の慣習）。
export function updateLastInteractionTime(_immediate?: boolean): void {
  lastInteractionTime = Date.now();
}

export function getLastInteractionTime(): number {
  return lastInteractionTime;
}

export function flushInteractionTime(): void {
  lastInteractionTime = Date.now();
}

// 【補足】スクロール中フラグ。markScrollActivity() が呼ばれると true になり、
// 最後の呼び出しから 150ms 何も起きなければタイマーで false に戻る（デバウンス、debounce）。
let isScrollDraining = false;
let scrollTimer: ReturnType<typeof setTimeout> | undefined;

export function markScrollActivity(): void {
  isScrollDraining = true;
  if (scrollTimer) clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    isScrollDraining = false;
  }, 150);
}

export function getIsScrollDraining(): boolean {
  return isScrollDraining;
}

// 【補足】スクロールが落ち着く（isScrollDraining が false になる）まで待つ Promise を返す。
// 50ms 間隔のポーリング（setTimeout の再帰呼び出し）で状態を確認する。
export function waitForScrollIdle(): Promise<void> {
  if (!isScrollDraining) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!isScrollDraining) resolve();
      else setTimeout(check, 50);
    };
    check();
  });
}
