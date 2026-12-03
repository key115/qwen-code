package com.alibaba.qwen.code.runtimebroker.managedworkspace;

/**
 * Typed Workspace admission failure that an API adapter maps to its error
 * envelope. None of these succeeds on an unchanged retry.
 *
 * 日本語
 * Workspace の受け付け（admission）失敗を表す型付き例外。API アダプターがこれを自身のエラー応答形式
 * （error envelope）に変換する。どれも同じ内容のまま再試行しても成功しない。
 *
 * 【補足】このファイルの役割: HTTP ステータスコードとエラーコード文字列を持つ非検査例外（RuntimeException）。
 * コンストラクタは private で、用途別の static ファクトリメソッド（workspaceRequired() など）からのみ生成する。
 * 400/403/404/409 はいずれも「クライアントの入力や状態を変えない限り失敗し続ける」種類のエラーで、
 * 呼び出し側は自動リトライすべきでないことを示している。
 */
public final class WorkspaceException extends RuntimeException {
    private final int statusCode;
    private final String code;

    private WorkspaceException(int statusCode, String code, String message) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
    }

    // 【補足】Workspace 未指定で、かつテナントに使える既定 Workspace もない場合（400）。
    public static WorkspaceException workspaceRequired() {
        return new WorkspaceException(400, "workspace_required",
                "Select a Workspace; the tenant has no usable default");
    }

    public static WorkspaceException invalidCwd() {
        return new WorkspaceException(400, "invalid_cwd",
                "cwdRelative is not a valid Workspace-relative directory");
    }

    public static WorkspaceException workspaceNotFound() {
        return new WorkspaceException(404, "workspace_not_found",
                "Workspace not found");
    }

    public static WorkspaceException workspaceForbidden() {
        return new WorkspaceException(403, "workspace_forbidden",
                "Creating a Session in this Workspace is not allowed");
    }

    // 【補足】Workspace が ACTIVE 以外（DRAINING / REMOVED）で新規 Session を受け付けない場合（409 Conflict）。
    public static WorkspaceException workspaceUnavailable() {
        return new WorkspaceException(409, "workspace_unavailable",
                "Workspace does not accept new Sessions");
    }

    public int getStatusCode() {
        return statusCode;
    }

    public String getCode() {
        return code;
    }
}
