package com.alibaba.qwen.code.cli.protocol.message.control;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.message.MessageBase;

/**
 * Represents a control response from the CLI.
 *
 *
 * 日本語
 * CLI から届く制御応答を表す。
 * @param <R> The type of the response object
 *
 * 応答オブジェクトの型
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "control_response")
public class CLIControlResponse<R> extends MessageBase {
    /**
     * The response object.
     *
     * 日本語
     * 応答オブジェクト。
     */
    private Response<R> response;

    /**
     * Creates a new CLIControlResponse instance and sets the type to "control_response".
     *
     * 日本語
     * CLIControlResponse インスタンスを作成し、メッセージの種類を "control_response" に設定する。
     */
    public CLIControlResponse() {
        super();
        this.type = "control_response";
    }

    /**
     * Gets the response object.
     *
     *
     * 日本語
     * 応答オブジェクトを取得する。
     * @return The response object
     *
     * 応答オブジェクト
     */
    public Response<R> getResponse() {
        return response;
    }

    /**
     * Sets the response object.
     *
     *
     * 日本語
     * 応答オブジェクトを設定する。
     * @param response The response object
     *
     * 応答オブジェクト
     */
    public void setResponse(Response<R> response) {
        this.response = response;
    }

    /**
     * Creates a new response object.
     *
     *
     * 日本語
     * 応答オブジェクトを作成する。
     * @return A new response object
     *
     * 新しい応答オブジェクト
     */
    public Response<R> createResponse() {
        Response<R> response = new Response<>();
        this.setResponse(response);
        return response;
    }

    /**
     * Represents the response information.
     *
     *
     * 日本語
     * 応答の情報を表す。
     * @param <R> The type of the response object
     *
     * 応答オブジェクトの型
     */
    public static class Response<R> {
        /**
         * The ID of the request.
         *
         * 日本語
         * 要求の ID。
         */
        @JSONField(name = "request_id")
        private String requestId;
        /**
         * The subtype of the response.
         *
         * 日本語
         * 応答のサブタイプ。
         */
        private String subtype = "success";
        /**
         * The error message or structured error for an error response.
         *
         * 日本語
         * エラー応答に含めるエラーメッセージまたは構造化エラー。
         */
        private Object error;
        /**
         * The actual response.
         *
         * 日本語
         * 応答の本体。
         */
        R response;

        /**
         * Gets the ID of the request.
         *
         *
         * 日本語
         * 要求の IDを取得する。
         * @return The ID of the request
         *
         * 要求の ID
         */
        public String getRequestId() {
            return requestId;
        }

        /**
         * Sets the ID of the request.
         *
         *
         * 日本語
         * 要求の IDを設定する。
         * @param requestId The ID of the request
         *
         * 要求の ID
         * @return This instance for method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public Response<R> setRequestId(String requestId) {
            this.requestId = requestId;
            return this;
        }

        /**
         * Gets the subtype of the response.
         *
         *
         * 日本語
         * 応答のサブタイプを取得する。
         * @return The subtype of the response
         *
         * 応答のサブタイプ
         */
        public String getSubtype() {
            return subtype;
        }

        /**
         * Sets the subtype of the response.
         *
         *
         * 日本語
         * 応答のサブタイプを設定する。
         * @param subtype The subtype of the response
         *
         * 応答のサブタイプ
         * @return This instance for method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public Response<R> setSubtype(String subtype) {
            this.subtype = subtype;
            return this;
        }

        /**
         * Gets the error message or structured error.
         *
         *
         * 日本語
         * エラーメッセージまたは構造化エラーを取得する。
         * @return The error, or null for a successful response
         *
         * エラーの内容。成功した応答では null
         */
        public Object getError() {
            return error;
        }

        /**
         * Sets the error message or structured error.
         *
         *
         * 日本語
         * エラーメッセージまたは構造化エラーを設定する。
         * @param error The error message or structured error
         *
         * エラーメッセージまたは構造化エラー
         * @return This instance for method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public Response<R> setError(Object error) {
            this.error = error;
            return this;
        }

        /**
         * Gets the actual response.
         *
         *
         * 日本語
         * 応答の本体を取得する。
         * @return The actual response
         *
         * 応答の本体
         */
        public R getResponse() {
            return response;
        }

        /**
         * Sets the actual response.
         *
         *
         * 日本語
         * 応答の本体を設定する。
         * @param response The actual response
         *
         * 応答の本体
         * @return This instance for method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public Response<R> setResponse(R response) {
            this.response = response;
            return this;
        }
    }
}
