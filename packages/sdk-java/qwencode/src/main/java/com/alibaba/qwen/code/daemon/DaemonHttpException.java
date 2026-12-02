package com.alibaba.qwen.code.daemon;

import java.util.Map;

/** A received non-success HTTP response from the daemon or an intermediary. （デーモンまたは中継サーバーから受信した、成功以外の HTTP 応答。） */
public class DaemonHttpException extends DaemonException {
    private final int statusCode;
    private final String responseBody;

    DaemonHttpException(String operation, int statusCode, String responseBody) {
        super(operation + " failed with HTTP " + statusCode
                + (responseBody.isEmpty() ? "" : ": " + responseBody));
        this.statusCode = statusCode;
        this.responseBody = responseBody;
    }

    // A refusal subclass that carries no wire response (a local veto).
    // 通信上の応答を伴わない、ローカルでの拒否を表すサブクラス用。
    DaemonHttpException(String message) {
        super(message);
        this.statusCode = 0;
        this.responseBody = "";
    }

    public int getStatusCode() {
        return statusCode;
    }

    public String getResponseBody() {
        return responseBody;
    }

    /** The JSON error body's {@code code} field, or null when the body is
     * not a JSON object carrying a string {@code code}. Callers must stay
     *
     * 日本語
     * JSON エラー本文の {@code code}。本文が文字列の {@code code} を
     * 持つ JSON オブジェクトでなければ null。依存するコードが仕様で
     * 明示されている場合に限り、呼び出し元はコードで処理を分岐する。
     * code-blind except where a contract names the codes it relies on. */
    public String getErrorCode() {
        return getBodyField("code");
    }

    /** A string field of the JSON error body, or null when absent or not a
     *
     * 日本語
     * JSON エラー本文にある文字列フィールド。
     * 存在しないか文字列でなければ null。
     * string. */
    public String getBodyField(String name) {
        if (responseBody == null || responseBody.isEmpty()) {
            return null;
        }
        Map<String, Object> body;
        try {
            body = JsonSupport.parseObject(responseBody,
                    "HTTP " + statusCode + " error body");
        } catch (RuntimeException parseFailure) {
            return null;
        }
        Object value = body.get(name);
        return value instanceof String ? (String) value : null;
    }
}
