package com.alibaba.qwen.code.managedagent.harness.contracts;

import java.util.Map;

// 【補足】このファイルの役割: Harness が HTTP エラー応答（4xx/5xx）を返したことを表す例外
// （SDK の DaemonHttpException から変換）。
// - statusCode: HTTP ステータス、responseBody: 応答本文そのもの
// - bodyFields: 応答 JSON のトップレベルの文字列フィールド（"code" など）。Map.copyOf で不変コピーにしている
// - getErrorCode(): 本文の "code" を返す。呼び出し側はこのコードで「自然に解消する拒否か」などを判定する
//   （例: SessionLifecycleCoordinator の daemonRefusalCode()）。
// - MCP 管理や拡張パッケージ（ManagedMcpManagementService, ManagedExtensionPackageService）でも
//   Harness の拒否理由を API エラーへ変換する際に参照される。
public final class HarnessHttpFailure extends HarnessFailure {
    private final int statusCode;
    private final String responseBody;
    private final Map<String, String> bodyFields;

    public HarnessHttpFailure(String message, Throwable cause, int statusCode, String responseBody, Map<String, String> bodyFields) {
        super(message, cause);
        this.statusCode = statusCode;
        this.responseBody = responseBody;
        this.bodyFields = Map.copyOf(bodyFields);
    }

    public int getStatusCode() { return statusCode; }

    public String getResponseBody() { return responseBody; }

    public String getErrorCode() { return getBodyField("code"); }

    public String getBodyField(String name) { return bodyFields.get(name); }
}
