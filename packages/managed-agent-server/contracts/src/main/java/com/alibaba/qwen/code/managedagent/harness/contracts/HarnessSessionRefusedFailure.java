package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Harness がセッションを開く（または再接続する）ことを拒否したことを表す例外
// （SDK の HarnessSessionRefusedException から変換）。
// - statusCode: HTTP ステータス、code: 拒否理由のコード
// - HarnessCoordinator や ManagedPrWatchService が、コードに応じて終端失敗にするか再試行するかを決める。
public final class HarnessSessionRefusedFailure extends HarnessFailure {
    private final int statusCode;
    private final String code;

    public HarnessSessionRefusedFailure(String message, Throwable cause, int statusCode, String code) {
        super(message, cause);
        this.statusCode = statusCode;
        this.code = code;
    }

    public int getStatusCode() { return statusCode; }

    public String getCode() { return code; }
}
