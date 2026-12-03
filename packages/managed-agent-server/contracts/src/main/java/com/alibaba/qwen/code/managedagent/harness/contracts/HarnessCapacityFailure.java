package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: デーモンクライアント側の容量不足（同時接続や待ち行列の上限など）で
// 要求を出せなかったことを表す例外（SDK の DaemonClientCapacityException から変換）。
// 【推測】一時的な混雑なので、呼び出し側（ManagedPrWatchService など）は後で再試行できる失敗として扱う。
public final class HarnessCapacityFailure extends HarnessFailure {
    public HarnessCapacityFailure(String message, Throwable cause) {
        super(message, cause);
    }
}
