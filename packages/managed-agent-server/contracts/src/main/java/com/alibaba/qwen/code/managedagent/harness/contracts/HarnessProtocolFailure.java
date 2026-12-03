package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Harness との通信は成立したが、応答の形式やプロトコル上の取り決めが
// 期待と違ったことを表す例外（SDK の DaemonProtocolException から変換）。
// 例: 想定外の JSON、未対応のプロトコル版による送信前の拒否など。再試行しても直らないことが多い。
public final class HarnessProtocolFailure extends HarnessFailure {
    public HarnessProtocolFailure(String message, Throwable cause) {
        super(message, cause);
    }
}
