package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Harness へ接続できない・接続が切れた・タイムアウトしたなど、
// 通信経路（transport）レベルの失敗を表す例外（SDK の DaemonTransportException から変換）。
// HTTP 応答自体を受け取れていない点が HarnessHttpFailure と異なる。サブクラスに HarnessStreamIdleFailure がある。
// HarnessCoordinator や HostedCleanupRetryCoordinator は一時的な障害として再試行の対象にする。
public class HarnessTransportFailure extends HarnessFailure {
    public HarnessTransportFailure(String message, Throwable cause) {
        super(message, cause);
    }
}
