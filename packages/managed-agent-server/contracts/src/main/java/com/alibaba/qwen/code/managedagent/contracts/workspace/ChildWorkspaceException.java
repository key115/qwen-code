package com.alibaba.qwen.code.managedagent.contracts.workspace;

// 【補足】このファイルの役割: 「子 Workspace」（親セッションのリポジトリから git worktree で切り出した、
// 子エージェント用の作業ディレクトリ）の準備・マージ・破棄で起きた失敗を表す例外。
// - adapters の ChildWorktreeGit / SessionWorktreeGit が Git 操作の失敗時に投げ、
//   control-plane の ChildWorkspaceService / SessionWorktreeService が catch して、DB 上の行（状態）を
//   failed / blocked にするか、バックオフ付きで再試行するかを retryable() で決める。
// - code は下の定数（API のエラーコードとしても外部に出る文字列）のいずれか。

/**
 * A child Workspace step that could not complete (#13753 I1). A terminal
 * failure is evidence the step cannot change by retrying: the row ends
 * {@code failed} before anything was created, or {@code blocked} after. A
 * retryable one is a momentary fault, retried with backoff.
 *
 * 日本語
 * 完了できなかった子 Workspace の処理（#13753 I1）。最終的な失敗は、再試行しても
 * 結果が変わらないという根拠になる。何も作成していなければ {@code failed}、作成後なら
 * {@code blocked} で行が終わる。再試行可能な失敗は一時的な障害で、間隔を空けて再試行する。
 */
public final class ChildWorkspaceException extends RuntimeException {
    /**
     * The layout of decision 2 is not met. No worktree, pin or recorded
     * base exists; at most an unreachable snapshot object that gc collects.
     *
     * 日本語
     * 設計上の決定 2 が求める配置を満たしていない。worktree、固定参照、記録済みの基点は
     * いずれも存在せず、残っていても gc が回収する到達不能なスナップショットオブジェクトだけ。
     */
    public static final String LAYOUT = "child_workspace_layout";
    /** The repository config names a program or redirects Git. （リポジトリ設定がプログラムを指定しているか、Git の参照先を変更している。） */
    public static final String UNSAFE_CONFIG = "child_workspace_unsafe_config";
    /** The tree holds content the recorded evidence cannot explain. （ツリーに、記録済みの根拠では説明できない内容がある。） */
    public static final String DIVERGED = "child_workspace_diverged";
    /** The recorded repository is gone: no Git directory at its top level. （記録済みのリポジトリが消えている。最上位に Git ディレクトリがない。） */
    public static final String GONE = "child_workspace_repository_gone";
    /** The child's worktree is gone, so there is no result to merge. （子の worktree が消えているため、マージする結果がない。） */
    public static final String MISSING = "child_workspace_missing";
    /** A Git command failed or timed out. （Git コマンドが失敗したかタイムアウトした。） */
    public static final String GIT = "child_workspace_git";
    // 【補足】Git プロセス（とその子孫プロセス）を止めようとしたが、停止を確認できなかった。
    // ChildWorktreeGit がタイムアウトや処理権喪失でコマンドを強制終了する際に、プロセスツリーが
    // 期限内に消えなかったときに投げる。SessionWorktreeService はこれを "maintenance_stop_unverified" として扱う。
    public static final String STOP_UNVERIFIED = "child_workspace_stop_unverified";

    // 【補足】retryable=true は一時的な障害（間隔を空けて再試行してよい）、false は終端の失敗（再試行しても変わらない）。
    private final String code;
    private final boolean retryable;

    public ChildWorkspaceException(String code, boolean retryable, String message) {
        super(message);
        this.code = code;
        this.retryable = retryable;
    }

    public ChildWorkspaceException(String code, boolean retryable, String message,
            Throwable cause) {
        super(message, cause);
        this.code = code;
        this.retryable = retryable;
    }

    public String code() {
        return code;
    }

    public boolean retryable() {
        return retryable;
    }

    // 【補足】よく使う終端失敗（retryable=false）を作るためのファクトリメソッド。
    public static ChildWorkspaceException layout(String message) {
        return new ChildWorkspaceException(LAYOUT, false, message);
    }

    public static ChildWorkspaceException diverged(String message) {
        return new ChildWorkspaceException(DIVERGED, false, message);
    }
}
