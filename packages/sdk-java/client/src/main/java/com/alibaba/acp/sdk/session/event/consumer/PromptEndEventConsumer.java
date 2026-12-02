package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.agent.response.PromptResponse.PromptResponseResult;
import com.alibaba.acp.sdk.utils.Timeout;

/**
 * Prompt End Event Consumer Interface
 *
 * This interface defines methods for handling prompt completion events received from the AI agent.
 *
 *
 * 日本語
 * プロンプトの処理完了を受け取るインターフェース。
 *
 * AI エージェントから届くプロンプト完了イベントを扱うメソッドを定義する。
 * @author SkyFire
 * @version 0.0.1
 */
public interface PromptEndEventConsumer {
    /**
     * Handles prompt end events from the agent
     *
     *
     * 日本語
     * エージェントからのプロンプト完了イベントを処理する。
     * @param promptResponseResult Prompt response result indicating the end of a prompt
     *
     * プロンプトの処理が終わったことを示す応答結果
     */
    void onPromptEnd(PromptResponseResult promptResponseResult);

    /**
     * Gets timeout for prompt end event processing
     *
     *
     * 日本語
     * プロンプト完了イベントを処理する際のタイムアウトを取得する。
     * @param promptResponseResult Prompt response result
     *
     * プロンプトの応答結果
     * @return Timeout for processing the event
     *
     * イベントの処理に設定するタイムアウト
     */
    Timeout onPromptEndTimeout(PromptResponseResult promptResponseResult);
}
