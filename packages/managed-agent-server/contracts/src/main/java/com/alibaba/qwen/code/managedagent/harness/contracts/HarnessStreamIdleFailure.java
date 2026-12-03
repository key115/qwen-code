package com.alibaba.qwen.code.managedagent.harness.contracts;

import java.time.Duration;

// 【補足】このファイルの役割: Harness からのストリーミング応答（イベントストリーム）が、一定時間
// （idleTimeout）何も届かずに打ち切られたことを表す例外（SDK の HostedHarnessStreamIdleException から変換）。
// 通信経路の問題の一種なので HarnessTransportFailure を継承しており、通信失敗として一括で catch できる。
public final class HarnessStreamIdleFailure extends HarnessTransportFailure {
    private final Duration idleTimeout;

    public HarnessStreamIdleFailure(String message, Throwable cause, Duration idleTimeout) {
        super(message, cause);
        this.idleTimeout = idleTimeout;
    }

    public Duration getIdleTimeout() {
        return idleTimeout;
    }
}
