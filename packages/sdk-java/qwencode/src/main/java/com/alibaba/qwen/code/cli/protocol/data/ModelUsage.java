package com.alibaba.qwen.code.cli.protocol.data;

/**
 * Represents usage information for a specific model.
 *
 *
 * 日本語
 * モデル別の使用量を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class ModelUsage {
    /**
     * Number of input tokens.
     *
     * 日本語
     * 入力トークン数。
     */
    private int inputTokens;
    /**
     * Number of output tokens.
     *
     * 日本語
     * 出力トークン数。
     */
    private int outputTokens;
    /**
     * Number of cache read input tokens.
     *
     * 日本語
     * キャッシュから読み込んだ入力トークン数。
     */
    private int cacheReadInputTokens;
    /**
     * Number of cache creation input tokens.
     *
     * 日本語
     * キャッシュの作成に使った入力トークン数。
     */
    private int cacheCreationInputTokens;
    /**
     * Number of web search requests.
     *
     * 日本語
     * ウェブ検索のリクエスト数。
     */
    private int webSearchRequests;
    /**
     * Context window size.
     *
     * 日本語
     * コンテキストウィンドウの大きさ。
     */
    private int contextWindow;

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
    public int getInputTokens() {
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
    public void setInputTokens(int inputTokens) {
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
    public int getOutputTokens() {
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
    public void setOutputTokens(int outputTokens) {
        this.outputTokens = outputTokens;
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
    public int getCacheReadInputTokens() {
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
    public void setCacheReadInputTokens(int cacheReadInputTokens) {
        this.cacheReadInputTokens = cacheReadInputTokens;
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
    public int getCacheCreationInputTokens() {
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
    public void setCacheCreationInputTokens(int cacheCreationInputTokens) {
        this.cacheCreationInputTokens = cacheCreationInputTokens;
    }

    /**
     * Gets the number of web search requests.
     *
     *
     * 日本語
     * ウェブ検索のリクエスト数を取得する。
     * @return The number of web search requests
     *
     * ウェブ検索のリクエスト数
     */
    public int getWebSearchRequests() {
        return webSearchRequests;
    }

    /**
     * Sets the number of web search requests.
     *
     *
     * 日本語
     * ウェブ検索のリクエスト数を設定する。
     * @param webSearchRequests The number of web search requests
     *
     * ウェブ検索のリクエスト数
     */
    public void setWebSearchRequests(int webSearchRequests) {
        this.webSearchRequests = webSearchRequests;
    }

    /**
     * Gets the context window size.
     *
     *
     * 日本語
     * コンテキストウィンドウの大きさを取得する。
     * @return The context window size
     *
     * コンテキストウィンドウの大きさ
     */
    public int getContextWindow() {
        return contextWindow;
    }

    /**
     * Sets the context window size.
     *
     *
     * 日本語
     * コンテキストウィンドウの大きさを設定する。
     * @param contextWindow The context window size
     *
     * コンテキストウィンドウの大きさ
     */
    public void setContextWindow(int contextWindow) {
        this.contextWindow = contextWindow;
    }
}
