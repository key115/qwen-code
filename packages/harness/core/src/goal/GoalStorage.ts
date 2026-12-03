/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview File-based persistence for the current Goal.
 *
 * Goals are session-scoped: each session persists its goal as JSON under
 * `<projectStateDir>/goals/<sessionId>.json`. A session can therefore never
 * see — let alone mutate — another session's goal, which removes the whole
 * cross-session ownership/locking problem by construction. Resuming a session
 * (`--resume <id>`) naturally reattaches to that session's goal file.
 *
 * Uses atomic write (tmp + rename) to prevent corruption on crash.
 *
 * 日本語
 * 現在の Goal をファイルに永続化する。
 *
 * Goal はセッション単位（session-scoped）で、各セッションは自分の Goal を
 * `<projectStateDir>/goals/<sessionId>.json` に JSON として保存する。そのため、あるセッションが他のセッションの Goal を
 * 見ることも変更することも構造上ありえず、セッション間の所有権やロックの問題がそもそも発生しない。
 * セッションを再開（`--resume <id>`）すれば、自然にそのセッションの Goal ファイルに再接続される。
 *
 * クラッシュ時の破損を防ぐため、アトミックな書き込み（一時ファイルに書いてから rename）を使う。
 * 【補足】利用元: ./GoalManager.ts。同期 API（writeFileSync 等）を使っているのは、ファイルが小さく処理を単純に保つため【推測】。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Goal } from './types.js';

/** Keep goal file names filesystem-safe regardless of sessionId format. （sessionId の形式にかかわらず、Goal ファイル名がファイルシステム上安全になるようにする） */
// 【補足】英数字と . _ - 以外の文字を _ に置き換える（"/" を含む ID によるパストラバーサルも防げる）。
function sanitizeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// 【補足】1 セッション分の Goal ファイルを読み書きするクラス。読み込み結果はメモリにキャッシュする。
export class GoalStorage {
  private filePath: string;
  private cache: Goal | null | undefined = undefined; // undefined = not loaded （undefined = 未読み込み。null は「読み込んだが Goal が無い」を表す）

  constructor(stateDir: string, sessionId: string) {
    this.filePath = path.join(
      stateDir,
      'goals',
      `${sanitizeSessionId(sessionId)}.json`,
    );
  }

  save(goal: Goal): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // 【補足】一時ファイル名に PID と時刻を含め、複数プロセスが同時に書いても一時ファイルが衝突しないようにする。
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(goal, null, 2));
      fs.renameSync(tmpPath, this.filePath);
      this.cache = goal;
    } catch {
      // Write failure is non-fatal — keep in-memory state, retry on next save.
      // 書き込み失敗は致命的ではない。メモリ上の状態は保持し、次回の save で再試行する。
      this.cache = goal;
    }
  }

  // 【補足】Goal を読み込む。fresh=true ならキャッシュを無視してディスクから読み直す（他から書き換えられた可能性がある場合）。
  // `JSON.parse(...) as Goal` は実行時の型検査をしない型アサーションなので、中身の妥当性は保証されない点に注意。
  load(options?: { fresh?: boolean }): Goal | null {
    if (!options?.fresh && this.cache !== undefined) {
      return this.cache;
    }
    try {
      if (fs.existsSync(this.filePath)) {
        const content = fs.readFileSync(this.filePath, 'utf-8');
        this.cache = JSON.parse(content) as Goal;
      } else {
        this.cache = null;
      }
    } catch {
      // Corrupt or unreadable file – treat as absent.
      // 壊れている、または読めないファイルは「存在しない」として扱う。
      this.cache = null;
    }
    return this.cache;
  }

  delete(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        fs.unlinkSync(this.filePath);
      }
    } catch {
      // Best-effort removal; ignore errors.
      // 削除はベストエフォート（できる範囲で）。エラーは無視する。
    }
    this.cache = null;
  }
}
