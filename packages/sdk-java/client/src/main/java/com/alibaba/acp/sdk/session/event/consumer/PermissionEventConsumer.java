package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.agent.request.RequestPermissionRequest;
import com.alibaba.acp.sdk.protocol.client.response.RequestPermissionResponse.RequestPermissionResponseResult;
import com.alibaba.acp.sdk.session.event.consumer.exception.EventConsumeException;
import com.alibaba.acp.sdk.utils.Timeout;

/**
 * Permission Event Consumer Interface
 *
 * This interface defines methods for handling permission-related events received from the AI agent,
 * such as permission requests.
 *
 *
 * 日本語
 * 権限に関するイベントを受け取るインターフェース。
 *
 * AI エージェントから届く権限の確認要求などを扱うメソッドを定義する。
 * @author SkyFire
 * @version 0.0.1
 */
public interface PermissionEventConsumer {
    /**
     * Handles permission requests from the agent
     *
     *
     * 日本語
     * エージェントからの権限の確認要求を処理する。
     * @param request Permission request from the agent
     *
     * エージェントからの権限の確認要求
     * @return Result of processing the permission request
     *
     * 権限の確認の結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    RequestPermissionResponseResult onRequestPermissionRequest(RequestPermissionRequest request) throws EventConsumeException;

    /**
     * Gets timeout for permission request processing
     *
     *
     * 日本語
     * 権限の確認要求を処理する際のタイムアウトを取得する。
     * @param request Permission request
     *
     * 権限の確認要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onRequestPermissionRequestTimeout(RequestPermissionRequest request);
}
