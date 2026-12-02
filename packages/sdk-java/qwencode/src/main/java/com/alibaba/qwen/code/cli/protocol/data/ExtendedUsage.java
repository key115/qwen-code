package com.alibaba.qwen.code.cli.protocol.data;

import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Extends the Usage class with additional usage information.
 *
 *
 * 日本語
 * Usage クラスを拡張し、使用量の詳細を保持する。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class ExtendedUsage extends Usage {
    /**
     * Server tool use information.
     *
     * 日本語
     * サーバー側のツール使用情報。
     */
    @JSONField(name = "server_tool_use")
    private ServerToolUse serverToolUse;

    /**
     * Service tier information.
     *
     * 日本語
     * サービスの利用階層。
     */
    @JSONField(name = "service_tier")
    private String serviceTier;

    /**
     * Cache creation information.
     *
     * 日本語
     * キャッシュの作成情報。
     */
    @JSONField(name = "cache_creation")
    private CacheCreation cacheCreation;

    /**
     * Gets the server tool use information.
     *
     *
     * 日本語
     * サーバー側のツール使用情報を取得する。
     * @return The server tool use information
     *
     * サーバー側のツール使用情報
     */
    public ServerToolUse getServerToolUse() {
        return serverToolUse;
    }

    /**
     * Sets the server tool use information.
     *
     *
     * 日本語
     * サーバー側のツール使用情報を設定する。
     * @param serverToolUse The server tool use information
     *
     * サーバー側のツール使用情報
     */
    public void setServerToolUse(ServerToolUse serverToolUse) {
        this.serverToolUse = serverToolUse;
    }

    /**
     * Gets the service tier information.
     *
     *
     * 日本語
     * サービスの利用階層を取得する。
     * @return The service tier information
     *
     * サービスの利用階層
     */
    public String getServiceTier() {
        return serviceTier;
    }

    /**
     * Sets the service tier information.
     *
     *
     * 日本語
     * サービスの利用階層を設定する。
     * @param serviceTier The service tier information
     *
     * サービスの利用階層
     */
    public void setServiceTier(String serviceTier) {
        this.serviceTier = serviceTier;
    }

    /**
     * Gets the cache creation information.
     *
     *
     * 日本語
     * キャッシュの作成情報を取得する。
     * @return The cache creation information
     *
     * キャッシュの作成情報
     */
    public CacheCreation getCacheCreation() {
        return cacheCreation;
    }

    /**
     * Sets the cache creation information.
     *
     *
     * 日本語
     * キャッシュの作成情報を設定する。
     * @param cacheCreation The cache creation information
     *
     * キャッシュの作成情報
     */
    public void setCacheCreation(CacheCreation cacheCreation) {
        this.cacheCreation = cacheCreation;
    }

    /**
     * Represents server tool use information.
     *
     * 日本語
     * サーバー側のツール使用情報を表す。
     */
    public static class ServerToolUse {
        /**
         * Number of web search requests.
         *
         * 日本語
         * ウェブ検索のリクエスト数。
         */
        @JSONField(name = "web_search_requests")
        private int webSearchRequests;
    }

    /**
     * Represents cache creation information.
     *
     * 日本語
     * キャッシュの作成情報を表す。
     */
    public static class CacheCreation {
        /**
         * Number of ephemeral 1-hour input tokens.
         *
         * 日本語
         * 有効期間が 1 時間の一時キャッシュに書き込んだ入力トークン数。
         */
        @JSONField(name = "ephemeral_1h_input_tokens")
        private int ephemeral1hInputTokens;

        /**
         * Number of ephemeral 5-minute input tokens.
         *
         * 日本語
         * 有効期間が 5 分の一時キャッシュに書き込んだ入力トークン数。
         */
        @JSONField(name = "ephemeral_5m_input_tokens")
        private int ephemeral5mInputTokens;

        /**
         * Gets the number of ephemeral 1-hour input tokens.
         *
         *
         * 日本語
         * 有効期間が 1 時間の一時キャッシュに書き込んだ入力トークン数を取得する。
         * @return The number of ephemeral 1-hour input tokens
         *
         * 有効期間が 1 時間の一時キャッシュに書き込んだ入力トークン数
         */
        public int getEphemeral1hInputTokens() {
            return ephemeral1hInputTokens;
        }

        /**
         * Sets the number of ephemeral 1-hour input tokens.
         *
         *
         * 日本語
         * 有効期間が 1 時間の一時キャッシュに書き込んだ入力トークン数を設定する。
         * @param ephemeral1hInputTokens The number of ephemeral 1-hour input tokens
         *
         * 有効期間が 1 時間の一時キャッシュに書き込んだ入力トークン数
         */
        public void setEphemeral1hInputTokens(int ephemeral1hInputTokens) {
            this.ephemeral1hInputTokens = ephemeral1hInputTokens;
        }

        /**
         * Gets the number of ephemeral 5-minute input tokens.
         *
         *
         * 日本語
         * 有効期間が 5 分の一時キャッシュに書き込んだ入力トークン数を取得する。
         * @return The number of ephemeral 5-minute input tokens
         *
         * 有効期間が 5 分の一時キャッシュに書き込んだ入力トークン数
         */
        public int getEphemeral5mInputTokens() {
            return ephemeral5mInputTokens;
        }

        /**
         * Sets the number of ephemeral 5-minute input tokens.
         *
         *
         * 日本語
         * 有効期間が 5 分の一時キャッシュに書き込んだ入力トークン数を設定する。
         * @param ephemeral5mInputTokens The number of ephemeral 5-minute input tokens
         *
         * 有効期間が 5 分の一時キャッシュに書き込んだ入力トークン数
         */
        public void setEphemeral5mInputTokens(int ephemeral5mInputTokens) {
            this.ephemeral5mInputTokens = ephemeral5mInputTokens;
        }
    }
}
