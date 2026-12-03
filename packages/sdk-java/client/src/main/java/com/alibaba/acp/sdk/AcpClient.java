package com.alibaba.acp.sdk;

import java.io.IOException;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;

import com.alibaba.acp.sdk.protocol.agent.response.InitializeResponse;
import com.alibaba.acp.sdk.protocol.client.request.InitializeRequest;
import com.alibaba.acp.sdk.protocol.client.request.InitializeRequest.InitializeRequestParams;
import com.alibaba.acp.sdk.protocol.client.request.LoadSessionRequest;
import com.alibaba.acp.sdk.protocol.client.request.LoadSessionRequest.LoadSessionRequestParams;
import com.alibaba.acp.sdk.protocol.client.request.NewSessionRequest;
import com.alibaba.acp.sdk.protocol.client.request.NewSessionRequest.NewSessionRequestParams;
import com.alibaba.acp.sdk.protocol.agent.response.LoadSessionResponse;
import com.alibaba.acp.sdk.protocol.agent.response.NewSessionResponse;
import com.alibaba.acp.sdk.protocol.domain.content.block.ContentBlock;
import com.alibaba.acp.sdk.session.Session;
import com.alibaba.acp.sdk.session.event.consumer.AgentEventConsumer;
import com.alibaba.acp.sdk.session.exception.SessionLoadException;
import com.alibaba.acp.sdk.session.exception.SessionNewException;
import com.alibaba.acp.sdk.transport.Transport;
import com.alibaba.acp.sdk.utils.AgentInitializeException;
import com.alibaba.acp.sdk.utils.TransportUtils;

import org.apache.commons.lang3.Validate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * ACP (Agent Client Protocol) Client Implementation
 * This class provides the main entry point for communicating with AI agents, responsible for initializing connections, managing sessions, and other
 * operations.
 *
 *
 * 日本語
 * ACP（Agent Client Protocol）クライアントの実装。
 * AI エージェントと通信するための窓口で、接続の初期化やセッションの管理を行う。
 *
 * 【補足】このファイルの役割: Java から ACP 対応エージェント（qwen --acp など）を子プロセス等の
 * {@link Transport} 越しに操作する SDK の入口。典型的な使い方は
 * 1. Transport（例: プロセスの stdin/stdout）を用意して new AcpClient(transport) → initialize ハンドシェイク
 * 2. newSession() / loadSession() で {@link Session} を得る
 * 3. Session#sendPrompt() でプロンプトを送り、AgentEventConsumer でストリーミングのイベントを受け取る
 * 4. close() でトランスポートを閉じる
 * 要求/応答は TransportUtils.inputWaitForOneLine() で「1 行の JSON-RPC 要求を送り、対応する 1 行の応答を待つ」形で同期的に行う。
 * @author SkyFire
 * @version 0.0.1
 */
public class AcpClient {
    private final Transport transport;
    private Session session;
    private static final Logger logger = LoggerFactory.getLogger(AcpClient.class);

    /**
     * Constructs a new ACP client instance
     * This constructor starts the transport layer and sends an initialization request to the agent side, completing the protocol handshake process.
     *
     *
     * 日本語
     * ACP クライアントを作成する。
     * 通信を開始し、エージェントに初期化要求を送ってプロトコルのハンドシェイクを完了する。
     * @param transport Transport instance for communication with the agent, cannot be null
     *
     * エージェントとの通信に使うトランスポート。null は指定できない
     * @throws AgentInitializeException Thrown when an error occurs during initialization
     *
     * 初期化に失敗した場合
     */
    public AcpClient(Transport transport) throws AgentInitializeException {
        this(transport, new InitializeRequestParams());
    }

    /**
     * Constructs a new ACP client instance
     * This constructor starts the transport layer and sends an initialization request to the agent side, completing the protocol handshake process.
     *
     *
     * 日本語
     * ACP クライアントを作成する。
     * 通信を開始し、エージェントに初期化要求を送ってプロトコルのハンドシェイクを完了する。
     * @param transport Transport instance for communication with the agent, cannot be null
     *
     * エージェントとの通信に使うトランスポート。null は指定できない
     * @param initializeRequestParams Initialization request parameters, including client capabilities and other information, cannot be null
     *
     * クライアントの対応機能などを含む初期化パラメーター。null は指定できない
     * @throws AgentInitializeException Thrown when an error occurs during initialization
     *
     * 初期化に失敗した場合
     */
    public AcpClient(Transport transport, InitializeRequestParams initializeRequestParams) throws AgentInitializeException {
        Validate.notNull(transport, "transport can't be null");
        this.transport = transport;

        try {
            transport.start();
        } catch (IOException e) {
            throw new AgentInitializeException("transport start error", e)
                    .addContextValue("initializeRequestParams", initializeRequestParams);
        }
        Validate.notNull(initializeRequestParams, "initializeRequestParams can't be null");

        InitializeResponse initializeResponse;
        try {
            InitializeRequest initializeRequest = new InitializeRequest(initializeRequestParams);
            logger.debug("start to initialize agent {}", initializeRequest);
            initializeResponse = TransportUtils.inputWaitForOneLine(transport, initializeRequest, InitializeResponse.class);
            logger.debug("initialize response: {}", initializeResponse);
        } catch (IOException | ExecutionException | InterruptedException | TimeoutException e) {
            throw new AgentInitializeException("agent transport error", e)
                    .addContextValue("initializeRequestParams", initializeRequestParams);
        }
        if (initializeResponse.getError() != null) {
            throw new AgentInitializeException("agent initialize error")
                    .addContextValue("initializeRequestParams", initializeRequestParams)
                    .addContextValue("initializeResponse", initializeResponse);
        }
    }

    // 【補足】簡易 API: 呼ぶたびに新しいセッションを作ってからプロンプトを送る（会話の文脈は引き継がれない）。
    // 同じセッションで続けて会話したい場合は newSession() で得た Session の sendPrompt() を直接使う。
    public void sendPrompt(List<ContentBlock> prompts, AgentEventConsumer agentEventConsumer) throws IOException, SessionNewException {
        newSession();
        session.sendPrompt(prompts, agentEventConsumer);
    }

    /**
     * Creates a new session
     * Sends a new session request to the agent and creates a Session instance based on the response.
     *
     *
     * 日本語
     * セッションを新規作成する。
     * エージェントにセッションの作成を要求し、応答を基に Session インスタンスを作成する。
     * @return Session object representing the newly created session
     *
     * 新しく作成したセッションを表す Session オブジェクト
     * @throws SessionNewException Thrown when an error occurs during session creation
     *
     * セッションの作成に失敗した場合
     */
    public Session newSession() throws SessionNewException {
        return newSession(new NewSessionRequestParams());
    }

    /**
     * Creates a new session
     * Sends a new session request to the agent and creates a Session instance based on the response.
     *
     *
     * 日本語
     * セッションを新規作成する。
     * エージェントにセッションの作成を要求し、応答を基に Session インスタンスを作成する。
     * @param newSessionRequestParams New session request parameters, including session configuration information
     *
     * セッションの設定などを含む作成要求のパラメーター
     * @return Session object representing the newly created session
     *
     * 新しく作成したセッションを表す Session オブジェクト
     * @throws SessionNewException Thrown when an error occurs during session creation
     *
     * セッションの作成に失敗した場合
     */
    public Session newSession(NewSessionRequestParams newSessionRequestParams) throws SessionNewException {
        Validate.notNull(newSessionRequestParams, "newSessionRequestParams can't be null");
        NewSessionRequest newSessionRequest = new NewSessionRequest(newSessionRequestParams);
        NewSessionResponse newSessionResponse;
        try {
            logger.debug("start to new session {}", newSessionRequest);
            newSessionResponse = TransportUtils.inputWaitForOneLine(transport, newSessionRequest, NewSessionResponse.class);
        } catch (IOException | ExecutionException | InterruptedException | TimeoutException e) {
            throw new SessionNewException("transport inputWaitForOneLine error", e)
                    .addContextValue("newSessionRequestParams", newSessionRequestParams)
                    .addContextValue("newSessionRequest", newSessionRequest);
        }
        logger.debug("new session response: {}", newSessionResponse);
        if (newSessionResponse.getError() != null) {
            throw new SessionNewException("new session error")
                    .addContextValue("newSessionRequest", newSessionRequest)
                    .addContextValue("newSessionRequestParams", newSessionRequestParams)
                    .addContextValue("newSessionResponse", newSessionResponse);
        }

        // 【補足】エージェントが払い出したセッション ID と、作成時の cwd・MCP サーバー設定を Session に持たせる
        // （LoadSessionRequestParams を流用しているのは、後で同じセッションを再読み込みできる情報をまとめて保持するため【推測】）。
        session = new Session(transport, new LoadSessionRequestParams()
                .setSessionId(newSessionResponse.getResult().getSessionId())
                .setCwd(newSessionRequestParams.getCwd())
                .setMcpServers(newSessionRequestParams.getMcpServers())
        );
        return session;
    }

    /**
     * Loads an existing session
     * Sends a load session request to the agent and creates a Session instance representing the session.
     *
     *
     * 日本語
     * 既存のセッションを読み込む。
     * セッションの読み込みをエージェントに要求し、そのセッションを表す Session インスタンスを作成する。
     * @param loadSessionRequestParams Load session request parameters, including session identifier and other information
     *
     * セッション ID などを含む読み込み要求のパラメーター
     * @return Session object representing the loaded session
     *
     * 読み込んだセッションを表す Session オブジェクト
     * @throws SessionLoadException Thrown when an error occurs during session loading
     *
     * セッションの読み込みに失敗した場合
     */
    public Session loadSession(LoadSessionRequestParams loadSessionRequestParams)
            throws SessionLoadException {
        LoadSessionRequest loadSessionRequest = new LoadSessionRequest(loadSessionRequestParams);
        logger.debug("start to load session {}", loadSessionRequest);
        LoadSessionResponse loadSessionResponse;
        try {
            loadSessionResponse = TransportUtils.inputWaitForOneLine(transport, loadSessionRequest, LoadSessionResponse.class);
        } catch (IOException | ExecutionException | InterruptedException | TimeoutException e) {
            throw new SessionLoadException("transport inputWaitForOneLine error", e)
                    .addContextValue("loadSessionRequestParams", loadSessionRequestParams)
                    .addContextValue("loadSessionRequest", loadSessionRequest);
        }
        logger.debug("loadSessionResponse: {}", loadSessionResponse);
        // 【注意: 実装との差異】Javadoc ではセッション読み込み失敗時に SessionLoadException を投げるとあるが、
        // newSession() と違い loadSessionResponse.getError() を確認していないため、エージェントがエラー応答を
        // 返しても例外にならず Session が作られる（例外になるのは通信エラー時のみ）。
        session = new Session(transport, loadSessionRequestParams);
        return session;
    }

    // 【補足】トランスポート（エージェントとの接続や子プロセス）を閉じる。使い終わったら必ず呼ぶ。
    public void close() throws IOException {
        if (transport != null) {
            transport.close();
        }
        //ThreadPoolConfig.shutdown();
        // （コメントアウトされたコード: 共有スレッドプール ThreadPoolConfig の停止処理。現在は実行されない）
    }
}
