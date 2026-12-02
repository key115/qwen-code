package com.alibaba.acp.sdk.session;

import java.io.IOException;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import java.util.function.Function;

import com.alibaba.acp.sdk.protocol.agent.notification.SessionNotification;
import com.alibaba.acp.sdk.protocol.agent.request.ReadTextFileRequest;
import com.alibaba.acp.sdk.protocol.agent.request.RequestPermissionRequest;
import com.alibaba.acp.sdk.protocol.agent.request.WriteTextFileRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.CreateTerminalRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.KillTerminalCommandRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.ReleaseTerminalRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.TerminalOutputRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.WaitForTerminalExitRequest;
import com.alibaba.acp.sdk.protocol.agent.response.PromptResponse;
import com.alibaba.acp.sdk.protocol.client.notification.CancelNotification;
import com.alibaba.acp.sdk.protocol.client.request.LoadSessionRequest.LoadSessionRequestParams;
import com.alibaba.acp.sdk.protocol.client.request.PromptRequest;
import com.alibaba.acp.sdk.protocol.client.request.PromptRequest.PromptRequestParams;
import com.alibaba.acp.sdk.protocol.domain.content.block.ContentBlock;
import com.alibaba.acp.sdk.protocol.domain.session.update.AgentMessageChunkSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.AvailableCommandsUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.CurrentModeUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.PlanSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.SessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.jsonrpc.Error;
import com.alibaba.acp.sdk.protocol.jsonrpc.Message;
import com.alibaba.acp.sdk.protocol.jsonrpc.MethodMessage;
import com.alibaba.acp.sdk.protocol.jsonrpc.Request;
import com.alibaba.acp.sdk.protocol.jsonrpc.Response;
import com.alibaba.acp.sdk.session.event.consumer.AgentEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.ContentEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.FileEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.PermissionEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.PromptEndEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.TerminalEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.exception.EventConsumeException;
import com.alibaba.acp.sdk.transport.Transport;
import com.alibaba.acp.sdk.utils.MyConcurrentUtils;
import com.alibaba.acp.sdk.utils.Timeout;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;

import org.apache.commons.lang3.Validate;
import org.apache.commons.lang3.exception.ContextedRuntimeException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import static com.alibaba.acp.sdk.protocol.jsonrpc.Error.ErrorCode.INTERNAL_ERROR;
import static com.alibaba.acp.sdk.utils.MyConcurrentUtils.runAndWait;

/**
 * Represents a session connection with an AI agent
 * This class encapsulates all functionality for interacting with the agent, including sending prompts, handling various events and responses, etc.
 *
 *
 * 日本語
 * AI エージェントとのセッション接続。
 * プロンプトの送信、イベントの処理、応答の受け取りなど、エージェントとのやり取りを担う。
 * @author SkyFire
 * @version 0.0.1
 */
public class Session {
    private final Transport transport;
    private final LoadSessionRequestParams loadSessionRequestParams;
    private static final Logger logger = LoggerFactory.getLogger(Session.class);

    /**
     * Constructs a new session instance
     *
     *
     * 日本語
     * セッションを作成する。
     * @param transport Transport instance for communication with the agent, cannot be null
     *
     * エージェントとの通信に使うトランスポート。null は指定できない
     * @param loadSessionRequestParams Load session request parameters, including session identifier and other information, cannot be null
     *
     * セッション ID などを含む読み込み要求のパラメーター。null は指定できない
     */
    public Session(Transport transport, LoadSessionRequestParams loadSessionRequestParams) {
        Validate.notNull(transport, "transport can't be null");
        this.transport = transport;
        Validate.notNull(loadSessionRequestParams, "loadSessionRequestParams can't be null");
        this.loadSessionRequestParams = loadSessionRequestParams;
    }

    /**
     * Cancels the currently ongoing operation
     * Sends a cancellation notification to the agent, requesting termination of the currently executing task.
     *
     *
     * 日本語
     * 現在の操作をキャンセルする。
     * エージェントにキャンセル通知を送り、実行中のタスクの終了を要求する。
     * @throws IOException Thrown when an IO error occurs while sending the cancellation notification
     *
     * キャンセル通知の送信中に入出力エラーが発生した場合
     */
    public void cancel() throws IOException {
        CancelNotification cancelNotification = new CancelNotification();
        String message = cancelNotification.toString();
        logger.debug("send_cancelNotification to agent {}", message);
        transport.inputNoWaitResponse(message);
    }

    /**
     * Sends a prompt message to the agent and handles the response
     * This method sends a prompt to the agent and handles various responses and events from the agent, including content updates, terminal operations, permission requests, etc.
     *
     *
     * 日本語
     * エージェントにプロンプトを送り、応答を処理する。
     * コンテンツの更新、端末操作、権限の確認要求など、送信したプロンプトに対してエージェントが返す応答とイベントを処理する。
     * @param prompts List of prompt content blocks, cannot be empty
     *
     * プロンプトのコンテンツブロックの一覧。空にできない
     * @param agentEventConsumer Consumer for handling agent events, cannot be null
     *
     * エージェントのイベントを処理するハンドラー。null は指定できない
     * @throws IOException Thrown when an IO error occurs while sending the prompt or receiving the response
     *
     * プロンプトの送信時または応答の受信時に入出力エラーが発生した場合
     */
    public void sendPrompt(List<ContentBlock> prompts, AgentEventConsumer agentEventConsumer) throws IOException {
        Validate.notEmpty(prompts, "prompts can't be empty");
        PromptRequest promptRequest = new PromptRequest(new PromptRequestParams(loadSessionRequestParams.getSessionId(), prompts));

        Validate.notNull(agentEventConsumer, "agentEventConsumer can't be null");
        ContentEventConsumer contentEventConsumer = agentEventConsumer.getContentEventConsumer();
        PromptEndEventConsumer promptEndEventConsumer = agentEventConsumer.getPromptEndEventConsumer();
        TerminalEventConsumer terminalEventConsumer = agentEventConsumer.getTerminalEventConsumer();
        PermissionEventConsumer permissionEventConsumer = agentEventConsumer.getPermissionEventConsumer();
        FileEventConsumer fileEventConsumer = agentEventConsumer.getFileEventConsumer();

        String requestMessage = promptRequest.toString();
        logger.debug("send_prompt to agent: {}", requestMessage);
        transport.inputWaitForMultiLine(requestMessage, (String line) -> {
            logger.debug("received_message from agent: {}", line);
            if (line == null) {
                return true;
            }
            Message message = this.toMessage(line);
            if (message instanceof PromptResponse) {
                logger.debug("rcv prompt_turn_end for prompt {}", prompts);
                if (promptEndEventConsumer != null) {
                    processNoWaitResponse(promptEndEventConsumer::onPromptEnd, promptEndEventConsumer::onPromptEndTimeout,
                            ((PromptResponse) message).getResult());
                }
                return true;
            } else if (message instanceof SessionNotification) {
                if (contentEventConsumer != null) {
                    processSessionUpdate(contentEventConsumer, ((SessionNotification) message).getParams().getUpdate());
                }
                return false;
            } else if (message instanceof RequestPermissionRequest) {
                if (permissionEventConsumer != null) {
                    processRequest(permissionEventConsumer::onRequestPermissionRequest, permissionEventConsumer::onRequestPermissionRequestTimeout,
                            (RequestPermissionRequest) message);
                }
                return false;
            } else if (message instanceof ReadTextFileRequest) {
                if (fileEventConsumer != null) {
                    processRequest(fileEventConsumer::onReadTextFileRequest, fileEventConsumer::onReadTextFileRequestTimeout,
                            (ReadTextFileRequest) message);
                }
                return false;
            } else if (message instanceof WriteTextFileRequest) {
                if (fileEventConsumer != null) {
                    processRequest(fileEventConsumer::onWriteTextFileRequest, fileEventConsumer::onWriteTextFileRequestTimeout,
                            (WriteTextFileRequest) message);
                }
                return false;
            } else if (message instanceof CreateTerminalRequest) {
                if (terminalEventConsumer != null) {
                    processRequest(terminalEventConsumer::onCreateTerminalRequest, terminalEventConsumer::onCreateTerminalRequestTimeout,
                            (CreateTerminalRequest) message);
                }
                return false;
            } else if (message instanceof ReleaseTerminalRequest) {
                if (terminalEventConsumer != null) {
                    processRequest(terminalEventConsumer::onReleaseTerminalRequest, terminalEventConsumer::onReleaseTerminalRequestTimeout,
                            (ReleaseTerminalRequest) message);
                }
                return false;
            } else if (message instanceof WaitForTerminalExitRequest) {
                if (terminalEventConsumer != null) {
                    processRequest(terminalEventConsumer::onWaitForTerminalExitRequest, terminalEventConsumer::onWaitForTerminalExitRequestTimeout,
                            (WaitForTerminalExitRequest) message);
                }
                return false;
            } else if (message instanceof TerminalOutputRequest) {
                if (terminalEventConsumer != null) {
                    processRequest(terminalEventConsumer::onTerminalOutput, terminalEventConsumer::onTerminalOutputRequestTimeout,
                            (TerminalOutputRequest) message);
                }
                return false;
            } else if (message instanceof KillTerminalCommandRequest) {
                if (terminalEventConsumer != null) {
                    processRequest(terminalEventConsumer::onKillTerminalCommandRequest, terminalEventConsumer::onKillTerminalCommandRequestTimeout,
                            (KillTerminalCommandRequest) message);
                }
                return false;
            } else {
                logger.warn("Unknown message, will end prompt turn. {}", line);
                return false;
            }
        });
    }

    /**
     * Parses a string into the corresponding message object
     * <br/>
     * Determines the message type based on the fields in the JSON content and converts it to the corresponding object.
     *
     *
     * 日本語
     * 文字列を解析し、対応するメッセージオブジェクトに変換する。
     * JSON のフィールドからメッセージの種類を判定し、対応するオブジェクトに変換する。
     * @param line String containing JSON-formatted message
     *
     * JSON 形式のメッセージを含む文字列
     * @return Parsed message object
     *
     * 解析したメッセージのオブジェクト
     */
    private Message toMessage(String line) {
        JSONObject jsonObject = JSON.parseObject(line);
        if (jsonObject.containsKey("method")) {
            return jsonObject.toJavaObject(MethodMessage.class);
        } else if (jsonObject.containsKey("result") || jsonObject.containsKey("error")) {
            JSONObject result = jsonObject.getJSONObject("result");
            if (result != null && result.containsKey("stopReason")) {
                return jsonObject.toJavaObject(PromptResponse.class);
            } else {
                return jsonObject.toJavaObject(Response.class);
            }
        } else {
            return jsonObject.toJavaObject(Message.class);
        }
    }

    /**
     * Processes session update events
     * <br/>
     * Calls the corresponding content event handler based on different session update types.
     *
     *
     * 日本語
     * セッションの更新イベントを処理する。
     * 更新の種類に対応するコンテンツイベントのハンドラーを呼び出す。
     * @param contentEventConsumer Content event consumer
     *
     * コンテンツイベントのハンドラー
     * @param sessionUpdate Session update object
     *
     * セッションの更新を表すオブジェクト
     */
    private void processSessionUpdate(ContentEventConsumer contentEventConsumer, SessionUpdate sessionUpdate) {
        if (contentEventConsumer == null) {
            return;
        }
        if (sessionUpdate instanceof AgentMessageChunkSessionUpdate) {
            processNoWaitResponse(contentEventConsumer::onAgentMessageChunkSessionUpdate,
                    contentEventConsumer::onAgentMessageChunkSessionUpdateTimeout, (AgentMessageChunkSessionUpdate) sessionUpdate);
        } else if (sessionUpdate instanceof ToolCallUpdateSessionUpdate) {
            processNoWaitResponse(contentEventConsumer::onToolCallUpdateSessionUpdate, contentEventConsumer::onToolCallUpdateSessionUpdateTimeout,
                    (ToolCallUpdateSessionUpdate) sessionUpdate);
        } else if (sessionUpdate instanceof ToolCallSessionUpdate) {
            processNoWaitResponse(contentEventConsumer::onToolCallSessionUpdate, contentEventConsumer::onToolCallSessionUpdateTimeout,
                    (ToolCallSessionUpdate) sessionUpdate);
        } else if (sessionUpdate instanceof AvailableCommandsUpdateSessionUpdate) {
            processNoWaitResponse(contentEventConsumer::onAvailableCommandsUpdateSessionUpdate,
                    contentEventConsumer::onAvailableCommandsUpdateSessionUpdateTimeout,
                    (AvailableCommandsUpdateSessionUpdate) sessionUpdate);
        } else if (sessionUpdate instanceof CurrentModeUpdateSessionUpdate) {
            processNoWaitResponse(contentEventConsumer::onCurrentModeUpdateSessionUpdate,
                    contentEventConsumer::onCurrentModeUpdateSessionUpdateTimeout,
                    (CurrentModeUpdateSessionUpdate) sessionUpdate);
        } else if (sessionUpdate instanceof PlanSessionUpdate) {
            processNoWaitResponse(contentEventConsumer::onPlanSessionUpdate, contentEventConsumer::onPlanSessionUpdateTimeout,
                    (PlanSessionUpdate) sessionUpdate);
        }
    }

    /**
     * Processes event consumption without waiting for a response
     * <br/>
     * Executes event consumption logic within the specified timeout period.
     *
     *
     * 日本語
     * 応答を必要としないイベントを処理する。
     * 指定のタイムアウト内でイベントのハンドラーを実行する。
     * @param consumer Event consumer
     *
     * イベントのハンドラー
     * @param timeoutFunction Timeout function
     *
     * タイムアウトを返す関数
     * @param notification Notification object
     *
     * 通知オブジェクト
     * @param <N> Notification type
     *
     * 通知の型
     */
    private <N> void processNoWaitResponse(Consumer<N> consumer, Function<N, Timeout> timeoutFunction, N notification) {
        runAndWait(() -> consumer.accept(notification), Optional.ofNullable(timeoutFunction)
                .map(tf -> tf.apply(notification))
                .orElse(defaultEventConsumeTimeout));
    }

    /**
     * Processes requests that require a response
     * <br/>
     * Executes request processing logic and sends a response to the agent upon completion.
     *
     *
     * 日本語
     * 応答が必要な要求を処理する。
     * 要求の処理が完了したらエージェントに応答を送る。
     * @param requestProcessor Request processor
     *
     * 要求を処理する関数
     * @param timeoutFunction Timeout function
     *
     * タイムアウトを返す関数
     * @param request Request object
     *
     * 要求オブジェクト
     * @param <R> Request type
     *
     * 要求の型
     * @param <L> Response payload type
     *
     * 応答のペイロードの型
     */
    private <R extends Request<?>, L> void processRequest(Function<R, L> requestProcessor, Function<R, Timeout> timeoutFunction, R request) {
        Response<L> response = new Response<>();
        response.setId(request.getId());
        try {
            L result = MyConcurrentUtils.runAndWait(
                    () -> requestProcessor.apply(request),
                    Optional.ofNullable(timeoutFunction)
                            .map(tf -> tf.apply(request))
                            .orElse(defaultEventConsumeTimeout));
            response.setResult(result);
        } catch (EventConsumeException eventConsumeException) {
            response.setError(eventConsumeException.getError());
        } catch (ExecutionException e) {
            if (e.getCause() instanceof EventConsumeException) {
                response.setError(((EventConsumeException) e.getCause()).getError());
            } else {
                response.setError(new Error(INTERNAL_ERROR.getCode(), INTERNAL_ERROR.getDescription(), e.getMessage()));
            }
        } catch (InterruptedException | TimeoutException e) {
            response.setError(new Error(INTERNAL_ERROR.getCode(), INTERNAL_ERROR.getDescription(), e.getMessage()));
        }
        try {
            String message = response.toString();
            logger.debug("send_response to agent: {}", message);
            transport.inputNoWaitResponse(message);
        } catch (Exception e) {
            throw new ContextedRuntimeException("Failed to send response by transport ", e)
                    .addContextValue("transport", transport)
                    .addContextValue("request", request)
                    .addContextValue("response", response);
        }
    }

    /** Default event consumption timeout is 60 seconds （イベント処理のタイムアウトは既定で 60 秒。） */
    Timeout defaultEventConsumeTimeout = Timeout.TIMEOUT_60_SECONDS;
}
