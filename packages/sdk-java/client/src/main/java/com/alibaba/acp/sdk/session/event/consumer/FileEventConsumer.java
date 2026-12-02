package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.agent.request.ReadTextFileRequest;
import com.alibaba.acp.sdk.protocol.agent.request.WriteTextFileRequest;
import com.alibaba.acp.sdk.protocol.client.response.ReadTextFileResponse.ReadTextFileResponseResult;
import com.alibaba.acp.sdk.protocol.client.response.WriteTextFileResponse.WriteTextFileResponseResult;
import com.alibaba.acp.sdk.session.event.consumer.exception.EventConsumeException;
import com.alibaba.acp.sdk.utils.Timeout;

/**
 * File Event Consumer Interface
 *
 * This interface defines methods for handling file-related events received from the AI agent,
 * such as reading and writing text files.
 *
 *
 * 日本語
 * ファイル操作のイベントを受け取るインターフェース。
 *
 * AI エージェントからのテキストファイルの読み取り要求と書き込み要求を扱う。
 * @author SkyFire
 * @version 0.0.1
 */
public interface FileEventConsumer {
    /**
     * Handles read text file requests from the agent
     *
     *
     * 日本語
     * エージェントからのテキストファイルの読み取り要求を処理する。
     * @param request Read text file request from the agent
     *
     * エージェントからのテキストファイルの読み取り要求
     * @return Result of reading the file
     *
     * テキストファイルの読み取りの結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    ReadTextFileResponseResult onReadTextFileRequest(ReadTextFileRequest request) throws EventConsumeException;

    /**
     * Handles write text file requests from the agent
     *
     *
     * 日本語
     * エージェントからのテキストファイルの書き込み要求を処理する。
     * @param request Write text file request from the agent
     *
     * エージェントからのテキストファイルの書き込み要求
     * @return Result of writing the file
     *
     * テキストファイルの書き込みの結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    WriteTextFileResponseResult onWriteTextFileRequest(WriteTextFileRequest request) throws EventConsumeException;

    /**
     * Gets timeout for read text file request processing
     *
     *
     * 日本語
     * テキストファイルの読み取り要求を処理する際のタイムアウトを取得する。
     * @param message Read text file request message
     *
     * テキストファイルの読み取り要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onReadTextFileRequestTimeout(ReadTextFileRequest message);

    /**
     * Gets timeout for write text file request processing
     *
     *
     * 日本語
     * テキストファイルの書き込み要求を処理する際のタイムアウトを取得する。
     * @param message Write text file request message
     *
     * テキストファイルの書き込み要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onWriteTextFileRequestTimeout(WriteTextFileRequest message);
}
