package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.agent.request.terminal.CreateTerminalRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.KillTerminalCommandRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.ReleaseTerminalRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.TerminalOutputRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.WaitForTerminalExitRequest;
import com.alibaba.acp.sdk.protocol.client.response.terminal.CreateTerminalResponse.CreateTerminalResponseResult;
import com.alibaba.acp.sdk.protocol.client.response.terminal.KillTerminalCommandResponse.KillTerminalCommandResponseResult;
import com.alibaba.acp.sdk.protocol.client.response.terminal.ReleaseTerminalResponse.ReleaseTerminalResponseResult;
import com.alibaba.acp.sdk.protocol.client.response.terminal.TerminalOutputResponse.TerminalOutputResponseResult;
import com.alibaba.acp.sdk.protocol.client.response.terminal.WaitForTerminalExitResponse.WaitForTerminalExitResponseResult;
import com.alibaba.acp.sdk.session.event.consumer.exception.EventConsumeException;
import com.alibaba.acp.sdk.utils.Timeout;

/**
 * Terminal Event Consumer Interface
 *
 * This interface defines methods for handling terminal-related events received from the AI agent,
 * such as creating terminals, waiting for terminal exit, releasing terminals, handling terminal output, and killing terminal commands.
 *
 *
 * 日本語
 * 端末操作のイベントを受け取るインターフェース。
 *
 * 端末の作成、終了待ち、解放、出力の取得、実行中のコマンドの強制終了など、AI エージェントからの要求を扱う。
 * @author SkyFire
 * @version 0.0.1
 */
public interface TerminalEventConsumer {
    /**
     * Handles create terminal requests from the agent
     *
     *
     * 日本語
     * エージェントからの端末の作成要求を処理する。
     * @param request Create terminal request from the agent
     *
     * エージェントからの端末の作成要求
     * @return Result of creating the terminal
     *
     * 端末の作成の結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    CreateTerminalResponseResult onCreateTerminalRequest(CreateTerminalRequest request) throws EventConsumeException;

    /**
     * Handles wait for terminal exit requests from the agent
     *
     *
     * 日本語
     * エージェントからの端末の終了待ち要求を処理する。
     * @param request Wait for terminal exit request from the agent
     *
     * エージェントからの端末の終了待ち要求
     * @return Result of waiting for terminal exit
     *
     * 端末の終了待ちの結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    WaitForTerminalExitResponseResult onWaitForTerminalExitRequest(WaitForTerminalExitRequest request) throws EventConsumeException;

    /**
     * Handles release terminal requests from the agent
     *
     *
     * 日本語
     * エージェントからの端末の解放要求を処理する。
     * @param request Release terminal request from the agent
     *
     * エージェントからの端末の解放要求
     * @return Result of releasing the terminal
     *
     * 端末の解放の結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    ReleaseTerminalResponseResult onReleaseTerminalRequest(ReleaseTerminalRequest request) throws EventConsumeException;

    /**
     * Handles terminal output requests from the agent
     *
     *
     * 日本語
     * エージェントからの端末の出力取得要求を処理する。
     * @param request Terminal output request from the agent
     *
     * エージェントからの端末の出力取得要求
     * @return Result of processing terminal output
     *
     * 端末の出力取得の結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    TerminalOutputResponseResult onTerminalOutput(TerminalOutputRequest request) throws EventConsumeException;

    /**
     * Handles kill terminal command requests from the agent
     *
     *
     * 日本語
     * エージェントからの端末で実行中のコマンドの強制終了要求を処理する。
     * @param request Kill terminal command request from the agent
     *
     * エージェントからの端末で実行中のコマンドの強制終了要求
     * @return Result of killing the terminal command
     *
     * 端末で実行中のコマンドの強制終了の結果
     * @throws EventConsumeException Thrown when an error occurs during event processing
     *
     * イベントの処理中にエラーが発生した場合
     */
    KillTerminalCommandResponseResult onKillTerminalCommandRequest(KillTerminalCommandRequest request) throws EventConsumeException;

    /**
     * Gets timeout for create terminal request processing
     *
     *
     * 日本語
     * 端末の作成要求を処理する際のタイムアウトを取得する。
     * @param createTerminalRequest Create terminal request
     *
     * 端末の作成要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onCreateTerminalRequestTimeout(CreateTerminalRequest createTerminalRequest);

    /**
     * Gets timeout for wait for terminal exit request processing
     *
     *
     * 日本語
     * 端末の終了待ち要求を処理する際のタイムアウトを取得する。
     * @param waitForTerminalExitRequest Wait for terminal exit request
     *
     * 端末の終了待ち要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onWaitForTerminalExitRequestTimeout(WaitForTerminalExitRequest waitForTerminalExitRequest);

    /**
     * Gets timeout for release terminal request processing
     *
     *
     * 日本語
     * 端末の解放要求を処理する際のタイムアウトを取得する。
     * @param releaseTerminalRequest Release terminal request
     *
     * 端末の解放要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onReleaseTerminalRequestTimeout(ReleaseTerminalRequest releaseTerminalRequest);

    /**
     * Gets timeout for terminal output request processing
     *
     *
     * 日本語
     * 端末の出力取得要求を処理する際のタイムアウトを取得する。
     * @param terminalOutputRequest Terminal output request
     *
     * 端末の出力取得要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onTerminalOutputRequestTimeout(TerminalOutputRequest terminalOutputRequest);

    /**
     * Gets timeout for kill terminal command request processing
     *
     *
     * 日本語
     * 端末で実行中のコマンドの強制終了要求を処理する際のタイムアウトを取得する。
     * @param killTerminalCommandRequest Kill terminal command request
     *
     * 端末で実行中のコマンドの強制終了要求
     * @return Timeout for processing the request
     *
     * 要求の処理に設定するタイムアウト
     */
    Timeout onKillTerminalCommandRequestTimeout(KillTerminalCommandRequest killTerminalCommandRequest);
}
