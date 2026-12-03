/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_WORKTREE_LOCK_DIR_NAME } from '../../config/brand.js';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { lock } from 'proper-lockfile';
import {
  isFileAccessDeniedError,
  isNodeError,
} from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { canonicalizeWorktreePath } from './pathIdentity.js';

// 【補足】このファイルの役割: 同じ worktree パスに対する作成・入室・退出・所有者確定などの操作が、
// 複数プロセス（別ターミナルの CLI、サブエージェント等）から同時に走らないよう排他する「予約（reservation）」
// を提供する。実体はファイルロック（npm パッケージ proper-lockfile）。
// 主な呼び出し元:
// - worktreeService.ts（作成・削除処理を withWorktreeReservation で囲む）
// - worktreeSessionService.ts（入室・退出・終了処理）
// - config/worktreeRuntime.ts、agents/run-agent.ts（サブエージェントの worktree 隔離）
// Java でいえば、プロセスをまたいで効く ReentrantLock をパス単位で取るイメージ。

// 【補足】取得済みの予約を表すハンドル。
// - target: 正規化したロック対象パス（小文字化済み、重複判定に使う）
// - held: まだロックを保持しているか（getter なので参照のたびに最新状態を返す）
// - assertHeld(): ロックを失っていたら例外を投げる。重要な操作の直前に呼んで安全を確認する
// - release(): ロックを解放する（2 回呼んでも安全）
export interface WorktreeCreationReservation {
  readonly target: string;
  readonly held: boolean;
  assertHeld(): void;
  release(): Promise<void>;
}

/** 覆盖创建、进入、退出和 owner 结算窗口；不是 checkout 使用租约。 */
// （訳）作成・入室・退出・owner 確定の間だけをカバーするロック。チェックアウトを使っている間ずっと保持する
// 「利用リース」ではない。
// 【補足】処理の流れ:
// 1. 実体パスを NFC 正規化・小文字化し、SHA-256 ハッシュをロックファイル名にする。
// 2. ~/<ブランド固有ディレクトリ>/worktree-locks/ を作成（権限 0o700 = 本人のみ）。
// 3. proper-lockfile の lock() で即時取得を試みる（retries: 0 なので待たない）。
//    既に他者が持っていれば ELOCKED → 「操作中なので後で再試行して」というエラーにする。
// 4. 取得できたら、保持状態を確認・解放できるハンドルを返す。
async function reserveWorktreePath(
  targetPath: string,
  canonicalPath: string,
): Promise<WorktreeCreationReservation> {
  const target = canonicalPath.normalize('NFC').toLowerCase();
  // 大小写不敏感的文件系统也必须互斥；敏感文件系统至多保守地串行同名大小写变体。
  // （訳）大文字小文字を区別しないファイルシステム（macOS/Windows の既定）でも確実に排他する必要がある。
  // 区別するファイルシステム（Linux）では、大文字小文字だけ違う別パスまで直列化されるが、安全側に倒すだけなので問題ない。
  const key = createHash('sha256').update(target).digest('hex');
  // 同一产品、同一系统用户的 Git/Hook 入口共用锁空间，不随站点、HOME、TMPDIR 或配置目录变化。
  // 不在目标附近写入：无效 attach 不创建目录，只读父目录也不影响可写 checkout。
  // （訳）同じ製品・同じ OS ユーザーであれば、Git 経由でも Hook 経由でも同じロック置き場を使う。
  // サイト・HOME 環境変数・TMPDIR・設定ディレクトリの違いで置き場が変わってはいけない。
  // また対象パスの近くにはロックを書かない。不正な attach でディレクトリを作ってしまわないため、
  // また親ディレクトリが読み取り専用でも書き込み可能なチェックアウトの操作を妨げないため。
  // 【補足】userInfo().homedir は環境変数 HOME ではなく OS のユーザー情報から取るので、HOME を変えた
  // プロセス同士でも同じロックディレクトリになる。
  const lockDir = path.join(
    userInfo().homedir,
    BRAND_WORKTREE_LOCK_DIR_NAME,
    'worktree-locks',
  );
  const lockPath = path.join(lockDir, key);
  let compromised: Error | undefined;
  let released = false;
  let unlock: () => Promise<void>;
  try {
    await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
    unlock = await lock(lockPath, {
      realpath: false,
      // 创建可能包含 fetch/初始化；续期由现有锁库处理，崩溃遗留锁在过期后可重试。
      // （訳）作成には fetch や初期化が含まれうる。ロックの更新（延長）はロックライブラリが自動で行い、
      // プロセスがクラッシュして残ったロックは期限切れ（60 秒）後に再取得できる。
      // 【補足】onCompromised は、ロックの更新に失敗したり他者に奪われたりしたときに呼ばれる。
      // 既定では例外を投げてプロセスを落とすため、ここでは記録だけして assertHeld() で検出する。
      stale: 60_000,
      retries: 0,
      onCompromised: (error) => {
        compromised = error;
      },
    });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ELOCKED') {
      throw new Error(
        `Worktree operation is in progress at ${targetPath}. Retry after it finishes. If the previous process exited abnormally, retry after about 60 seconds.`,
      );
    }
    if (isFileAccessDeniedError(error)) {
      throw new Error(
        `Cannot reserve worktree at ${targetPath}. Check write access to the shared lock directory ${lockDir}.`,
        { cause: error },
      );
    }
    throw error;
  }
  return {
    target,
    get held() {
      return !compromised && !released;
    },
    assertHeld() {
      if (compromised || released) {
        throw new Error(
          `Worktree reservation was lost; checkout retained at ${targetPath}.`,
          { cause: compromised },
        );
      }
    },
    async release() {
      if (released) return;
      released = true;
      try {
        await unlock();
      } catch (error) {
        // 不把已提交的 Enter 反转成失败；释放失败的短期锁仍可按过期规则回收。
        // （訳）既に確定した Enter（入室）を失敗扱いに覆さない。解放に失敗した短期ロックも、期限切れの規則で回収される。
        runLogger.warn(
          '[WorktreeSession] Failed to release creation reservation.',
          error,
        );
      }
    },
  };
}

/** 同一操作可能已锁定 Hook 名称对应的目录；实际路径相同时不重复取锁。 */
// （訳）同じ操作の中で、Hook 名に対応するディレクトリを既にロックしている場合がある。実体パスが同じなら二重に取らない。
// 【補足】reservations は「1 つの操作が保持している予約の一覧」。同じパスを 2 回ロックしようとすると
// 自分自身とぶつかって ELOCKED になるため、既存があればそれを返す（再入可能ロックのような振る舞い）。
// 新規取得した予約は配列に追加され、解放は配列の所有者（worktreeSessionService.ts）がまとめて行う。
export async function addWorktreeReservation(
  reservations: WorktreeCreationReservation[],
  targetPath: string,
): Promise<WorktreeCreationReservation> {
  const canonicalPath = await canonicalizeWorktreePath(targetPath);
  const target = canonicalPath.normalize('NFC').toLowerCase();
  const existing = reservations.find(
    (reservation) => reservation.target === target,
  );
  if (existing) {
    existing.assertHeld();
    return existing;
  }
  const reservation = await reserveWorktreePath(targetPath, canonicalPath);
  reservations.push(reservation);
  return reservation;
}

// 【補足】予約を取って operation を実行し、終わったら必ず解放するヘルパー（Java の try-with-resources 相当）。
// ジェネリクス <T> は operation の戻り値型をそのまま返すためのもの。
// reservations を渡した場合は、その一覧に予約を追加（または既存を再利用）するだけで、ここでは解放しない
// （複数ステップにまたがってロックを持ち続けたい呼び出し側が自分で解放する）。
export async function withWorktreeReservation<T>(
  targetPath: string,
  operation: (reservation: WorktreeCreationReservation) => Promise<T>,
  reservations?: WorktreeCreationReservation[],
): Promise<T> {
  // 仅借用当前操作显式传入的锁；不能复用其他会话或并发操作持有的锁。
  // （訳）借用するのは現在の操作が明示的に渡したロックだけ。他のセッションや並行操作が持つロックは再利用できない。
  if (reservations) {
    return operation(await addWorktreeReservation(reservations, targetPath));
  }
  const reservation = await reserveWorktreePath(
    targetPath,
    await canonicalizeWorktreePath(targetPath),
  );
  try {
    return await operation(reservation);
  } finally {
    await reservation.release();
  }
}
