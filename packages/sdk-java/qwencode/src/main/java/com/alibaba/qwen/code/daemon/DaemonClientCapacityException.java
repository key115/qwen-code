package com.alibaba.qwen.code.daemon;

/** The configured client-wide prompt or publication capacity is exhausted. （クライアント全体に設定したプロンプト数または通知処理数の上限に達した。） */
public final class DaemonClientCapacityException extends DaemonException {
    DaemonClientCapacityException(Throwable cause) {
        super("DaemonClient capacity is exhausted", cause);
    }
}
