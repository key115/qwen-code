package com.alibaba.qwen.code.cli.protocol.data;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Represents usage information for a message.
 *
 *
 * 日本語
 * メッセージの使用量を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class Usage {
    /**
     * Number of input tokens.
     *
     * 日本語
     * 入力トークン数。
     */
    @JSONField(name = "input_tokens")
    private Integer inputTokens;
    /**
     * Number of output tokens.
     *
     * 日本語
     * 出力トークン数。
     */
    @JSONField(name = "output_tokens")
    private Integer outputTokens;
    /**
     * Number of cache creation input tokens.
     *
     * 日本語
     * キャッシュの作成に使った入力トークン数。
     */
    @JSONField(name = "cache_creation_input_tokens")
    private Integer cacheCreationInputTokens;
    /**
     * Number of cache read input tokens.
     *
     * 日本語
     * キャッシュから読み込んだ入力トークン数。
     */
    @JSONField(name = "cache_read_input_tokens")
    private Integer cacheReadInputTokens;
    /**
     * Total number of tokens.
     *
     * 日本語
     * トークンの合計数。
     */
    @JSONField(name = "total_tokens")
    private Integer totalTokens;

    /**
     * Gets the number of input tokens.
     *
     *
     * 日本語
     * 入力トークン数を取得する。
     * @return The number of input tokens
     *
     * 入力トークン数
     */
    public Integer getInputTokens() {
        return inputTokens;
    }

    /**
     * Sets the number of input tokens.
     *
     *
     * 日本語
     * 入力トークン数を設定する。
     * @param inputTokens The number of input tokens
     *
     * 入力トークン数
     */
    public void setInputTokens(Integer inputTokens) {
        this.inputTokens = inputTokens;
    }

    /**
     * Gets the number of output tokens.
     *
     *
     * 日本語
     * 出力トークン数を取得する。
     * @return The number of output tokens
     *
     * 出力トークン数
     */
    public Integer getOutputTokens() {
        return outputTokens;
    }

    /**
     * Sets the number of output tokens.
     *
     *
     * 日本語
     * 出力トークン数を設定する。
     * @param outputTokens The number of output tokens
     *
     * 出力トークン数
     */
    public void setOutputTokens(Integer outputTokens) {
        this.outputTokens = outputTokens;
    }

    /**
     * Gets the number of cache creation input tokens.
     *
     *
     * 日本語
     * キャッシュの作成に使った入力トークン数を取得する。
     * @return The number of cache creation input tokens
     *
     * キャッシュの作成に使った入力トークン数
     */
    public Integer getCacheCreationInputTokens() {
        return cacheCreationInputTokens;
    }

    /**
     * Sets the number of cache creation input tokens.
     *
     *
     * 日本語
     * キャッシュの作成に使った入力トークン数を設定する。
     * @param cacheCreationInputTokens The number of cache creation input tokens
     *
     * キャッシュの作成に使った入力トークン数
     */
    public void setCacheCreationInputTokens(Integer cacheCreationInputTokens) {
        this.cacheCreationInputTokens = cacheCreationInputTokens;
    }

    /**
     * Gets the number of cache read input tokens.
     *
     *
     * 日本語
     * キャッシュから読み込んだ入力トークン数を取得する。
     * @return The number of cache read input tokens
     *
     * キャッシュから読み込んだ入力トークン数
     */
    public Integer getCacheReadInputTokens() {
        return cacheReadInputTokens;
    }

    /**
     * Sets the number of cache read input tokens.
     *
     *
     * 日本語
     * キャッシュから読み込んだ入力トークン数を設定する。
     * @param cacheReadInputTokens The number of cache read input tokens
     *
     * キャッシュから読み込んだ入力トークン数
     */
    public void setCacheReadInputTokens(Integer cacheReadInputTokens) {
        this.cacheReadInputTokens = cacheReadInputTokens;
    }

    /**
     * Gets the total number of tokens.
     *
     *
     * 日本語
     * トークンの合計数を取得する。
     * @return The total number of tokens
     *
     * トークンの合計数
     */
    public Integer getTotalTokens() {
        return totalTokens;
    }

    /**
     * Sets the total number of tokens.
     *
     *
     * 日本語
     * トークンの合計数を設定する。
     * @param totalTokens The total number of tokens
     *
     * トークンの合計数
     */
    public void setTotalTokens(Integer totalTokens) {
        this.totalTokens = totalTokens;
    }

    /**
     * <p>toString.</p>
     *
     *
     * 日本語
     * <p>このオブジェクトを JSON 文字列に変換する。</p>
     * @return a {@link java.lang.String} object.
     *
     * {@link java.lang.String} オブジェクト。
     */
    public String toString() {
        return JSON.toJSONString(this);
    }
}
