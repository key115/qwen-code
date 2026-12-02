package com.alibaba.qwen.code.cli.protocol.message;

import java.util.List;
import java.util.Map;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.CLIPermissionDenial;
import com.alibaba.qwen.code.cli.protocol.data.ExtendedUsage;
import com.alibaba.qwen.code.cli.protocol.data.Usage;

/**
 * Represents a result message from the SDK.
 *
 *
 * 日本語
 * SDK が返す結果メッセージを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "result")
public class SDKResultMessage extends MessageBase {
    /**
     * The subtype of the result.
     *
     * 日本語
     * 結果のサブタイプ。
     */
    private String subtype; // 'error_max_turns' | 'error_during_execution'
    /**
     * The UUID of the message.
     *
     * 日本語
     * メッセージの UUID。
     */
    private String uuid;

    /**
     * The session ID.
     *
     * 日本語
     * セッション ID。
     */
    @JSONField(name = "session_id")
    private String sessionId;

    /**
     * Whether the result represents an error.
     *
     * 日本語
     * 結果がエラーを示すかどうか。
     */
    @JSONField(name = "is_error")
    private boolean isError = true;

    /**
     * Duration in milliseconds.
     *
     * 日本語
     * 所要時間（ミリ秒）。
     */
    @JSONField(name = "duration_ms")
    private Long durationMs;

    /**
     * API duration in milliseconds.
     *
     * 日本語
     * API の処理時間（ミリ秒）。
     */
    @JSONField(name = "duration_api_ms")
    private Long durationApiMs;

    /**
     * Number of turns.
     *
     * 日本語
     * ターン数。
     */
    @JSONField(name = "num_turns")
    private Integer numTurns;
    /**
     * Usage information.
     *
     * 日本語
     * 使用量の情報。
     */
    private ExtendedUsage usage;
    /**
     * Model usage information.
     *
     * 日本語
     * モデル別の使用量。
     */
    private Map<String, Usage> modelUsage;

    /**
     * List of permission denials.
     *
     * 日本語
     * 拒否された権限要求の一覧。
     */
    @JSONField(name = "permission_denials")
    private List<CLIPermissionDenial> permissionDenials;
    /**
     * Error information.
     *
     * 日本語
     * エラー情報。
     */
    private Error error;

    /**
     * Creates a new SDKResultMessage instance and sets the type to "result".
     *
     * 日本語
     * SDKResultMessage インスタンスを作成し、メッセージの種類を "result" に設定する。
     */
    public SDKResultMessage() {
        super();
        this.type = "result";
    }

    /**
     * Gets the subtype of the result.
     *
     *
     * 日本語
     * 結果のサブタイプを取得する。
     * @return The subtype of the result
     *
     * 結果のサブタイプ
     */
    public String getSubtype() {
        return subtype;
    }

    /**
     * Sets the subtype of the result.
     *
     *
     * 日本語
     * 結果のサブタイプを設定する。
     * @param subtype The subtype of the result
     *
     * 結果のサブタイプ
     */
    public void setSubtype(String subtype) {
        this.subtype = subtype;
    }

    /**
     * Gets the UUID of the message.
     *
     *
     * 日本語
     * メッセージの UUIDを取得する。
     * @return The UUID of the message
     *
     * メッセージの UUID
     */
    public String getUuid() {
        return uuid;
    }

    /**
     * Sets the UUID of the message.
     *
     *
     * 日本語
     * メッセージの UUIDを設定する。
     * @param uuid The UUID of the message
     *
     * メッセージの UUID
     */
    public void setUuid(String uuid) {
        this.uuid = uuid;
    }

    /**
     * Gets the session ID.
     *
     *
     * 日本語
     * セッション IDを取得する。
     * @return The session ID
     *
     * セッション ID
     */
    public String getSessionId() {
        return sessionId;
    }

    /**
     * Sets the session ID.
     *
     *
     * 日本語
     * セッション IDを設定する。
     * @param sessionId The session ID
     *
     * セッション ID
     */
    public void setSessionId(String sessionId) {
        this.sessionId = sessionId;
    }

    /**
     * Checks if the result represents an error.
     *
     *
     * 日本語
     * 結果がエラーを示すかどうかを確認する。
     * @return Whether the result represents an error
     *
     * 結果がエラーを示すかどうか
     */
    public boolean isError() {
        return isError;
    }

    /**
     * Sets whether the result represents an error.
     *
     *
     * 日本語
     * 結果がエラーを示すかどうかを設定する。
     * @param error Whether the result represents an error
     *
     * 結果がエラーを示すかどうか
     */
    public void setError(boolean error) {
        isError = error;
    }

    /**
     * Gets the duration in milliseconds.
     *
     *
     * 日本語
     * 所要時間（ミリ秒）を取得する。
     * @return The duration in milliseconds
     *
     * 所要時間（ミリ秒）
     */
    public Long getDurationMs() {
        return durationMs;
    }

    /**
     * Sets the duration in milliseconds.
     *
     *
     * 日本語
     * 所要時間（ミリ秒）を設定する。
     * @param durationMs The duration in milliseconds
     *
     * 所要時間（ミリ秒）
     */
    public void setDurationMs(Long durationMs) {
        this.durationMs = durationMs;
    }

    /**
     * Gets the API duration in milliseconds.
     *
     *
     * 日本語
     * API の処理時間（ミリ秒）を取得する。
     * @return The API duration in milliseconds
     *
     * API の処理時間（ミリ秒）
     */
    public Long getDurationApiMs() {
        return durationApiMs;
    }

    /**
     * Sets the API duration in milliseconds.
     *
     *
     * 日本語
     * API の処理時間（ミリ秒）を設定する。
     * @param durationApiMs The API duration in milliseconds
     *
     * API の処理時間（ミリ秒）
     */
    public void setDurationApiMs(Long durationApiMs) {
        this.durationApiMs = durationApiMs;
    }

    /**
     * Gets the number of turns.
     *
     *
     * 日本語
     * ターン数を取得する。
     * @return The number of turns
     *
     * ターン数
     */
    public Integer getNumTurns() {
        return numTurns;
    }

    /**
     * Sets the number of turns.
     *
     *
     * 日本語
     * ターン数を設定する。
     * @param numTurns The number of turns
     *
     * ターン数
     */
    public void setNumTurns(Integer numTurns) {
        this.numTurns = numTurns;
    }

    /**
     * Gets the usage information.
     *
     *
     * 日本語
     * 使用量の情報を取得する。
     * @return The usage information
     *
     * 使用量の情報
     */
    public ExtendedUsage getUsage() {
        return usage;
    }

    /**
     * Sets the usage information.
     *
     *
     * 日本語
     * 使用量の情報を設定する。
     * @param usage The usage information
     *
     * 使用量の情報
     */
    public void setUsage(ExtendedUsage usage) {
        this.usage = usage;
    }

    /**
     * Gets the model usage information.
     *
     *
     * 日本語
     * モデル別の使用量を取得する。
     * @return The model usage information
     *
     * モデル別の使用量
     */
    public Map<String, Usage> getModelUsage() {
        return modelUsage;
    }

    /**
     * Sets the model usage information.
     *
     *
     * 日本語
     * モデル別の使用量を設定する。
     * @param modelUsage The model usage information
     *
     * モデル別の使用量
     */
    public void setModelUsage(Map<String, Usage> modelUsage) {
        this.modelUsage = modelUsage;
    }

    /**
     * Gets the list of permission denials.
     *
     *
     * 日本語
     * 拒否された権限要求の一覧を取得する。
     * @return The list of permission denials
     *
     * 拒否された権限要求の一覧
     */
    public List<CLIPermissionDenial> getPermissionDenials() {
        return permissionDenials;
    }

    /**
     * Sets the list of permission denials.
     *
     *
     * 日本語
     * 拒否された権限要求の一覧を設定する。
     * @param permissionDenials The list of permission denials
     *
     * 拒否された権限要求の一覧
     */
    public void setPermissionDenials(List<CLIPermissionDenial> permissionDenials) {
        this.permissionDenials = permissionDenials;
    }

    /**
     * Gets the error information.
     *
     *
     * 日本語
     * エラー情報を取得する。
     * @return The error information
     *
     * エラー情報
     */
    public Error getError() {
        return error;
    }

    /**
     * Sets the error information.
     *
     *
     * 日本語
     * エラー情報を設定する。
     * @param error The error information
     *
     * エラー情報
     */
    public void setError(Error error) {
        this.error = error;
    }

    /**
     * Represents error information.
     *
     * 日本語
     * エラー情報を表す。
     */
    public static class Error {
        /**
         * Error type.
         *
         * 日本語
         * エラーの種類。
         */
        private String type;
        /**
         * Error message.
         *
         * 日本語
         * エラーメッセージ。
         */
        private String message;

        /**
         * Gets the error type.
         *
         *
         * 日本語
         * エラーの種類を取得する。
         * @return The error type
         *
         * エラーの種類
         */
        public String getType() {
            return type;
        }

        /**
         * Sets the error type.
         *
         *
         * 日本語
         * エラーの種類を設定する。
         * @param type The error type
         *
         * エラーの種類
         */
        public void setType(String type) {
            this.type = type;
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
         */
        public void setMessage(String message) {
            this.message = message;
        }
    }
}
