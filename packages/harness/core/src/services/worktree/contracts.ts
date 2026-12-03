/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Git worktree（同じリポジトリを別ディレクトリに追加でチェックアウトする
// Git の機能）を扱う各モジュール間でやり取りするデータ型（契約 = contract）をまとめた型定義専用ファイル。
// 実行コードは持たない。主な利用元:
// - packages/harness/core/src/services/worktreeService.ts（git worktree の作成・削除などの低レベル操作）
// - packages/harness/core/src/services/worktreeSessionService.ts（セッション単位での入退出・所有権管理）
// - packages/harness/core/src/config/worktreeRuntime.ts / config.ts（Config からの入口）
// TypeScript の `type A = | {...} | {...}` は「判別可能なユニオン型（discriminated union）」で、
// `kind` や `action` の値で分岐すると、その分岐内では対応する形のプロパティだけが使えるよう型が絞り込まれる
// （Java の sealed interface + record に近い）。

// 【補足】新しい worktree をどのコミットから始めるか。
// 'fresh' = リモートの既定ブランチなど最新の基点から、'head' = 現在のチェックアウトの HEAD から。
export type WorktreeBaseRef = 'fresh' | 'head';

// 【補足】worktree 作成時のオプション。`?` 付きのプロパティは省略可能（Java の null 許容フィールドに相当）。
export interface WorktreeCreateOptions {
  /** Pull/merge request number to fetch from origin. （origin から取得する Pull Request / Merge Request の番号） */
  prNumber?: number;
  /** Commit source for ordinary named worktrees. Defaults to `fresh`. （通常の名前付き worktree の起点コミット。既定は `fresh`） */
  baseRef?: WorktreeBaseRef;
  /** Checkout whose HEAD should be used when baseRef is `head`. （baseRef が `head` のとき、HEAD を参照するチェックアウトのディレクトリ） */
  fromCwd?: string;
  /** Repository-relative directories to check out via sparse-checkout cone. （sparse-checkout の cone モードでチェックアウトする、リポジトリ相対のディレクトリ） */
  sparsePaths?: string[];
  /** Directories from the main checkout to link into a new worktree. （メインのチェックアウトから新しい worktree にシンボリックリンクで繋ぐディレクトリ。例: node_modules を共有して再インストールを避ける） */
  symlinkDirectories?: string[];
}

// 【補足】worktree への入り方の内部リクエスト。
// - kind: 'create' … 名前を指定して新規作成（既存なら再利用）する
// - kind: 'attach' … 既存の worktree パスにそのまま入る
// originalCwd は入る前の作業ディレクトリで、退出時に戻る先になる。
export type WorktreeRequest =
  | {
      kind: 'create';
      name: string;
      originalCwd: string;
      projectRoot: string;
      options?: WorktreeCreateOptions;
    }
  | {
      kind: 'attach';
      path: string;
      originalCwd: string;
      launchRoot: string;
    };

/** 调用方只提供操作意图，项目归属和运行目录由当前 Config 确定。 */
// （訳）呼び出し側は「何をしたいか」だけを渡し、どのプロジェクトに属するか・どのディレクトリで動くかは
// 現在の Config が決める。
// 【補足】WorktreeRequest の外部向け簡易版。projectRoot や originalCwd を呼び出し側に指定させないことで、
// ツール等が任意のディレクトリを指定して別プロジェクトに入り込むのを防ぐ。
// `Omit<T, 'fromCwd'>` は T から fromCwd プロパティを除いた型を作るユーティリティ型。
// config/worktreeRuntime.ts の入口関数がこの型を受け取る。
export type WorktreeEntryRequest =
  | {
      kind: 'create';
      name: string;
      options?: Omit<WorktreeCreateOptions, 'fromCwd'>;
    }
  | { kind: 'attach'; path: string };

// 【補足】worktree の「準備（prepare）」が済んだ状態。worktreeSessionService.ts で作られ、
// 実際にセッションの作業ディレクトリを切り替える（commit する）段階に渡される 2 段階方式の中間結果。
// created が true ならこの準備で新規作成したので、失敗時に後片付け（補償処理）が必要になる。
export interface PreparedWorktree {
  settings: WorktreeSettings;
  created: boolean;
  /** prepare 所属的会话，仅用于阻止跨会话复用，绝不持久化。 */
  // （訳）この prepare を行ったセッションの ID。別セッションで使い回されるのを防ぐためだけに使い、永続化はしない。
  preparedForSessionId: string;
}

// 【補足】worktree から出るときの指示。'keep' は worktree を残したまま元のディレクトリに戻る、
// 'remove' は削除する（force: true なら未コミットの変更があっても強制削除）。
export type LeaveWorktreeRequest =
  | { action: 'keep' }
  | { action: 'remove'; force: boolean };

// 【補足】セッション終了時の後始末指示。'inspect' は削除前に変更有無を調べるだけ（ユーザーに確認するため）、
// それ以外は LeaveWorktreeRequest と同じ。
export type FinalizeWorktreeRequest =
  | { action: 'inspect' }
  | LeaveWorktreeRequest;

// 【補足】'inspect' の結果。changedFiles / commits が null なのは「Git で数えられなかった」ことを表し、
// 0（変更なし）とは区別される。owner は現在のセッションがこの worktree の所有者（削除する権利を持つ）か。
export interface WorktreeInspection {
  changedFiles: number | null;
  commits: number | null;
  owner: boolean;
}

// 【補足】退出結果。cleanup.status が 'partial' のときは、削除の一部（ディレクトリやブランチ削除など）が
// 失敗して残骸が残った可能性があることを示し、message に理由が入る。
export type LeaveWorktreeResult = {
  action: 'keep' | 'remove';
  worktreePath: string;
  originalCwd: string;
  cleanup?: {
    status: 'partial';
    message?: string;
  };
};

// 【補足】`{ action: 'inspect' } & WorktreeInspection` の `&` は交差型（intersection type）で、
// 両方のプロパティを併せ持つ型になる（Java でいえば複数インターフェースを同時に実装したオブジェクト）。
export type FinalizeWorktreeResult =
  | ({ action: 'inspect' } & WorktreeInspection)
  | { action: 'keep' }
  | {
      action: 'remove';
      cleanup?: {
        status: 'partial';
        message?: string;
      };
    };

/**
 * Creation defaults shared by every worktree entry point: the `--worktree`
 * startup flag, the EnterWorktree tool, and worktree-isolated subagents.
 *
 * These only take effect when a worktree is explicitly requested. A session
 * that never asks for one is unaffected, so ACP and remote workers cannot have
 * their working directory changed by configuration alone.
 *
 * 日本語
 * すべての worktree 入口（起動フラグ `--worktree`、EnterWorktree ツール、worktree で隔離された
 * サブエージェント）で共有される作成時の既定値。
 *
 * これらは worktree が明示的に要求されたときだけ効く。worktree を要求しないセッションには影響しないので、
 * ACP（Agent Client Protocol）やリモートワーカーの作業ディレクトリが設定だけで勝手に変わることはない。
 * 【補足】ユーザー設定ファイルの `worktree` セクションから settings.ts の
 * normalizeWorktreeCreationSettings() で読み込まれる。
 */
export interface WorktreeCreationSettings {
  /** Commit a new worktree starts from. Defaults to `fresh`. （新しい worktree の起点コミット。既定は `fresh`） */
  baseRef?: WorktreeBaseRef;
  /** Repository-relative directories to check out via sparse-checkout cone. （sparse-checkout の cone モードでチェックアウトする、リポジトリ相対のディレクトリ） */
  sparsePaths?: string[];
  /** Repository-relative directories to link in from the main checkout. （メインのチェックアウトからリンクする、リポジトリ相対のディレクトリ） */
  symlinkDirectories?: string[];
}

// 【補足】セッションが現在入っている worktree の状態。セッションの実行時状態として保持され、
// 退出・削除・所有権判定（worktreeSessionService.ts）や、メモリ/コンテキストファイルの読み込み先の
// 解決（pathIdentity.ts の resolveWorktreeResourcePath）などで参照される。
export interface WorktreeSettings {
  name: string;
  path: string;
  /** Worktree 会话激活时 CLI 实际执行命令的目录。 */
  // （訳）worktree セッションが有効なとき、CLI が実際にコマンドを実行するディレクトリ。
  // 【補足】【推測】元の cwd がリポジトリのサブディレクトリなら、worktree 内でも同じ相対位置のサブディレクトリになる。
  worktreeCwd: string;
  baseSha: string;
  /**
   * Whether this CLI session owns the worktree lifecycle or merely started
   * inside an existing managed worktree. Attached sessions must never remove
   * the worktree on exit.
   *
   * 日本語
   * この CLI セッションが worktree のライフサイクルを所有しているのか、既存の管理下 worktree の中で
   * 起動しただけなのか。attached（後から入っただけ）のセッションは、終了時に worktree を決して削除してはならない。
   */
  lifecycle?: 'owner' | 'attached';
  /** Original CWD before entering the worktree. （worktree に入る前の元の作業ディレクトリ） */
  originalCwd?: string;
  /** Worktree branch name. （worktree のブランチ名） */
  worktreeBranch?: string;
  /** Original branch before entering the worktree. （worktree に入る前にいたブランチ） */
  originalBranch?: string;
  /** 创建工作树时的比较起点，跨会话复用时保持不变。 */
  // （訳）worktree 作成時の比較基準コミット。別セッションで再利用しても変わらない。
  // 【補足】退出時に「この worktree で何コミット・何ファイル変わったか」を数える基準になる。
  originalHeadCommit?: string;
  /** Session ID that created the worktree. （worktree を作成したセッション ID） */
  sessionId?: string;
  /** Whether the worktree was created via a hook (not git worktree). （git worktree ではなく Hook 経由で作られたか） */
  hookBased?: boolean;
  /** Whether EnterWorktree attached to a Git worktree that already existed. （EnterWorktree が既存の Git worktree に入っただけか） */
  enteredExisting?: boolean;
  /** 当前会话尚待完成的旧 Worktree owner 释放。 */
  // （訳）現在のセッションでまだ完了していない、以前の worktree の所有権（owner）解放処理の対象パス。
  pendingOwnerReleasePath?: string;
}

// 【補足】worktreeService.ts の worktree 作成処理の戻り値。existed が true なら既存のものを再利用した。
export interface WorktreeCreateResult {
  worktreePath: string;
  worktreeBranch?: string;
  /** 创建时的比较起点；旧 checkout 无可靠记录时为空，不代表没有提交。 */
  // （訳）作成時の比較基準コミット。古いチェックアウトで信頼できる記録がない場合は空文字になるが、
  // それは「コミットがない」という意味ではない。
  headCommit: string;
  existed: boolean;
  baseBranch?: string;
}

// 【補足】起動時（`--worktree` フラグ）に worktree へ切り替えた結果の情報。
export interface WorktreeInfo {
  name: string;
  path: string;
  baseSha: string;
  /** Whether this process owns cleanup or is attached to an existing worktree. （このプロセスが後片付けの責任を持つのか、既存 worktree に入っただけか） */
  lifecycle?: 'owner' | 'attached';
  /** Whether this invocation created the worktree instead of reusing it. （今回の呼び出しで新規作成したか（再利用ではないか）） */
  created?: boolean;
  /** Durable owner session id, set only after ownership is verified. （永続化された所有者セッション ID。所有権が検証された後にだけ設定される） */
  sessionId?: string;
  /** Directory the CLI was in before startup switched into the worktree. （起動時に worktree へ切り替える前に CLI がいたディレクトリ） */
  originalCwd?: string;
  /** Branch checked out in the managed worktree, when Git can report one. （管理下 worktree でチェックアウトされているブランチ。Git が報告できる場合のみ） */
  worktreeBranch?: string;
  /** Branch checked out before startup switched into the worktree. （起動時に worktree へ切り替える前のブランチ） */
  originalBranch?: string;
  /** HEAD commit used as the clean baseline when the worktree was created. （worktree 作成時に「変更なし」の基準として使った HEAD コミット） */
  originalHeadCommit?: string;
}

/** Worktree 原语的短生命周期结果，由 Session Service 转换为运行时状态。 */
// （訳）worktree の基本操作（プリミティブ）が返す短命な結果。Session Service（worktreeSessionService.ts）が
// これを実行時状態（WorktreeSettings）に変換する。
export interface WorktreeMaterialization {
  /** Absolute path to the worktree directory. （worktree ディレクトリの絶対パス） */
  worktreePath: string;
  /** Slug name of the worktree. （worktree のスラッグ名） */
  worktreeName: string;
  /** Worktree branch name (e.g. worktree-my-feature). （worktree のブランチ名。例: worktree-my-feature） */
  worktreeBranch?: string;
  /** Branch the session was on before entering the worktree. （worktree に入る前にセッションがいたブランチ） */
  originalBranch?: string;
  /** HEAD commit SHA at the time of worktree creation. （worktree 作成時点の HEAD コミット SHA） */
  originalHeadCommit?: string;
  /** Whether the worktree was created via a WorktreeCreate hook (not git). （git ではなく WorktreeCreate Hook で作成されたか） */
  hookBased?: boolean;
  /** 本次调用是否新建了 checkout，用于失败补偿，不代表持久所有权。 */
  // （訳）今回の呼び出しでチェックアウトを新規作成したか。失敗時の補償（作ったものを消す）に使うだけで、
  // 永続的な所有権を意味しない。
  created: boolean;
  /** True when EnterWorktree switched into a pre-existing registered worktree. （EnterWorktree が既に登録済みの worktree に切り替えた場合に true） */
  enteredExisting?: boolean;
}

/** Optional lifecycle callbacks for worktree operations. （worktree 操作の任意のライフサイクルコールバック。UI 通知などに使う） */
export interface WorktreeCallbacks {
  onWorktreeCreate?: (name: string) => void;
  onWorktreeRemove?: (worktreePath: string) => void;
}

// 【補足】後片付け（削除）に失敗した理由。
// - 'not-owner'       … このセッションは所有者ではない（attached など）
// - 'owner-mismatch'  … 記録上の所有者セッションと現在のセッションが一致しない
// - 'missing-context' … 削除に必要な情報（元ディレクトリなど）が欠けている
// - 'cleanup-failed'  … 削除処理自体が失敗した
export type WorktreeCleanupFailureReason =
  | 'not-owner'
  | 'owner-mismatch'
  | 'missing-context'
  | 'cleanup-failed';

/** Hook 对 Worktree 删除结果的显式确认。 */
// （訳）worktree 削除結果について Hook が明示的に返す確認。
// 【補足】'removed' = 削除した、'retained' = 意図的に残した、'unknown' = 結果不明（安全側に扱う）。
export type WorktreeRemoveHookStatus = 'removed' | 'retained' | 'unknown';

export interface WorktreeRemoveHookResult {
  status: WorktreeRemoveHookStatus;
}

// 【補足】removed の true/false で判別するユニオン型。false の場合だけ reason / message が存在する。
export type WorktreeCleanupResult =
  | { removed: true }
  | {
      removed: false;
      reason: WorktreeCleanupFailureReason;
      message?: string;
    };

export interface WorktreeCleanupRequest {
  worktreeSettings: WorktreeSettings;
  currentSessionId: string;
  /** Only an explicit discard action may request force removal. （強制削除を要求できるのは、ユーザーが明示的に「破棄」を選んだ場合だけ） */
  force?: boolean;
}

// 【補足】worktree 内の変更量の集計（変更ファイル数とコミット数）。
export interface WorktreeChangeSummary {
  changedFiles: number;
  commits: number;
}
