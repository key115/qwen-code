package com.alibaba.qwen.code.cli.session.event.consumers;

import java.util.List;
import java.util.Optional;

import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolResultAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantUsage;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Allow;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior;
import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKSystemMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKUserMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKPartialAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.block.ContentBlock;
import com.alibaba.qwen.code.cli.protocol.message.assistant.event.ContentBlockDeltaEvent;
import com.alibaba.qwen.code.cli.protocol.message.assistant.event.StreamEvent;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlPermissionRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlPermissionResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.apache.commons.lang3.ObjectUtils;
import org.apache.commons.lang3.Validate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

// 【補足】このファイルの役割:
// SessionEventConsumers（CLI から届くメッセージ種別ごとのコールバック定義）の標準実装。
// Session.java のメッセージ受信処理が、受け取った JSON 行を型に変換したうえでこのクラスの
// onAssistantMessage / onPartialAssistantMessage / onControlRequest などを呼ぶ。
// このクラスはさらにアシスタント出力を「テキスト / 思考 / ツール呼び出し / ツール結果 / その他」に分解し、
// AssistantContentConsumers（既定は AssistantContentSimpleConsumers）へ渡す二段構成になっている。
// 各コールバックは MyConcurrentUtils.runAndWait で別スレッド実行され、タイムアウト付きで待たれる。

/**
 * Simple implementation of SessionEventConsumers that provides basic implementations for all methods.
 *
 *
 * 日本語
 * 全メソッドの基本的な動作を提供する SessionEventConsumers の実装。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class SessionEventSimpleConsumers implements SessionEventConsumers {
    /**
     * {@inheritDoc}
     *
     * 日本語
     * CLI からの system メッセージ（初期化情報など）を受け取る。この基本実装では何もしない。
     */
    @Override
    public void onSystemMessage(Session session, SDKSystemMessage systemMessage) {
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 1 ターンの最終結果（result メッセージ）を受け取る。この基本実装では何もしない。
     */
    @Override
    public void onResultMessage(Session session, SDKResultMessage resultMessage) {
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 完結したアシスタントメッセージを受け取り、使用量とコンテンツを AssistantContentConsumers に渡す。
     * 【補足】処理の流れ:
     * 1. コンテンツが空、またはハンドラー未設定なら何もしない。
     * 2. トークン使用量（usage）を onUsage で通知する。
     * 3. ストリーミング無効時のみ、各コンテンツブロックを consumeAssistantContent で種類別に配送する。
     *    ストリーミング有効時（includePartialMessages=true）は、同じ内容を onPartialAssistantMessage で
     *    差分として既に配送済みなので、二重通知を避けるためにここでは配送しない。
     */
    @Override
    public void onAssistantMessage(Session session, SDKAssistantMessage assistantMessage) {
        List<ContentBlock<?>> contentBlocks = assistantMessage.getMessage().getContent();
        if (assistantContentConsumers == null || contentBlocks == null || contentBlocks.isEmpty()) {
            return;
        }
        assistantContentConsumers.onUsage(session,
                new AssistantUsage(assistantMessage.getMessage().getId(), assistantMessage.getMessage().getUsage()));

        if (!session.isStreaming()) {
            contentBlocks.forEach(contentBlock -> consumeAssistantContent(session, contentBlock));
        }
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * ストリーミング中の部分メッセージ（stream_event）を受け取る。
     * 【補足】content_block_delta イベント（テキスト・思考・ツール引数の差分）だけを扱い、
     * message_start 等の他のイベントはログを出して無視する。delta には messageId が入っていないため、
     * 親メッセージの ID を埋めてから consumeAssistantContent に渡す。
     * Session.java のメッセージ受信ループから呼ばれる。
     */
    @Override
    public void onPartialAssistantMessage(Session session, SDKPartialAssistantMessage partialAssistantMessage) {
        StreamEvent event = partialAssistantMessage.getEvent();
        if (!(event instanceof ContentBlockDeltaEvent)) {
            log.debug("received partialAssistantMessage and is not instance of ContentBlockDeltaEvent, will ignore process. the message is {}",
                    partialAssistantMessage);
            return;
        }
        ContentBlockDeltaEvent contentBlockDeltaEvent = (ContentBlockDeltaEvent) event;
        contentBlockDeltaEvent.getDelta().setMessageId(partialAssistantMessage.getMessageId());
        consumeAssistantContent(session, contentBlockDeltaEvent.getDelta());
    }

    /**
     * <p>consumeAssistantContent.</p>
     *
     *
     * 日本語
     * <p>アシスタントの出力を処理する。</p>
     * @param session a {@link com.alibaba.qwen.code.cli.session.Session} object.
     *
     * {@link com.alibaba.qwen.code.cli.session.Session} オブジェクト。
     * @param assistantContent a {@link com.alibaba.qwen.code.cli.protocol.data.AssistantContent} object.
     *
     * {@link com.alibaba.qwen.code.cli.protocol.data.AssistantContent} オブジェクト。
     */
    // 【補足】instanceof で種類を判定し、対応するコールバックを呼ぶ。
    // 各コールバックは runAndWait で別スレッドに投げ、「コールバックが返したタイムアウト、null なら既定値」まで待つ。
    // runAndWait(Runnable, ...) はタイムアウトや例外をログに出して握りつぶすので、
    // 利用者のハンドラーが遅い・失敗しても受信ループ自体は止まらない。
    protected void consumeAssistantContent(Session session, AssistantContent<?> assistantContent) {
        if (assistantContent instanceof TextAssistantContent) {
            MyConcurrentUtils.runAndWait(() -> assistantContentConsumers.onText(session, (TextAssistantContent) assistantContent),
                    Optional.ofNullable(assistantContentConsumers.onTextTimeout(session, (TextAssistantContent) assistantContent))
                            .orElse(defaultEventTimeout));
        } else if (assistantContent instanceof ThinkingAssistantContent) {
            MyConcurrentUtils.runAndWait(() -> assistantContentConsumers.onThinking(session, (ThinkingAssistantContent) assistantContent),
                    Optional.ofNullable(assistantContentConsumers.onThinkingTimeout(session, (ThinkingAssistantContent) assistantContent))
                            .orElse(defaultEventTimeout));
        } else if (assistantContent instanceof ToolUseAssistantContent) {
            MyConcurrentUtils.runAndWait(() -> assistantContentConsumers.onToolUse(session, (ToolUseAssistantContent) assistantContent),
                    Optional.ofNullable(assistantContentConsumers.onToolUseTimeout(session, (ToolUseAssistantContent) assistantContent))
                            .orElse(defaultEventTimeout));
        } else if (assistantContent instanceof ToolResultAssistantContent) {
            MyConcurrentUtils.runAndWait(() -> assistantContentConsumers.onToolResult(session, (ToolResultAssistantContent) assistantContent),
                    Optional.ofNullable(assistantContentConsumers.onToolResultTimeout(session, (ToolResultAssistantContent) assistantContent))
                            .orElse(defaultEventTimeout));
        } else {
            MyConcurrentUtils.runAndWait(() -> assistantContentConsumers.onOtherContent(session, assistantContent),
                    Optional.ofNullable(assistantContentConsumers.onOtherContentTimeout(session, assistantContent)).orElse(defaultEventTimeout));
        }
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * user メッセージ（ツール結果のエコーなど）を受け取る。この基本実装では何もしない。
     */
    @Override
    public void onUserMessage(Session session, SDKUserMessage userMessage) {
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * どの型にも当てはまらないメッセージ（生の JSON 文字列）を受け取る。この基本実装では何もしない。
     */
    @Override
    public void onOtherMessage(Session session, String message) {
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * SDK から送った制御要求に対する CLI の応答を受け取る。この基本実装では何もしない。
     */
    @Override
    public void onControlResponse(Session session, CLIControlResponse<?> cliControlResponse) {
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * CLI から届いた制御要求（control_request）に応答を作って返す。
     * 【補足】権限確認（can_use_tool 相当の CLIControlPermissionRequest）は supplyPermissionControlResponse へ、
     * それ以外は supplyOtherControlResponse へ振り分ける。戻り値は Session 側が CLI へ書き戻す。
     * 応答を返さないと CLI 側はツール実行の可否を待ち続けるため、必ず何らかの応答を作る。
     */
    @Override
    public CLIControlResponse<? extends ControlResponsePayload> onControlRequest(Session session, CLIControlRequest<?> cliControlRequest) {
        if (assistantContentConsumers == null) {
            throw new RuntimeException("please set assistantContentConsumers or override onControlRequest of ");
        }
        ControlRequestPayload payload = cliControlRequest.getRequest();
        if (payload instanceof CLIControlPermissionRequest) {
            CLIControlPermissionRequest permissionRequest = (CLIControlPermissionRequest) payload;
            return supplyPermissionControlResponse(session, permissionRequest, cliControlRequest.getRequestId());
        } else {
            ControlRequestPayload request = cliControlRequest.getRequest();
            return supplyOtherControlResponse(session, request, cliControlRequest.getRequestId());
        }
    }

    // 【補足】権限確認要求への応答を組み立てる。
    // 1. 利用者の onPermissionRequest を別スレッドで実行し、タイムアウト付きで待つ。
    // 2. Allow が返り updatedInput が未設定なら、元のツール入力をそのまま使う（CLI は updatedInput で実行するため）。
    // 3. null が返った、タイムアウトした、例外が出た場合は Behavior.defaultBehavior()（= 拒否）にする。
    //    「判断できないときは実行させない」安全側の設計。
    // 4. requestId を付けて応答に包む。CLI はこの ID で要求と応答を対応付ける。
    private CLIControlResponse<CLIControlPermissionResponse> supplyPermissionControlResponse(Session session,
            CLIControlPermissionRequest permissionRequest, String requestId) {
        Behavior behavior;
        try {
            behavior = Optional.ofNullable(
                            MyConcurrentUtils.runAndWait(() -> this.assistantContentConsumers.onPermissionRequest(session, permissionRequest),
                                    Optional.ofNullable(assistantContentConsumers.onPermissionRequestTimeout(session, permissionRequest))
                                            .orElse(defaultEventTimeout)))
                    .map(b -> {
                        if (b instanceof Allow) {
                            Allow allow = (Allow) b;
                            if (allow.getUpdatedInput() == null) {
                                allow.setUpdatedInput(permissionRequest.getInput());
                            }
                        }
                        return b;
                    })
                    .orElse(Behavior.defaultBehavior());
        } catch (Exception e) {
            log.error("Failed to process permission response", e);
            behavior = Behavior.defaultBehavior();
        }

        CLIControlResponse<CLIControlPermissionResponse> permissionResponse = new CLIControlResponse<>();
        permissionResponse.createResponse().setResponse(new CLIControlPermissionResponse().setBehavior(behavior)).setRequestId(requestId);
        return permissionResponse;
    }

    // 【補足】権限確認以外の制御要求への応答を組み立てる。失敗時は空の ControlResponsePayload を返す。
    // 既定の AssistantContentSimpleConsumers.onOtherControlRequest は例外を投げるので、上書きしない限り空応答になる。
    // （catch 内のログ文言 "permission response" は流用で、実際には権限以外の要求の失敗を表す）
    private CLIControlResponse<ControlResponsePayload> supplyOtherControlResponse(Session session, ControlRequestPayload requestPayload,
            String requestId) {
        ControlResponsePayload controlResponsePayload;
        try {
            controlResponsePayload = Optional.ofNullable(
                            MyConcurrentUtils.runAndWait(() -> this.assistantContentConsumers.onOtherControlRequest(session, requestPayload),
                                    ObjectUtils.getIfNull(assistantContentConsumers.onOtherControlRequestTimeout(session, requestPayload),
                                            defaultEventTimeout)))
                    .orElse(new ControlResponsePayload());
        } catch (Exception e) {
            log.error("Failed to process permission response", e);
            controlResponsePayload = new ControlResponsePayload();
        }

        CLIControlResponse<ControlResponsePayload> cliControlResponse = new CLIControlResponse<>();
        cliControlResponse.createResponse().setResponse(controlResponsePayload).setRequestId(requestId);
        return cliControlResponse;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * system メッセージ処理のタイムアウト。この基本実装では defaultEventTimeout（既定 180 秒）。
     */
    @Override
    public Timeout onSystemMessageTimeout(Session session, SDKSystemMessage systemMessage) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * result メッセージ処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onResultMessageTimeout(Session session, SDKResultMessage resultMessage) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * アシスタントメッセージ処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onAssistantMessageTimeout(Session session, SDKAssistantMessage assistantMessage) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 部分メッセージ処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onPartialAssistantMessageTimeout(Session session, SDKPartialAssistantMessage partialAssistantMessage) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * user メッセージ処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onUserMessageTimeout(Session session, SDKUserMessage userMessage) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * その他メッセージ処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onOtherMessageTimeout(Session session, String message) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 制御応答処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onControlResponseTimeout(Session session, CLIControlResponse<?> cliControlResponse) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 制御要求処理のタイムアウト。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onControlRequestTimeout(Session session, CLIControlRequest<?> cliControlRequest) {
        return defaultEventTimeout;
    }

    /**
     * Gets the default event timeout.
     *
     *
     * 日本語
     * イベント処理の既定のタイムアウトを取得する。
     * @return The default event timeout
     *
     * イベント処理の既定のタイムアウト
     */
    protected Timeout getDefaultEventTimeout() {
        return defaultEventTimeout;
    }

    /**
     * Sets the default event timeout.
     *
     *
     * 日本語
     * イベント処理の既定のタイムアウトを設定する。
     * @param defaultEventTimeout The default event timeout
     *
     * イベント処理の既定のタイムアウト
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public SessionEventSimpleConsumers setDefaultEventTimeout(Timeout defaultEventTimeout) {
        this.defaultEventTimeout = defaultEventTimeout;
        return this;
    }

    /**
     * Creates a new SessionEventSimpleConsumers instance with default values.
     *
     * 日本語
     * 既定値で SessionEventSimpleConsumers インスタンスを作成する。
     */
    public SessionEventSimpleConsumers() {
    }

    /**
     * Creates a new SessionEventSimpleConsumers instance with the specified parameters.
     *
     *
     * 日本語
     * 指定のパラメーターで SessionEventSimpleConsumers インスタンスを作成する。
     * @param defaultEventTimeout The default event timeout
     *
     * イベント処理の既定のタイムアウト
     * @param assistantContentConsumers The assistant content consumers
     *
     * アシスタントの出力を処理するハンドラー
     */
    public SessionEventSimpleConsumers(Timeout defaultEventTimeout, AssistantContentConsumers assistantContentConsumers) {
        Validate.notNull(defaultEventTimeout, "defaultEventTimeout can't be null");
        Validate.notNull(assistantContentConsumers, "assistantContentConsumers can't be null");
        this.defaultEventTimeout = defaultEventTimeout;
        this.assistantContentConsumers = assistantContentConsumers;
    }

    /**
     * The default event timeout.
     *
     * 日本語
     * イベント処理の既定のタイムアウト。
     */
    protected Timeout defaultEventTimeout = Timeout.TIMEOUT_180_SECONDS;
    /**
     * The assistant content consumers.
     *
     * 日本語
     * アシスタントの出力を処理するハンドラー。
     */
    protected AssistantContentConsumers assistantContentConsumers = new AssistantContentSimpleConsumers();
    private static final Logger log = LoggerFactory.getLogger(SessionEventSimpleConsumers.class);

    /**
     * Sets the assistant content consumers.
     *
     *
     * 日本語
     * アシスタントの出力を処理するハンドラーを設定する。
     * @param assistantContentConsumers The assistant content consumers
     *
     * アシスタントの出力を処理するハンドラー
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public SessionEventSimpleConsumers setAssistantContentConsumer(AssistantContentConsumers assistantContentConsumers) {
        Validate.notNull(assistantContentConsumers, "assistantContentConsumers can't be null");
        this.assistantContentConsumers = assistantContentConsumers;
        return this;
    }

    /**
     * Gets the assistant content consumers.
     *
     *
     * 日本語
     * アシスタントの出力を処理するハンドラーを取得する。
     * @return The assistant content consumers
     *
     * アシスタントの出力を処理するハンドラー
     */
    public AssistantContentConsumers getAssistantContentConsumers() {
        return assistantContentConsumers;
    }
}
