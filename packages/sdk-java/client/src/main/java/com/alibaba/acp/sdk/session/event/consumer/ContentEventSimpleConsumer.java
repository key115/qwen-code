package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.domain.session.update.AgentMessageChunkSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.AvailableCommandsUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.CurrentModeUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.PlanSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallUpdateSessionUpdate;
import com.alibaba.acp.sdk.utils.Timeout;

/**
 * Simple Content Event Consumer Implementation
 *
 * This class provides a simple implementation of the ContentEventConsumer interface
 * that performs minimal processing for content-related events, primarily serving as a base
 * implementation that can be extended or used as-is for basic functionality.
 *
 *
 * 日本語
 * コンテンツイベントの基本実装。
 *
 * ContentEventConsumer の各イベントに最低限の処理を用意する。そのまま使うことも、継承して必要な処理を追加することもできる。
 * @author SkyFire
 * @version 0.0.1
 */
public class ContentEventSimpleConsumer implements ContentEventConsumer {
    @Override
    public void onAgentMessageChunkSessionUpdate(AgentMessageChunkSessionUpdate sessionUpdate) {
        // Simple implementation - does nothing
        // 既定の実装では何も行わない。
    }

    @Override
    public void onAvailableCommandsUpdateSessionUpdate(AvailableCommandsUpdateSessionUpdate sessionUpdate) {
        // Simple implementation - does nothing
        // 既定の実装では何も行わない。
    }

    @Override
    public void onCurrentModeUpdateSessionUpdate(CurrentModeUpdateSessionUpdate sessionUpdate) {
        // Simple implementation - does nothing
        // 既定の実装では何も行わない。
    }

    @Override
    public void onPlanSessionUpdate(PlanSessionUpdate sessionUpdate) {
        // Simple implementation - does nothing
        // 既定の実装では何も行わない。
    }

    @Override
    public void onToolCallUpdateSessionUpdate(ToolCallUpdateSessionUpdate sessionUpdate) {
        // Simple implementation - does nothing
        // 既定の実装では何も行わない。
    }

    @Override
    public void onToolCallSessionUpdate(ToolCallSessionUpdate sessionUpdate) {
        // Simple implementation - does nothing
        // 既定の実装では何も行わない。
    }

    @Override
    public Timeout onAgentMessageChunkSessionUpdateTimeout(AgentMessageChunkSessionUpdate sessionUpdate) {
        return defaultTimeout;
    }

    @Override
    public Timeout onAvailableCommandsUpdateSessionUpdateTimeout(AvailableCommandsUpdateSessionUpdate sessionUpdate) {
        return defaultTimeout;
    }

    @Override
    public Timeout onCurrentModeUpdateSessionUpdateTimeout(CurrentModeUpdateSessionUpdate sessionUpdate) {
        return defaultTimeout;
    }

    @Override
    public Timeout onPlanSessionUpdateTimeout(PlanSessionUpdate sessionUpdate) {
        return defaultTimeout;
    }

    @Override
    public Timeout onToolCallUpdateSessionUpdateTimeout(ToolCallUpdateSessionUpdate sessionUpdate) {
        return defaultTimeout;
    }

    @Override
    public Timeout onToolCallSessionUpdateTimeout(ToolCallSessionUpdate sessionUpdate) {
        return defaultTimeout;
    }

    /** Default timeout for event processing is 60 seconds （イベント処理のタイムアウトは既定で 60 秒。） */
    Timeout defaultTimeout = Timeout.TIMEOUT_60_SECONDS;
}
