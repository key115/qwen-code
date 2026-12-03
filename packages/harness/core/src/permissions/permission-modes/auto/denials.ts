/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tracks commands that were denied by the auto-mode classifier during
 * a session. These denials are surfaced in the /permissions dialog's
 * "Recently denied" tab so users can approve or retry them.
 *
 * The log is a factory rather than a module-level array: it is session state,
 * and a process running several sessions needs one per session. `AutoClassifier`
 * owns the instance, so the refusals one session accumulates are exactly the
 * ones its own permissions dialog lists.
 *
 * 日本語
 * セッション中に auto モード分類器が拒否したコマンドを記録する。記録した拒否は
 * /permissions ダイアログの「Recently denied（最近拒否されたもの）」タブに表示され、
 * ユーザーはそこから承認したり再試行したりできる。
 *
 * このログはモジュールレベルの配列ではなくファクトリ関数で作る。拒否履歴はセッションの状態であり、
 * 複数のセッションを動かすプロセスではセッションごとに 1 つ必要だからである。インスタンスは
 * `AutoClassifier`（auto-classifier.ts）が保持するので、あるセッションで溜まった拒否は、
 * そのセッション自身の権限ダイアログに表示されるものとちょうど一致する。
 *
 * 【補足】このファイルの役割: 上記の拒否履歴（上限付きリングバッファ的なリスト）の型とファクトリ。
 */

// ============================================================================
// Types
// ============================================================================
// 型定義

/**
 * A single auto-mode denial record.
 *
 * 日本語
 * auto モードでの拒否 1 件分の記録。
 */
export type AutoModeDenial = {
  /** The tool name that was denied (e.g., 'Bash') （拒否されたツール名。例: 'Bash'） */
  toolName: string;
  /** Human-readable display string (e.g., the shell command) （人が読める表示用文字列。例: シェルコマンド） */
  display: string;
  /** Reason for the denial （拒否された理由） */
  reason: string;
  /** Timestamp of when the denial occurred （拒否された時刻。エポックミリ秒） */
  timestamp: number;
};

// 【補足】拒否履歴の操作インターフェース。record=追加、getAll=一覧取得、clear=全消去。
export interface AutoModeDenialLog {
  record(denial: AutoModeDenial): void;
  /** A copy — safe to iterate without mutation concerns. （コピーを返すので、反復中に元が変更される心配はない） */
  getAll(): readonly AutoModeDenial[];
  clear(): void;
}

// ============================================================================
// Factory
// ============================================================================
// ファクトリ

/** Maximum number of denials to keep in memory. （メモリに保持する拒否の最大件数） */
const MAX_DENIALS = 20;

/** Maximum length for the display field to prevent memory bloat. （メモリ肥大を防ぐための display フィールドの最大長） */
const MAX_DISPLAY_LENGTH = 200;

/**
 * Creates an in-memory denial log. Oldest entries are evicted past the cap and
 * each display field is truncated, so a long session cannot grow the list
 * without bound.
 *
 * 日本語
 * メモリ上の拒否ログを作る。上限を超えたら最も古いエントリから捨て、各 display は切り詰める。
 * これにより長いセッションでもリストが際限なく大きくならない。
 *
 * 【補足】クロージャ（closure）で配列 denials を隠蔽し、返すオブジェクトのメソッドからだけ触れるようにしている。
 * Java の private フィールドを持つ匿名クラスに相当する書き方。
 */
export function createAutoModeDenialLog(): AutoModeDenialLog {
  const denials: AutoModeDenial[] = [];

  return {
    record(denial: AutoModeDenial): void {
      denials.push({
        ...denial,
        display: denial.display.slice(0, MAX_DISPLAY_LENGTH),
      });
      if (denials.length > MAX_DENIALS) {
        denials.shift();
      }
    },

    getAll(): readonly AutoModeDenial[] {
      return [...denials];
    },

    clear(): void {
      denials.length = 0;
    },
  };
}
