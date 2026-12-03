package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import java.util.List;
import java.util.Optional;

/** One page of the Workspaces an actor can read, plus the tenant default. （主体が読み取れる Workspace の 1 ページとテナントの既定 Workspace。） */
// 【補足】このファイルの役割: Workspace 一覧 API のページング結果。hasMore が true なら続きのページがある。
// コンストラクタはパッケージプライベート（修飾子なし）で、同じパッケージ内のサービス側だけが生成する。
// List.copyOf で防御的コピーを取り、呼び出し元が元のリストを変更しても影響しない不変リストにしている。
public final class WorkspacePage {
    private final List<WorkspaceView> workspaces;
    private final boolean hasMore;
    private final WorkspaceView defaultWorkspace;

    WorkspacePage(List<WorkspaceView> workspaces, boolean hasMore,
            WorkspaceView defaultWorkspace) {
        this.workspaces = List.copyOf(workspaces);
        this.hasMore = hasMore;
        this.defaultWorkspace = defaultWorkspace;
    }

    /** Readable Workspaces in byte order of their IDs. （読み取り可能な Workspace を ID のバイト順に並べた一覧。） */
    public List<WorkspaceView> getWorkspaces() {
        return workspaces;
    }

    public boolean hasMore() {
        return hasMore;
    }

    /**
     * The tenant default, whether or not it is on this page. Present only
     * when it is active and the actor may create Sessions in it.
     *
     * 日本語
     * テナントの既定 Workspace（このページに含まれるかどうかに関係なく返す）。
     * ACTIVE であり、かつ主体がそこに Session を作成できる場合にのみ値が入る。
     * 【補足】Optional は Java 標準の「値が無いかもしれない」ことを表す型。null の代わりに使う。
     */
    public Optional<WorkspaceView> getDefaultWorkspace() {
        return Optional.ofNullable(defaultWorkspace);
    }
}
