package com.alibaba.qwen.code.cli.session;

import java.util.Locale;
import java.util.Optional;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONReader.Feature;
import com.alibaba.fastjson2.TypeReference;
import com.alibaba.qwen.code.cli.protocol.data.Capabilities;
import com.alibaba.qwen.code.cli.protocol.data.PermissionMode;
import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKSystemMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKUserMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKPartialAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInterruptRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlSetModelRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlSetPermissionModeRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventConsumers;
import com.alibaba.qwen.code.cli.session.exception.SessionControlException;
import com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Manages a session with the Qwen Code CLI, handling communication, sending prompts, and processing responses.
 *
 *
 * 日本語
 * Qwen Code CLI とのセッションを管理し、通信、プロンプトの送信、応答の処理を行う。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class Session {
    private static final Logger log = LoggerFactory.getLogger(Session.class);
    private final Transport transport;
    private CLIControlInitializeResponse lastCliControlInitializeResponse;
    private SDKSystemMessage lastSdkSystemMessage;
    private final Timeout defaultEventTimeout = Timeout.TIMEOUT_60_SECONDS;

    /**
     * Checks if the session is configured for streaming.
     *
     *
     * 日本語
     * セッションでストリーミングが有効かどうかを確認する。
     * @return true if streaming is enabled, false otherwise
     *
     * ストリーミングが有効な場合は true、それ以外は false
     */
    public boolean isStreaming() {
        return Optional.ofNullable(transport)
                .map(Transport::getTransportOptions)
                .map(TransportOptions::getIncludePartialMessages)
                .orElse(false);
    }

    /**
     * Constructs a new session with the specified transport.
     *
     *
     * 日本語
     * 指定のトランスポートでセッションを作成する。
     * @param transport The transport layer to use for communication
     *
     * 通信に使用するトランスポート
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the transport is not available
     *
     * トランスポートを利用できない場合
     */
    public Session(Transport transport) throws SessionControlException {
        if (transport == null || !transport.isAvailable()) {
            throw new SessionControlException("Transport is not available");
        }
        this.transport = transport;
        start();
    }

    /**
     * Starts the session by initializing communication with the CLI.
     *
     *
     * 日本語
     * CLI との通信を初期化してセッションを開始する。
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if initialization fails
     *
     * 初期化に失敗した場合
     */
    public void start() throws SessionControlException {
        try {
            if (!transport.isAvailable()) {
                transport.start();
            }
            String response = transport.inputWaitForOneLine(CLIControlRequest.create(new CLIControlInitializeRequest()).toString());
            CLIControlResponse<CLIControlInitializeResponse> cliControlResponse = JSON.parseObject(response,
                    new TypeReference<CLIControlResponse<CLIControlInitializeResponse>>() {});
            this.lastCliControlInitializeResponse = cliControlResponse.getResponse().getResponse();
        } catch (Exception e) {
            throw new SessionControlException("Failed to initialize the session", e);
        }
    }

    /**
     * Closes the session and releases resources.
     *
     *
     * 日本語
     * セッションを閉じ、リソースを解放する。
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if closing fails
     *
     * 終了処理に失敗した場合
     */
    public void close() throws SessionControlException {
        try {
            transport.close();
        } catch (Exception e) {
            throw new SessionControlException("Failed to close the session", e);
        }
    }

    /**
     * Interrupts the current operation in the CLI.
     *
     *
     * 日本語
     * CLI で実行中の操作に割り込む。
     * @return An optional boolean indicating success of the interrupt operation
     *
     * 割り込みに成功したかを示す真偽値。値を持たない場合もある
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     *
     * 操作に失敗した場合
     */
    public Optional<Boolean> interrupt() throws SessionControlException {
        checkAvailable();
        return processControlRequest(new CLIControlRequest<CLIControlInterruptRequest>().setRequest(new CLIControlInterruptRequest()).toString());
    }

    /**
     * Sets the model to be used in the session.
     *
     *
     * 日本語
     * セッションで使用するモデルを設定する。
     * @param modelName The name of the model to use
     *
     * 使用するモデルの名前
     * @return An optional boolean indicating success of the operation
     *
     * 操作が成功したかを示す真偽値。値を持たない場合もある
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     *
     * 操作に失敗した場合
     */
    public Optional<Boolean> setModel(String modelName) throws SessionControlException {
        checkAvailable();
        CLIControlSetModelRequest cliControlSetModelRequest = new CLIControlSetModelRequest();
        cliControlSetModelRequest.setModel(modelName);
        return processControlRequest(new CLIControlRequest<CLIControlSetModelRequest>().setRequest(cliControlSetModelRequest).toString());
    }

    /**
     * Sets the permission mode for the session.
     *
     *
     * 日本語
     * セッションの権限モードを設定する。
     * @param permissionMode The permission mode to use
     *
     * 使用する権限モード
     * @return An optional boolean indicating success of the operation
     *
     * 操作が成功したかを示す真偽値。値を持たない場合もある
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     *
     * 操作に失敗した場合
     */
    public Optional<Boolean> setPermissionMode(PermissionMode permissionMode) throws SessionControlException {
        checkAvailable();
        CLIControlSetPermissionModeRequest cliControlSetPermissionModeRequest = new CLIControlSetPermissionModeRequest();
        cliControlSetPermissionModeRequest.setMode(permissionMode.getValue());
        return processControlRequest(
                new CLIControlRequest<CLIControlSetPermissionModeRequest>().setRequest(cliControlSetPermissionModeRequest).toString());
    }

    private Optional<Boolean> processControlRequest(String request) throws SessionControlException {
        try {
            if (transport.isReading()) {
                transport.inputNoWaitResponse(request);
                return Optional.empty();
            } else {
                String response = transport.inputWaitForOneLine(request);
                CLIControlResponse<?> cliControlResponse = JSON.parseObject(response, new TypeReference<CLIControlResponse<?>>() {});
                return Optional.of("success".equals(cliControlResponse.getResponse().getSubtype()));
            }
        } catch (Exception e) {
            throw new SessionControlException("Failed to set model", e);
        }
    }

    /**
     * Continues the current session.
     *
     *
     * 日本語
     * 現在のセッションを継続する。
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     *
     * 操作に失敗した場合
     */
    public void continueSession() throws SessionControlException {
        resumeSession(getSessionId());
    }

    /**
     * Resumes a session with the specified ID.
     *
     *
     * 日本語
     * 指定の ID のセッションを再開する。
     * @param sessionId The ID of the session to resume
     *
     * 再開するセッションの ID
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     *
     * 操作に失敗した場合
     */
    public void resumeSession(String sessionId) throws SessionControlException {
        if (StringUtils.isNotBlank(sessionId)) {
            transport.getTransportOptions().setResumeSessionId(sessionId);
        }
        this.start();
    }

    /**
     * Sends a prompt to the CLI and processes the response.
     *
     *
     * 日本語
     * CLI にプロンプトを送り、応答を処理する。
     * @param prompt The prompt to send to the CLI
     *
     * CLI に送るプロンプト
     * @param sessionEventConsumers Consumers for handling different types of events
     *
     * 各種イベントを処理するハンドラー
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException if sending the prompt fails
     *
     * プロンプトの送信に失敗した場合
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if a control operation fails
     *
     * 制御操作が失敗した場合
     */
    public void sendPrompt(String prompt, SessionEventConsumers sessionEventConsumers) throws SessionSendPromptException, SessionControlException {
        checkAvailable();
        try {
            transport.inputWaitForMultiLine(new SDKUserMessage().setContent(prompt).toString(), (line) -> {
                JSONObject jsonObject = JSON.parseObject(line);
                String messageType = jsonObject.getString("type");
                if ("system".equals(messageType)) {
                    lastSdkSystemMessage = jsonObject.to(SDKSystemMessage.class);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onSystemMessage(this, lastSdkSystemMessage),
                            Optional.ofNullable(sessionEventConsumers.onSystemMessageTimeout(this, lastSdkSystemMessage))
                                    .orElse(defaultEventTimeout));
                    return false;
                } else if ("assistant".equals(messageType)) {
                    SDKAssistantMessage assistantMessage = jsonObject.to(SDKAssistantMessage.class);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onAssistantMessage(this, assistantMessage),
                            Optional.ofNullable(sessionEventConsumers.onAssistantMessageTimeout(this, assistantMessage)).orElse(defaultEventTimeout));
                    return false;
                } else if ("stream_event".equals(messageType)) {
                    SDKPartialAssistantMessage sdkPartialAssistantMessage = jsonObject.to(SDKPartialAssistantMessage.class);
                    MyConcurrentUtils.runAndWait(
                            () -> sessionEventConsumers.onPartialAssistantMessage(this, sdkPartialAssistantMessage),
                            Optional.ofNullable(sessionEventConsumers.onPartialAssistantMessageTimeout(this, sdkPartialAssistantMessage))
                                    .orElse(defaultEventTimeout));
                    return false;
                } else if ("user".equals(messageType)) {
                    SDKUserMessage sdkUserMessage = jsonObject.to(SDKUserMessage.class, Feature.FieldBased);
                    MyConcurrentUtils.runAndWait(
                            () -> sessionEventConsumers.onUserMessage(this, sdkUserMessage),
                            Optional.ofNullable(sessionEventConsumers.onUserMessageTimeout(this, sdkUserMessage)).orElse(defaultEventTimeout));
                    return false;
                } else if ("result".equals(messageType)) {
                    SDKResultMessage sdkResultMessage = jsonObject.to(SDKResultMessage.class);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onResultMessage(this, sdkResultMessage),
                            Optional.ofNullable(sessionEventConsumers.onResultMessageTimeout(this, sdkResultMessage)).orElse(defaultEventTimeout));
                    return true;
                } else if ("control_response".equals(messageType)) {
                    CLIControlResponse<? extends ControlResponsePayload> controlResponse = jsonObject.to(
                            new TypeReference<CLIControlResponse<? extends ControlResponsePayload>>() {});
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onControlResponse(this, controlResponse),
                            Optional.ofNullable(sessionEventConsumers.onControlResponseTimeout(this, controlResponse)).orElse(defaultEventTimeout));
                    if ("error".equals(getControlResponseSubtype(jsonObject))) {
                        log.warn("control_response error: {}", jsonObject.toJSONString());
                    }
                    return false;
                } else if ("control_request".equals(messageType)) {
                    String requestId = jsonObject.getString("request_id");
                    CLIControlResponse<? extends ControlResponsePayload> controlResponse = null;
                    Timeout controlRequestTimeout = defaultEventTimeout;
                    String error = null;
                    try {
                        CLIControlRequest<? extends ControlRequestPayload> controlRequest = jsonObject.to(
                                new TypeReference<CLIControlRequest<? extends ControlRequestPayload>>() {});
                        controlRequestTimeout = Optional.ofNullable(sessionEventConsumers.onControlRequestTimeout(this, controlRequest))
                                .orElse(defaultEventTimeout);
                        controlResponse = MyConcurrentUtils.runAndWait(
                                () -> sessionEventConsumers.onControlRequest(this, controlRequest), controlRequestTimeout);
                    } catch (Exception e) {
                        Throwable cause = e;
                        if (cause instanceof ExecutionException && cause.getCause() != null) {
                            cause = cause.getCause();
                            // MyConcurrentUtils adds one RuntimeException below ExecutionException.
                            // MyConcurrentUtils は、ExecutionException の直下に原因として RuntimeException を 1 段挟む。
                            if (cause.getClass() == RuntimeException.class && cause.getCause() != null) {
                                cause = cause.getCause();
                            }
                        }
                        error = e instanceof TimeoutException
                                ? "Control request handler timed out after " + controlRequestTimeout.getValue() + " "
                                        + controlRequestTimeout.getUnit().name().toLowerCase(Locale.ROOT)
                                : "Control request handler failed (" + cause.getClass().getSimpleName() + "); see SDK logs for details";
                        log.error(error, e);
                    }
                    if (error == null) {
                        if (controlResponse == null || controlResponse.getResponse() == null) {
                            error = "Control request handler returned no response";
                        } else {
                            CLIControlResponse.Response<? extends ControlResponsePayload> response = controlResponse.getResponse();
                            if (response.getRequestId() == null || !response.getRequestId().equals(requestId)) {
                                error = "Control request handler returned an uncorrelated response: expected request_id="
                                        + requestId + ", got " + response.getRequestId();
                            } else if ("success".equals(response.getSubtype()) && response.getResponse() == null) {
                                error = "Control request handler returned success without a response payload";
                            } else if (!"success".equals(response.getSubtype()) && !"error".equals(response.getSubtype())) {
                                error = "Control request handler returned an unknown response subtype; expected success or error";
                            }
                        }
                        if (error != null) {
                            log.error(error);
                        }
                    }
                    if (error != null) {
                        controlResponse = new CLIControlResponse<>();
                        controlResponse.createResponse()
                                .setRequestId(requestId)
                                .setSubtype("error")
                                .setError(error);
                    }
                    try {
                        transport.inputNoWaitResponse(controlResponse.toString());
                    } catch (Exception e) {
                        throw new RuntimeException("Failed to send control response", e);
                    }
                    return false;
                } else {
                    log.warn("unknown message type: {}", messageType);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onOtherMessage(this, line),
                            Optional.ofNullable(sessionEventConsumers.onOtherMessageTimeout(this, line)).orElse(defaultEventTimeout));
                    return false;
                }
            });
        } catch (Exception e) {
            throw new SessionSendPromptException("Failed to send prompt", e);
        }
    }

    /**
     * Gets the current session ID.
     *
     *
     * 日本語
     * 現在のセッション IDを取得する。
     * @return The session ID, or null if not available
     *
     * セッション ID。取得できない場合は null
     */
    public String getSessionId() {
        return Optional.ofNullable(lastSdkSystemMessage).map(SDKSystemMessage::getSessionId).orElse(null);
    }

    /**
     * Checks if the session is available for operations.
     *
     *
     * 日本語
     * セッションを操作できるかどうかを確認する。
     * @return true if the session is available, false otherwise
     *
     * セッションを利用できる場合は true、それ以外は false
     */
    public boolean isAvailable() {
        return transport.isAvailable();
    }

    /**
     * Gets the capabilities of the CLI.
     *
     *
     * 日本語
     * CLI の対応機能を取得する。
     * @return A Capabilities object representing the CLI's capabilities
     *
     * CLI の対応機能を表す Capabilities オブジェクト
     */
    public Capabilities getCapabilities() {
        return Optional.ofNullable(lastCliControlInitializeResponse).map(CLIControlInitializeResponse::getCapabilities).orElse(new Capabilities());
    }

    private String getControlResponseSubtype(JSONObject jsonObject) {
        JSONObject responseObject = jsonObject.getJSONObject("response");
        if (responseObject != null && responseObject.containsKey("subtype")) {
            return responseObject.getString("subtype");
        }
        return jsonObject.getString("subtype");
    }

    private void checkAvailable() throws SessionControlException {
        if (!isAvailable()) {
            throw new SessionControlException("Session is not available");
        }
    }
}
