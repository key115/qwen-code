package com.alibaba.qwen.code.daemon;

import java.time.Duration;

/**
 * The Hosted Harness event stream stayed silent past its idle bound while
 * a consumer waited on it. The Harness sends keepalive comments on this
 * stream, so the silence means the connection or the Harness is gone.
 * It proves nothing about the work the stream reported on: reconcile from
 * the durable record, never replay on it.
 *
 * 日本語
 * コンシューマーが待機中の Hosted Harness イベントストリームで、
 * 無通信時間が上限を超えた。このストリームでは Harness が keepalive
 * コメントを送るため、無通信は接続か Harness が失われたことを
 * 意味する。ストリームが報告していた作業の結果は判断できない。
 * 永続記録と照合し、この例外を根拠に再実行してはならない。
 */
public final class HostedHarnessStreamIdleException
        extends DaemonTransportException {
    private final Duration idleTimeout;

    HostedHarnessStreamIdleException(Duration idleTimeout) {
        super("Hosted Harness SSE idle timeout");
        this.idleTimeout = idleTimeout;
    }

    HostedHarnessStreamIdleException(Duration idleTimeout, Throwable cause) {
        super("Hosted Harness SSE idle timeout", cause);
        this.idleTimeout = idleTimeout;
    }

    /** The silence that tripped the bound. （上限超過を引き起こした無通信時間。） */
    public Duration getIdleTimeout() {
        return idleTimeout;
    }
}
