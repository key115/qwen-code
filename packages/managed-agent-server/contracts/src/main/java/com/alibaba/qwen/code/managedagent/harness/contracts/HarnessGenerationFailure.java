package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Harness の「世代（generation）」が変わっていたことを表す例外
// （SDK の HostedHarnessGenerationException から変換）。
// Harness は起動ごとに新しい bootId を持つ。Java 側が覚えている bootId（expectedBootId）と
// 実際の bootId（actualBootId）が違えば、Harness が再起動してメモリ上のセッション状態が失われた可能性がある。
// - HarnessCoordinator / SessionLifecycleCoordinator / HostedCleanupRetryCoordinator が catch し、
//   再接続や復旧処理（リカバリ）へ回す判断に使う。
// - code: デーモンが返したエラーコード
public final class HarnessGenerationFailure extends HarnessFailure {
    private final String expectedBootId;
    private final String actualBootId;
    private final String code;

    public HarnessGenerationFailure(String message, Throwable cause, String expectedBootId, String actualBootId, String code) {
        super(message, cause);
        this.expectedBootId = expectedBootId;
        this.actualBootId = actualBootId;
        this.code = code;
    }

    public String getExpectedBootId() { return expectedBootId; }

    public String getActualBootId() { return actualBootId; }

    public String getCode() { return code; }
}
