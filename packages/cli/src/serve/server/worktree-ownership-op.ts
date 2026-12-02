/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process-wide serialization for worktree-ownership operations: Part 4A
 * restores, Part 4B resets, and the delete-path orphan cleanup. A restore
 * must not pass ownership validation while a marker transfer for the same
 * checkout is mid-flight, a transfer must not race a cleanup's removal,
 * and two transfers for one checkout must not race the flip.
 *
 * The serialized resource is the on-disk checkout, so the chain is keyed
 * by the canonical worktree path alone — callers holding different bridge
 * facades for the same workspace still serialize with each other. The map
 * only grows while an operation is in flight (the release callback
 * deletes the entry).
 *
 * Every caller must derive the key by the same rule: `fs.realpathSync` (the
 * JS implementation, not `.native`) of the sidecar's recorded worktree path.
 * Keys agree only while the checkout resolves to the same path, which is why
 * the restore re-checks under the lock before it attests a checkout, the
 * reset before it transfers one, and the cleanup before it removes one; a
 * caller using another rule could disagree even then and stop excluding the
 * others. The daemon-side containment checks compare these paths with
 * `fs.realpathSync` of the worktree roots and must keep the same rule. The
 * restore derives the key in `ownershipLockKeyForWorktree`
 * (`server/session-restore.ts`) and later compares it with the `realTarget` its
 * validation resolves; the orphan cleanup uses `canonicalPath`
 * (`worktree-orphan-cleanup.ts`); both fall back to the raw path when it does
 * not resolve. The reset route locks the `realTarget` from
 * `resolveWorktreeOwnershipTarget` (`routes/session.ts`), which refuses an
 * unresolvable checkout, so it only ever locks a resolved path.
 *
 * 日本語
 * worktree の所有権（ownership）に関わる操作を、プロセス全体で直列化（serialization）する仕組み。
 * 対象は Part 4A のリストア（restore）、Part 4B のリセット（reset）、削除経路の孤児（orphan）
 * クリーンアップの 3 つ。同じチェックアウトのマーカー移譲（marker transfer）が進行中のあいだに
 * リストアが所有権検証を通過してはならず、移譲がクリーンアップによる削除と競合してはならず、
 * 1 つのチェックアウトに対する 2 つの移譲が所有権の切り替え（flip）で競合してもならない。
 *
 * 直列化の対象資源はディスク上のチェックアウトなので、チェーンのキーは正規化された worktree パス
 * だけで決まる。同じワークスペースに対して別々の bridge ファサードを持つ呼び出し元同士でも、
 * 互いに直列化される。Map が大きくなるのは操作が実行中のあいだだけ（release コールバックが
 * エントリを削除する）。
 *
 * すべての呼び出し元は同じ規則でキーを導出しなければならない: サイドカー（sidecar）に記録された
 * worktree パスに対する `fs.realpathSync`（JS 実装の方。`.native` ではない）。キーが一致するのは
 * チェックアウトが同じパスに解決されるあいだだけであり、だからこそリストアはチェックアウトを
 * 証明（attest）する前に、リセットは移譲する前に、クリーンアップは削除する前に、ロック下で
 * 再確認する。別の規則を使う呼び出し元は、その再確認があってもキーが食い違い、他の操作を
 * 排除できなくなる可能性がある。デーモン側の包含（containment）チェックはこれらのパスを
 * worktree ルートの `fs.realpathSync` と比較するので、同じ規則を守る必要がある。
 * リストアは `ownershipLockKeyForWorktree`（`server/session-restore.ts`）でキーを導出し、後で
 * 検証が解決した `realTarget` と比較する。孤児クリーンアップは `canonicalPath`
 * （`worktree-orphan-cleanup.ts`）を使う。どちらもパスが解決できない場合は生のパスに
 * フォールバックする。リセットのルートは `resolveWorktreeOwnershipTarget`（`routes/session.ts`）が
 * 返す `realTarget` をロックする。この関数は解決できないチェックアウトを拒否するため、
 * リセットは必ず解決済みのパスだけをロックする。
 */
// 【補足】このファイルの役割: worktree 所有権操作用の「キー単位の非同期ミューテックス」を提供する。
// 主な呼び出し元は packages/cli/src/serve/server/session-restore.ts（リストア）、
// packages/cli/src/serve/routes/session.ts（リセットのルート）、
// packages/cli/src/serve/server/worktree-orphan-cleanup.ts（孤児クリーンアップ）。
// Java の ReentrantLock とは異なり、Node.js はシングルスレッドなのでスレッド競合ではなく
// 「await を挟んだ非同期処理同士の割り込み」を防ぐためのロックである（再入不可）。
// 【補足】キー（正規化済み worktree パス）→「そのキーで最後に並んだ操作が終わると解決する Promise」
// の対応表。新しい操作はこの末尾（tail）の後ろに自分をつなぐ（Promise チェーンによる待ち行列）。
const worktreeOwnershipOpTails = new Map<string, Promise<void>>();

// 【補足】指定キーのロックを取得し、解放用の関数を返す。使い方は
// `const release = await acquireWorktreeOwnershipOp(key); try { ... } finally { release(); }`。
// 手順:
// 1. 現在の末尾 Promise（previous）を取得する。
// 2. 自分専用の gate（release で解決される Promise）を作り、previous → gate の順で解決する
//    新しい tail を Map に登録する（以降に来た操作は自分の後ろに並ぶ）。
// 3. previous があればその完了を待つ（= 先行操作の release を待つ）。
// 4. 解放関数は 2 回呼ばれても 1 回分しか効かない（released フラグで冪等化）。
//    自分が最後尾のままなら Map からエントリを消し、Map が際限なく増えないようにする。
export async function acquireWorktreeOwnershipOp(
  worktreeKey: string,
): Promise<() => void> {
  const previous = worktreeOwnershipOpTails.get(worktreeKey);
  // 【補足】`!`（definite assignment assertion）は「Promise コンストラクタ内で同期的に代入される
  // ので未初期化ではない」とコンパイラに伝える TypeScript 構文。
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const tail = (previous ?? Promise.resolve()).then(() => gate);
  worktreeOwnershipOpTails.set(worktreeKey, tail);
  if (previous) {
    await previous;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (worktreeOwnershipOpTails.get(worktreeKey) === tail) {
      worktreeOwnershipOpTails.delete(worktreeKey);
    }
  };
}
