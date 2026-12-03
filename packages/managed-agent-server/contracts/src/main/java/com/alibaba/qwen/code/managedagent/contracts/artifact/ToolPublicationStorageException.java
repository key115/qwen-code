package com.alibaba.qwen.code.managedagent.contracts.artifact;

import java.util.Objects;

// 【補足】このファイルの役割: ツール公開物を保存するオブジェクトストレージ（OSS など）への要求が
// 失敗したことを表す例外。SDK 固有の例外を外に漏らさず、理由だけを 2 種類に分類して伝える。
// 発生元: adapters/.../artifact/AliyunToolPublicationObjectStore など。
// 処理: server/.../api/ApiExceptionHandler が、ACCESS_DENIED なら 403、それ以外はサーバーエラーとして応答する。
// 例外メッセージは固定文にして、ストレージの詳細（バケット名など）を利用者へ漏らさない。
public final class ToolPublicationStorageException extends RuntimeException {
    // 【補足】ACCESS_DENIED = 権限不足（認証情報や ACL の問題）、FAILURE = それ以外の失敗。
    public enum Reason {
        ACCESS_DENIED,
        FAILURE
    }

    private final Reason reason;

    public ToolPublicationStorageException(Reason reason, Throwable cause) {
        super("Tool publication storage request failed", cause);
        this.reason = Objects.requireNonNull(reason);
    }

    public Reason getReason() {
        return reason;
    }
}
