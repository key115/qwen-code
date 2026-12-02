package com.alibaba.acp.sdk.protocol.jsonrpc;

import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Represents an error in the JSON-RPC protocol.
 *
 * This class encapsulates error information including code, message, and optional data
 * that can be returned to clients when errors occur during RPC processing.
 *
 *
 * 日本語
 * JSON-RPC プロトコルのエラーを表す。
 *
 * RPC の処理中にエラーが起きたとき、クライアントに返すコード、メッセージ、任意の付加データを保持する。
 * @author SkyFire
 * @version 0.0.1
 */
public class Error {
    private int code;
    private String message;
    private Object data;

    /**
     * Constructs a new Error with the specified code, message, and data.
     *
     *
     * 日本語
     * 指定のコード、メッセージ、付加データで Error を作成する。
     * @param code The error code
     *
     * エラーコード
     * @param message The error message
     *
     * エラーメッセージ
     * @param data Additional error data
     *
     * エラーの付加データ
     */
    public Error(int code, String message, Object data) {
        this.code = code;
        this.message = message;
        this.data = data;
    }

    /**
     * Constructs a new Error with default values.
     *
     * 日本語
     * 既定値で Error を作成する。
     */
    public Error() {
    }

    /**
     * Gets the error code.
     *
     *
     * 日本語
     * エラーコードを取得する。
     * @return The error code
     *
     * エラーコード
     */
    public int getCode() {
        return code;
    }

    /**
     * Sets the error code.
     *
     *
     * 日本語
     * エラーコードを設定する。
     * @param code The error code
     *
     * エラーコード
     * @return This error instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、この Error インスタンスを返す
     */
    public Error setCode(int code) {
        this.code = code;
        return this;
    }

    /**
     * Gets the error message.
     *
     *
     * 日本語
     * エラーメッセージを取得する。
     * @return The error message
     *
     * エラーメッセージ
     */
    public String getMessage() {
        return message;
    }

    /**
     * Sets the error message.
     *
     *
     * 日本語
     * エラーメッセージを設定する。
     * @param message The error message
     *
     * エラーメッセージ
     * @return This error instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、この Error インスタンスを返す
     */
    public Error setMessage(String message) {
        this.message = message;
        return this;
    }

    /**
     * Gets the error data.
     *
     *
     * 日本語
     * エラーの付加データを取得する。
     * @return The error data
     *
     * エラーの付加データ
     */
    public Object getData() {
        return data;
    }

    /**
     * Sets the error data.
     *
     *
     * 日本語
     * エラーの付加データを設定する。
     * @param data The error data
     *
     * エラーの付加データ
     * @return This error instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、この Error インスタンスを返す
     */
    public Error setData(Object data) {
        this.data = data;
        return this;
    }

    /**
     * Enum representing standard error codes in the JSON-RPC protocol.
     *
     * These codes follow the JSON-RPC 2.0 specification with additional custom codes
     * for ACP-specific error conditions.
     *
     * 日本語
     * JSON-RPC プロトコルの標準エラーコードを表す列挙型。
     *
     * JSON-RPC 2.0 の標準コードに、ACP 固有のエラーコードを加えている。
     */
    public enum ErrorCode {
        /**
         * Parse error: Invalid JSON was received by the server.
         * An error occurred on the server while parsing the JSON text.
         *
         * 日本語
         * 解析エラー。サーバーが受け取った JSON の形式が正しくない。
         * サーバーで JSON テキストの解析中にエラーが発生した。
         */
        PARSE_ERROR(-32700, "**Parse error**: Invalid JSON was received by the server.\nAn error occurred on the server while parsing the JSON text."),

        /**
         * Invalid request: The JSON sent is not a valid Request object.
         *
         * 日本語
         * 不正な要求。送信された JSON が有効な Request オブジェクトではない。
         */
        INVALID_REQUEST(-32600, "**Invalid request**: The JSON sent is not a valid Request object."),

        /**
         * Method not found: The method does not exist or is not available.
         *
         * 日本語
         * メソッドが見つからない。指定のメソッドが存在しないか、使用できない。
         */
        METHOD_NOT_FOUND(-32601, "**Method not found**: The method does not exist or is not available."),

        /**
         * Invalid params: Invalid method parameter(s).
         *
         * 日本語
         * 不正なパラメーター。メソッドに渡した引数が正しくない。
         */
        INVALID_PARAMS(-32602, "**Invalid params**: Invalid method parameter(s)."),

        /**
         * Internal error: Internal JSON-RPC error.
         * Reserved for implementation-defined server errors.
         *
         * 日本語
         * 内部エラー。JSON-RPC の内部処理でエラーが発生した。
         * 実装が独自に定義するサーバーエラー用に予約されている。
         */
        INTERNAL_ERROR(-32603, "**Internal error**: Internal JSON-RPC error.\nReserved for implementation-defined server errors."),

        /**
         * Authentication required: Authentication is required before this operation can be performed.
         *
         * 日本語
         * 認証が必要。この操作を行う前に認証を済ませる必要がある。
         */
        AUTHENTICATION_REQUIRED(-32000, "**Authentication required**: Authentication is required before this operation can be performed."),

        /**
         * Resource not found: A given resource, such as a file, was not found.
         *
         * 日本語
         * リソースが見つからない。指定したファイルなどのリソースが存在しない。
         */
        RESOURCE_NOT_FOUND(-32002, "**Resource not found**: A given resource, such as a file, was not found."),

        /**
         * Other undefined error code.
         *
         * 日本語
         * その他の未定義のエラーコード。
         */
        OTHER_UNDEFINED_ERROR(-32004, "Other undefined error code.");

        private final int code;
        private final String description;

        /**
         * Constructs a new ErrorCode with the specified code and description.
         *
         *
         * 日本語
         * 指定のコードと説明で ErrorCode を作成する。
         * @param code The error code
         *
         * エラーコード
         * @param description The error description
         *
         * エラーの説明
         */
        ErrorCode(int code, String description) {
            this.code = code;
            this.description = description;
        }

        /**
         * Gets the error code.
         *
         *
         * 日本語
         * エラーコードを取得する。
         * @return The error code
         *
         * エラーコード
         */
        @JSONField
        public int getCode() {
            return code;
        }

        /**
         * Gets the error description.
         *
         *
         * 日本語
         * エラーの説明を取得する。
         * @return The error description
         *
         * エラーの説明
         */
        @JSONField(deserialize = false)
        public String getDescription() {
            return description;
        }
    }
}
