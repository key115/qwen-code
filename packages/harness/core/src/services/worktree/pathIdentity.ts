/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isMissingPathError } from '../../utils/errors.js';
import { isWithinRoot } from '../../utils/fileUtils.js';
import type { WorktreeSettings } from './contracts.js';

// 【補足】このファイルの役割: worktree に関するパスの「同一性」と「読み替え」を扱う小さなユーティリティ。
// - resolveWorktreeResourcePath: worktree 内のパスを元プロジェクト側の同じ相対位置に読み替える
//   （tools/jit-context.ts、context/memoryContextManager.ts から呼ばれる）
// - canonicalizeWorktreePath: シンボリックリンクを解決した実体パスを得る
//   （worktreeSessionService.ts、worktree-owner-state.ts、creationReservation.ts から呼ばれる）

/** 资源按同一相对位置从原项目加载；执行路径与额外 workspace 不变。 */
// （訳）リソースは元プロジェクトの同じ相対位置から読み込む。実行パスや追加の workspace は変えない。
// 【補足】例: originalCwd=/repo、worktreeCwd=/repo/.qwen/worktrees/feat のとき、
// /repo/.qwen/worktrees/feat/src/QWEN.md → /repo/src/QWEN.md に読み替える。
// 未コミットのメモリファイルなど、worktree 側には無いが元プロジェクトにはあるリソースを読めるようにするため。
// worktree 外のパス、または originalCwd が不明なときはそのまま返す。
// `worktree?.originalCwd` の `?.` はオプショナルチェーンで、worktree が undefined なら undefined を返す（NPE にならない）。
export function resolveWorktreeResourcePath(
  filePath: string,
  worktree: WorktreeSettings | undefined,
): string {
  if (!worktree?.originalCwd || !isWithinRoot(filePath, worktree.path)) {
    return filePath;
  }
  return path.resolve(
    worktree.originalCwd,
    path.relative(worktree.worktreeCwd, filePath),
  );
}

/** 仅用于物理路径身份比较；目标缺失时仍解析已有父目录，不改写 artifact 归属。 */
// （訳）物理パスが同じかどうかの比較専用。対象が存在しなくても、存在する親ディレクトリまでは解決する。
// 成果物（artifact）がどこに属するかを書き換える用途には使わない。
// 【補足】処理の流れ:
// 1. fs.realpath でシンボリックリンクを解決した実体パスを得る（macOS の /tmp → /private/tmp など）。
// 2. 対象が存在しない（ENOENT 等）なら、親ディレクトリで再帰的に同じことを行い、末尾の名前を付け直す。
// 3. ルートまで遡っても存在しない、または「存在しない」以外のエラーならそのまま投げる。
// これにより、まだ作成前の worktree パスでも、作成後と同じ文字列でロックキーや所有者比較ができる。
export async function canonicalizeWorktreePath(target: string): Promise<string> {
  const absolutePath = path.resolve(target);
  try {
    return await fs.realpath(absolutePath);
  } catch (error) {
    const parent = path.dirname(absolutePath);
    if (!isMissingPathError(error) || parent === absolutePath) throw error;
    return path.join(
      await canonicalizeWorktreePath(parent),
      path.basename(absolutePath),
    );
  }
}
