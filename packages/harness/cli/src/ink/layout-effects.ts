/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: hooks/use-after-layout.ts が使う「レイアウト後コールバック」の登録簿
// （AfterLayoutRegistry）を実装する。ink.tsx が Ink ルートごとに createAfterLayoutRegistry() で 1 つ作り、
// settleLayoutForFrame() のループで hasPending() / runPending() を呼ぶ。
// 1 フレームの流れ: コミットで markPending → calculateLayout → runPending（状態更新）→ ツリーが変われば再計算、
// を最大 MAX_LAYOUT_SETTLE_PASSES（ink.tsx、現在 3）回まで繰り返して収束させる。

/**
 * Callbacks that need fresh yoga layout but must not force one.
 *
 * Yoga layout used to run inside the reconciler's `resetAfterCommit`, so a
 * `useLayoutEffect` reading `getComputedHeight()` was guaranteed fresh values.
 * With layout moved to frame time, those readers register here instead: Ink
 * runs them right after each frame's `calculateLayout`, then flushes whatever
 * state they set, and re-lays out if that dirtied the tree again.
 *
 * The registry is per-Ink-root, not module-global: tests create several roots,
 * and a shared set would run one root's React updates while a different root
 * was laying out.
 */
// 最新の Yoga レイアウトを必要とするが、計算を強制してはいけないコールバックを登録する。
// 以前は resetAfterCommit 内で計算していたため useLayoutEffect から最新の高さを読めた。
// フレーム時の計算に移行した後は、各フレームの calculateLayout 直後に登録済みの処理を実行して状態変更を反映し、ツリーが変われば再計算する。
// 複数の Ink ルートを作るテストで別ルートのレイアウト中に React 更新を実行しないよう、登録先はルート別に持つ。

export interface AfterLayoutRegistry {
  /**
   * Register a callback. Lower priority runs first — parents before children,
   * because a parent's measurement usually feeds its children's props and the
   * reverse order costs an extra settle pass.
   *
   * Returns an unregister function; callers must invoke it on unmount, or the
   * callback will later set state on a dead fiber and read a freed yoga node.
   */
  // コールバックを登録し、優先度の値が低いものから実行する。
  // 親の計測を子のプロパティに使うことが多いため親を先にし、逆順で再計算が余分に発生するのを避ける。
  // 戻り値の解除関数はアンマウント時に必ず呼ぶ。
  // 残ったコールバックが破棄済みの React ファイバーに状態を設定し、解放済みの Yoga ノードを読んでしまうため。
  register(callback: () => void, priority: number): () => void;
  /**
   * Mark a callback as needing to run at the next layout. Callbacks are gated
   * on this so a registered component is only measured when it actually
   * committed, matching the per-commit `useLayoutEffect` they replaced.
   */
  // 次のレイアウトでコールバックを実行する印を付ける。
  // この印を条件にして、登録されたコンポーネントが実際にコミットされた場合だけ計測し、以前のコミットごとの useLayoutEffect に合わせる。
  markPending(callback: () => void): void;
  /** True when at least one registered callback is waiting to run. */
  // 登録済みのコールバックが一つ以上実行待ちなら true。
  hasPending(): boolean;
  /** Run and clear every pending callback, lowest priority first. */
  // 保留中のコールバックを優先度の値が小さい順にすべて実行して消去する。
  runPending(): void;
}

// 【補足】登録 1 件分の内部データ。pending が true の間だけ次の runPending() で実行される。
interface Entry {
  callback: () => void;
  priority: number;
  pending: boolean;
}

// 【補足】クラスではなくクロージャーで状態（entries）を隠すファクトリー関数。返すオブジェクトリテラルが
// AfterLayoutRegistry インターフェースを満たす（TypeScript は構造的型付けなので implements 宣言は不要）。
// Map のキーは関数そのもの（参照の同一性で比較）なので、use-after-layout.ts は同一参照の stable 関数を渡している。
export function createAfterLayoutRegistry(): AfterLayoutRegistry {
  const entries = new Map<() => void, Entry>();

  return {
    register(callback, priority) {
      entries.set(callback, { callback, priority, pending: true });
      return () => {
        entries.delete(callback);
      };
    },
    markPending(callback) {
      const entry = entries.get(callback);
      if (entry) entry.pending = true;
    },
    hasPending() {
      for (const entry of entries.values()) {
        if (entry.pending) return true;
      }
      return false;
    },
    // 【補足】先に pending を false に戻してから実行するので、実行中のコールバックが
    // 状態更新で再び markPending されれば、次の settle パスで再実行される。
    runPending() {
      if (entries.size === 0) return;
      const due: Entry[] = [];
      for (const entry of entries.values()) {
        if (entry.pending) {
          entry.pending = false;
          due.push(entry);
        }
      }
      if (due.length === 0) return;
      due.sort((a, b) => a.priority - b.priority);
      for (const entry of due) {
        entry.callback();
      }
    },
  };
}
