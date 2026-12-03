package com.alibaba.qwen.code.managedagent.exception;

import java.util.Map;

// 【補足】このファイルの役割: Managed Agent Server 全体で使う「API エラー」の例外。
// HTTP ステータス（status）、機械可読なエラーコード（code、例 "invalid_request"）、利用者向けメッセージ、
// 任意の詳細情報（details）を持つ。
// - どの層（control-plane / persistence / contracts）からでも投げてよく、最終的に server の
//   ApiExceptionHandler（Spring の @ExceptionHandler）が捕まえて、JSON のエラー応答
//   （code・message・request id・details）に変換する。
// - 非検査例外（RuntimeException）なので throws 宣言は不要。Spring のトランザクションも既定でロールバックされる。
public class ManagedAgentException extends RuntimeException {
    private final int status;
    private final String code;
    private final Map<String, Object> details;

    public ManagedAgentException(int status, String code, String message) {
        this(status, code, message, Map.of());
    }

    public ManagedAgentException(int status, String code, String message,
            Throwable cause) {
        this(status, code, message, Map.of(), cause);
    }

    /**
     * Creates an error whose envelope carries {@code details} next to its code,
     * message and request id.
     *
     * 日本語
     * エラー応答のエンベロープ（外枠の JSON）に、コード・メッセージ・リクエスト ID と並べて {@code details} を
     * 載せるエラーを作る。
     */
    public ManagedAgentException(int status, String code, String message,
            Map<String, Object> details) {
        this(status, code, message, details, null);
    }

    // 【補足】全コンストラクタが最終的に呼ぶ本体。details は Map.copyOf で不変コピーにする（null 値は許されない）。
    private ManagedAgentException(int status, String code, String message,
            Map<String, Object> details, Throwable cause) {
        super(message, cause);
        this.status = status;
        this.code = code;
        this.details = Map.copyOf(details);
    }

    public int getStatus() {
        return status;
    }

    public String getCode() {
        return code;
    }

    public Map<String, Object> getDetails() {
        return details;
    }
}
