package com.alibaba.qwen.code.runtimebroker.managedworkspace;

/**
 * An actor's role on one Workspace. {@link #OWNER} implies {@link #OPERATOR}
 * implies {@link #READER}. {@link #NONE} is the no-grant decision only; the
 * store's CHECK keeps it out of persisted rows.
 *
 * 日本語
 * ある主体（actor）が 1 つの Workspace に対して持つ役割。{@link #OWNER} は {@link #OPERATOR} を含み、
 * {@link #OPERATOR} は {@link #READER} を含む。{@link #NONE} は「権限付与なし」という判定結果専用で、
 * ストアの CHECK 制約により永続化される行には現れない。
 *
 * 【補足】このファイルの役割: Workspace の権限レベルを表す列挙型。宣言順（NONE < READER < OPERATOR < OWNER）
 * がそのまま権限の強さになっており、atLeast() は Enum の compareTo（宣言順の比較）で判定している。
 * そのため定数の並び順を入れ替えると権限判定が壊れる点に注意。
 */
public enum WorkspaceAccess {
    NONE,
    READER,
    OPERATOR,
    OWNER;

    /** Whether this access meets {@code required} or ranks above it. （この権限が {@code required} 以上かどうか。） */
    public boolean atLeast(WorkspaceAccess required) {
        if (required == null) {
            throw new IllegalArgumentException("required access is required");
        }
        return compareTo(required) >= 0;
    }

    public boolean canRead() {
        return atLeast(READER);
    }

    // 【補足】Session の新規作成には OPERATOR 以上が必要（READER は一覧・閲覧のみ）。
    // WorkspaceView.canCreateSession の値もここから決まる。
    public boolean canCreate() {
        return atLeast(OPERATOR);
    }
}
