/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { isNodeError } from '../utils/errors.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import type { GoalRecord, GoalStatus } from '../goals/goal-protocol.js';

// 【補足】このファイルの役割: セッションの「ゴール（Goal、エージェントが追う目標）」の要約を
// `<sessionId>.goal.json` サイドカーとして読み書き・移動・削除する。
// - 書き込み/削除: packages/core/src/services/chatRecordingService.ts の refreshGoalProjection()
//   （recordGoalState() からゴール状態が遷移するたび、および config.ts のゴール復元後に呼ばれる）。
// - 読み込み: packages/cli/src/serve/server/session-list.ts（セッション一覧にゴールマーカーを表示）。
// - 移動/削除: packages/core/src/services/sessionService.ts（アーカイブ状態の変更時の移動、
//   重複セッション整理時の破棄側削除）。
// 同一パスへの書き込みはプロセス内キュー（mutationQueue）で直列化している点が特徴。

/**
 * List-facing projection of a session's Goal, stored as a sidecar JSON file
 * alongside the transcript at `<chatsDir>/<sessionId>.goal.json`. The
 * transcript's `goal_state` records stay canonical (recovery reads them);
 * this projection exists so the session catalog can show a goal marker
 * without IPC probes or transcript parses — including for unloaded and
 * archived sessions, which the live-only `GET /goals` listing cannot see.
 *
 * Written by the session child on every goal transition (the journal hook
 * in ChatRecordingService.recordGoalState) and once on restore. A stale or
 * missing sidecar only delays the marker until the next transition/load —
 * the same consistency contract the PR-binding sidecar ships with.
 *
 * 日本語
 * セッションのゴールを一覧表示向けに射影（projection）したもの。トランスクリプトの隣、
 * `<chatsDir>/<sessionId>.goal.json` にサイドカー JSON として保存される。トランスクリプト内の
 * `goal_state` レコードが正本であり続ける（復旧時はそちらを読む）。この射影は、セッション
 * カタログが IPC での問い合わせやトランスクリプト解析なしにゴールマーカーを表示できるように
 * 存在する — ライブなセッションしか見えない `GET /goals` 一覧では見えない、未ロードや
 * アーカイブ済みのセッションも対象になる。
 *
 * セッションの子プロセスがゴールの遷移ごと（ChatRecordingService.recordGoalState の
 * ジャーナルフック）と、復元時に 1 回書き込む。サイドカーが古い/無い場合でも、次の遷移や
 * ロードまでマーカー表示が遅れるだけ — PR 紐付けサイドカーと同じ整合性の約束。
 */
export interface SessionGoalSidecar {
  v: 1;
  goalId: string;
  status: GoalStatus;
  objective: string;
  /** Epoch milliseconds, as journaled on the Goal record. （エポックミリ秒。Goal レコードにジャーナルされた値そのまま。） */
  updatedAt: number;
}

// 【補足】検証用の許可ステータス一覧。GoalStatus 型（コンパイル時のみ存在）は実行時に
// 参照できないため、実行時チェック用に値の配列を別途持っている。
const GOAL_STATUSES: readonly GoalStatus[] = [
  'active',
  'paused',
  'blocked',
  'usage_limited',
  'complete',
];

// 【補足】戻り値型 `value is SessionGoalSidecar` はユーザー定義型ガード（type guard）。
// true を返した分岐では value が SessionGoalSidecar として扱える（Java の instanceof に近いが、
// 判定ロジックを自分で書く）。
/** Runtime shape check: guards partial writes and manual edits. （実行時の形チェック。書きかけのファイルや手動編集から守る。） */
export function isValidSessionGoalSidecar(
  value: unknown,
): value is SessionGoalSidecar {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v['v'] === 1 &&
    typeof v['goalId'] === 'string' &&
    v['goalId'].length > 0 &&
    typeof v['status'] === 'string' &&
    (GOAL_STATUSES as readonly string[]).includes(v['status']) &&
    typeof v['objective'] === 'string' &&
    typeof v['updatedAt'] === 'number' &&
    Number.isFinite(v['updatedAt']) &&
    // Keep updatedAt within the range Date can represent: the catalog
    // projection renders it via new Date(updatedAt).toISOString(), which
    // throws a RangeError outside ±8.64e15 ms.
    // updatedAt を Date が表現できる範囲に収める: カタログの射影は
    // new Date(updatedAt).toISOString() で描画するが、±8.64e15 ms の範囲外では RangeError を投げる。
    Math.abs(v['updatedAt']) <= 8.64e15
  );
}

/** The projection both writers (journal hook, restore) share. （2 つの書き手［ジャーナルフックと復元処理］が共有する射影関数。GoalRecord から一覧に必要な項目だけを抜き出す。） */
export function projectGoalSidecar(goal: GoalRecord): SessionGoalSidecar {
  return {
    v: 1,
    goalId: goal.goalId,
    status: goal.status,
    objective: goal.objective,
    updatedAt: goal.updatedAt,
  };
}

/**
 * Read the sidecar. Returns null when the file is absent, invalid JSON, or
 * fails the shape check — all "no marker" for the list. Throws only on
 * unexpected I/O errors.
 *
 * 日本語
 * サイドカーを読む。ファイルが無い、JSON が不正、形チェックに失敗した場合は null を返す
 * — 一覧にとってはどれも「マーカーなし」。想定外の I/O エラーのときだけ throw する。
 * 【補足】signal が中断されていれば throwIfAborted() で AbortError を投げ、一覧のスキャンを
 * 途中で打ち切れるようにしている。
 */
export async function readSessionGoalSidecar(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionGoalSidecar | null> {
  let raw: string;
  try {
    options.signal?.throwIfAborted();
    raw = options.signal
      ? await fs.readFile(filePath, {
          encoding: 'utf-8',
          signal: options.signal,
        })
      : await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  options.signal?.throwIfAborted();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isValidSessionGoalSidecar(parsed) ? parsed : null;
}

// Serializes mutations per sidecar path WITHIN this process: rapid goal
// transitions (the runtime settles bounds automatically) must land in
// order — two blind overwrites racing could rename the older projection
// last and strand a stale marker until the next transition. Only the
// session child writes a given session's sidecar, so an in-process queue
// suffices; no cross-process lock like the PR list sidecar's is needed.
// A failed predecessor must not block later mutations.
//
// 日本語
// このプロセス内で、サイドカーのパスごとに変更操作を直列化する: ゴールの遷移が立て続けに
// 起きても（ランタイムは境界を自動的に確定させる）順番どおりに反映されなければならない —
// 2 つの無条件上書きが競合すると、古い射影が最後に rename され、次の遷移まで古いマーカーが
// 残ってしまう可能性がある。あるセッションのサイドカーを書くのはそのセッションの子プロセスだけ
// なので、プロセス内キューで十分であり、PR 一覧サイドカーのようなプロセス間ロックは不要。
// 先行する操作が失敗しても、後続の操作をブロックしてはならない。
const mutationQueue = new Map<string, Promise<unknown>>();

// 【補足】Promise チェーンによる簡易ミューテックス。手順:
// 1. 同じパスの直前の Promise（無ければ解決済み Promise）を取得。
// 2. 直前が失敗しても `.catch(() => undefined)` で握りつぶしてから run を実行（先行失敗で詰まらない）。
// 3. Map に自分を末尾として登録し、完了時（成功/失敗どちらでも）に自分がまだ末尾なら Map から削除
//    （メモリリーク防止）。`void` は Promise を意図的に待たないことを明示する書き方。
// 戻り値 next は run の結果/例外をそのまま呼び出し側へ伝える。
function enqueueGoalMutation<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = mutationQueue.get(filePath) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  mutationQueue.set(filePath, next);
  const cleanup = (): void => {
    if (mutationQueue.get(filePath) === next) mutationQueue.delete(filePath);
  };
  void next.then(cleanup, cleanup);
  return next;
}

/**
 * Write the projection atomically. A single-object blind overwrite (no
 * read-modify-write), so temp+rename alone keeps it whole; the queue keeps
 * concurrent transitions ordered.
 *
 * 日本語
 * 射影を原子的に書き込む。単一オブジェクトの無条件上書き（読み込み→変更→書き込みはしない）
 * なので、一時ファイル + rename だけでファイルの完全性は保たれる。キューは並行する遷移の
 * 順序を保つためのもの。
 */
export async function writeSessionGoalSidecar(
  filePath: string,
  projection: SessionGoalSidecar,
): Promise<void> {
  await enqueueGoalMutation(filePath, async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await atomicWriteJSON(filePath, projection);
  });
}

/** Remove the projection (goal cleared). Absent is success. （射影を削除する［ゴールがクリアされた］。ファイルが無ければ成功扱い。） */
export async function deleteSessionGoalSidecar(
  filePath: string,
): Promise<void> {
  await enqueueGoalMutation(filePath, async () => {
    // Short-circuit when there is nothing to unlink: a goal-less restore
    // backfill must not issue a redundant unlink, which would both waste a
    // syscall and pollute shared fs spies used by unrelated suites.
    // 削除するものが無ければ早期 return する: ゴールの無いセッションの復元時バックフィルで
    // 余計な unlink を発行すると、システムコールの無駄になるうえ、無関係なテストスイートが
    // 共有している fs のスパイ（spy）を汚してしまう。
    if (!existsSync(filePath)) return;
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
  });
}

/**
 * Carry the projection across an archive-state move. Absent source is
 * success (most sessions never had a goal); a write racing the move may
 * strand a projection in the old directory — the next transition or
 * restore repairs it, per the lag contract.
 *
 * 日本語
 * アーカイブ状態の移動に合わせて射影も移す。移動元が無ければ成功扱い（ほとんどのセッションは
 * ゴールを持たない）。移動と競合した書き込みが古いディレクトリに射影を取り残すことがあるが、
 * 「遅れは許容」という約束どおり、次の遷移または復元で修復される。
 * 【補足】この関数は mutationQueue を通さない点に注意（コメントの「競合」はそのため）。
 * また EXDEV（デバイス跨ぎ）へのフォールバックは無い。
 */
export async function moveSessionGoalSidecar(
  fromPath: string,
  toPath: string,
): Promise<void> {
  await fs.mkdir(path.dirname(toPath), { recursive: true });
  try {
    await fs.rename(fromPath, toPath);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
}
