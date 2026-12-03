package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Harness のケイパビリティ・ダイジェスト（対応機能セットのハッシュ）が
// Java 側の期待値と一致しなかったことを表す例外（SDK の HostedHarnessCapabilityMismatchException から変換）。
// - expectedDigest / actualDigest: 期待したダイジェストと Harness が返した実際のダイジェスト
// - code: デーモンが返したエラーコード
// - HarnessCoordinator ではターンを終端失敗にし（"Hosted Harness capability policy changed."）、
//   ManagedAgentPreflight では起動時チェックの失敗として扱う。機能の前提が崩れているので再試行しても直らない。
public final class HarnessCapabilityFailure extends HarnessFailure {
    private final String expectedDigest;
    private final String actualDigest;
    private final String code;

    public HarnessCapabilityFailure(String message, Throwable cause, String expectedDigest, String actualDigest, String code) {
        super(message, cause);
        this.expectedDigest = expectedDigest;
        this.actualDigest = actualDigest;
        this.code = code;
    }

    public String getExpectedDigest() { return expectedDigest; }

    public String getActualDigest() { return actualDigest; }

    public String getCode() { return code; }
}
