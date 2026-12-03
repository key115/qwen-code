package com.alibaba.qwen.code.runtimebroker;

import java.util.Map;

// 【補足】このファイルの役割: Runtime Broker 全体で使う業務エラー。HTTP ステータスコード（400〜599）、
// 機械可読なエラーコード（例: "runtime_broker_invalid_json"）、再試行可能か（retryable）、
// 追加情報（details）を持つ。server の runtimebroker/http 層などがこれを HTTP レスポンスに変換する。
// RuntimeException（非チェック例外）なので、メソッドに throws 宣言が不要。

/** Stable service error that an embedding adapter can map to its protocol. （組み込み先のアダプターが自分のプロトコルに対応付けられる、安定したサービスエラー） */
public final class RuntimeBrokerException extends RuntimeException {
    private final int statusCode;
    private final String code;
    private final boolean retryable;
    private final Map<String, Object> details;

    public RuntimeBrokerException(int statusCode, String code,
            String message, boolean retryable) {
        this(statusCode, code, message, retryable, null);
    }

    public RuntimeBrokerException(int statusCode, String code,
            String message, boolean retryable, Throwable cause) {
        this(statusCode, code, message, retryable, cause, Map.of());
    }

    public RuntimeBrokerException(int statusCode, String code, String message,
            boolean retryable, Throwable cause, Map<String, Object> details) {
        super(message, cause);
        this.details = Map.copyOf(details);
        if (statusCode < 400 || statusCode > 599) {
            throw new IllegalArgumentException(
                    "statusCode must be an error status");
        }
        this.code = BrokerValues.requireId(code, "code");
        this.statusCode = statusCode;
        this.retryable = retryable;
    }

    public Map<String, Object> getDetails() {
        return details;
    }

    public int getStatusCode() {
        return statusCode;
    }

    public String getCode() {
        return code;
    }

    public boolean isRetryable() {
        return retryable;
    }
}
