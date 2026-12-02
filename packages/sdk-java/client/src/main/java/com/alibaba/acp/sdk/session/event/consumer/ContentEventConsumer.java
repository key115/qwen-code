package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.domain.session.update.AgentMessageChunkSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.AvailableCommandsUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.CurrentModeUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.PlanSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallUpdateSessionUpdate;
import com.alibaba.acp.sdk.utils.Timeout;

/**
 * Content Event Consumer Interface
 *
 * This interface defines methods for handling content-related events received from the AI agent,
 * such as message chunks, available commands, mode updates, plans, and tool calls.
 *
 *
 * 日本語
 * コンテンツイベントを受け取るインターフェース。
 *
 * AI エージェントからのメッセージ断片、使用可能なコマンド、モードの変更、計画、ツール呼び出しを扱うメソッドを定義する。
 * @author SkyFire
 * @version 0.0.1
 */
public interface ContentEventConsumer {
    /**
     * Handles agent message chunk session updates
     *
     *
     * 日本語
     * エージェントのメッセージ断片を伝えるセッション更新を処理する。
     * @param sessionUpdate Agent message chunk session update
     *
     * エージェントのメッセージ断片を伝えるセッション更新
     */
    void onAgentMessageChunkSessionUpdate(AgentMessageChunkSessionUpdate sessionUpdate);

    /**
     * Handles available commands update session updates
     *
     *
     * 日本語
     * 使用可能なコマンド一覧の変更を伝えるセッション更新を処理する。
     * @param sessionUpdate Available commands update session update
     *
     * 使用可能なコマンド一覧の変更を伝えるセッション更新
     */
    void onAvailableCommandsUpdateSessionUpdate(AvailableCommandsUpdateSessionUpdate sessionUpdate);

    /**
     * Handles current mode update session updates
     *
     *
     * 日本語
     * 現在のモードの変更を伝えるセッション更新を処理する。
     * @param sessionUpdate Current mode update session update
     *
     * 現在のモードの変更を伝えるセッション更新
     */
    void onCurrentModeUpdateSessionUpdate(CurrentModeUpdateSessionUpdate sessionUpdate);

    /**
     * Handles plan session updates
     *
     *
     * 日本語
     * 計画の更新を伝えるセッション更新を処理する。
     * @param sessionUpdate Plan session update
     *
     * 計画の更新を伝えるセッション更新
     */
    void onPlanSessionUpdate(PlanSessionUpdate sessionUpdate);

    /**
     * Handles tool call update session updates
     *
     *
     * 日本語
     * ツール呼び出しの進捗更新を伝えるセッション更新を処理する。
     * @param sessionUpdate Tool call update session update
     *
     * ツール呼び出しの進捗更新を伝えるセッション更新
     */
    void onToolCallUpdateSessionUpdate(ToolCallUpdateSessionUpdate sessionUpdate);

    /**
     * Handles tool call session updates
     *
     *
     * 日本語
     * ツール呼び出しを伝えるセッション更新を処理する。
     * @param sessionUpdate Tool call session update
     *
     * ツール呼び出しを伝えるセッション更新
     */
    void onToolCallSessionUpdate(ToolCallSessionUpdate sessionUpdate);

    /**
     * Gets timeout for agent message chunk session update processing
     *
     *
     * 日本語
     * エージェントのメッセージ断片の通知を処理する際のタイムアウトを取得する。
     * @param sessionUpdate Agent message chunk session update
     *
     * エージェントのメッセージ断片を伝えるセッション更新
     * @return Timeout for processing the update
     *
     * 更新の処理に設定するタイムアウト
     */
    Timeout onAgentMessageChunkSessionUpdateTimeout(AgentMessageChunkSessionUpdate sessionUpdate);

    /**
     * Gets timeout for available commands update session update processing
     *
     *
     * 日本語
     * 使用可能なコマンド一覧の変更の通知を処理する際のタイムアウトを取得する。
     * @param sessionUpdate Available commands update session update
     *
     * 使用可能なコマンド一覧の変更を伝えるセッション更新
     * @return Timeout for processing the update
     *
     * 更新の処理に設定するタイムアウト
     */
    Timeout onAvailableCommandsUpdateSessionUpdateTimeout(AvailableCommandsUpdateSessionUpdate sessionUpdate);

    /**
     * Gets timeout for current mode update session update processing
     *
     *
     * 日本語
     * 現在のモードの変更の通知を処理する際のタイムアウトを取得する。
     * @param sessionUpdate Current mode update session update
     *
     * 現在のモードの変更を伝えるセッション更新
     * @return Timeout for processing the update
     *
     * 更新の処理に設定するタイムアウト
     */
    Timeout onCurrentModeUpdateSessionUpdateTimeout(CurrentModeUpdateSessionUpdate sessionUpdate);

    /**
     * Gets timeout for plan session update processing
     *
     *
     * 日本語
     * 計画の更新の通知を処理する際のタイムアウトを取得する。
     * @param sessionUpdate Plan session update
     *
     * 計画の更新を伝えるセッション更新
     * @return Timeout for processing the update
     *
     * 更新の処理に設定するタイムアウト
     */
    Timeout onPlanSessionUpdateTimeout(PlanSessionUpdate sessionUpdate);

    /**
     * Gets timeout for tool call update session update processing
     *
     *
     * 日本語
     * ツール呼び出しの進捗更新の通知を処理する際のタイムアウトを取得する。
     * @param sessionUpdate Tool call update session update
     *
     * ツール呼び出しの進捗更新を伝えるセッション更新
     * @return Timeout for processing the update
     *
     * 更新の処理に設定するタイムアウト
     */
    Timeout onToolCallUpdateSessionUpdateTimeout(ToolCallUpdateSessionUpdate sessionUpdate);

    /**
     * Gets timeout for tool call session update processing
     *
     *
     * 日本語
     * ツール呼び出しの通知を処理する際のタイムアウトを取得する。
     * @param sessionUpdate Tool call session update
     *
     * ツール呼び出しを伝えるセッション更新
     * @return Timeout for processing the update
     *
     * 更新の処理に設定するタイムアウト
     */
    Timeout onToolCallSessionUpdateTimeout(ToolCallSessionUpdate sessionUpdate);
}
