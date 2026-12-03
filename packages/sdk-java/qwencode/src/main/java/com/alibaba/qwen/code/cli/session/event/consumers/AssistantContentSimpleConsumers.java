package com.alibaba.qwen.code.cli.session.event.consumers;

import com.alibaba.qwen.code.cli.protocol.data.AssistantUsage;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolResultAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Allow;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior.Operation;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Deny;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlPermissionRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

// 【補足】このファイルの役割:
// AssistantContentConsumers（アシスタント出力の種類ごとのコールバック定義）の「何もしない」基本実装。
// Java の Swing でいう MouseAdapter のような位置づけで、利用者は必要なメソッドだけを上書きすればよい。
// - SessionEventSimpleConsumers がメッセージを種類別に分解し、このクラスの onText / onToolUse 等を呼ぶ。
// - 権限確認（onPermissionRequest）だけは実際に応答を返す必要があり、既定は「拒否」。
// - 利用例: src/test/java/.../example/QuickStartExample.java, SessionExample.java

/**
 * Simple implementation of AssistantContentConsumers that provides empty implementations for all methods.
 *
 *
 * 日本語
 * 全メソッドの既定動作を何もしないものとした AssistantContentConsumers の基本実装。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class AssistantContentSimpleConsumers implements AssistantContentConsumers {
    /**
     * {@inheritDoc}
     *
     * 日本語
     * アシスタントのテキスト出力を受け取る。この基本実装ではデバッグログに出すだけ。
     * 【補足】画面表示や集約が必要なら、利用者がサブクラス（匿名クラス）でこのメソッドを上書き（override）する。
     */
    @Override
    public void onText(Session session, TextAssistantContent textAssistantContent) {
        log.debug("Received textAssistantContent {}", textAssistantContent.getText());
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * アシスタントの思考（thinking）出力を受け取る。この基本実装ではデバッグログに出すだけ。
     */
    @Override
    public void onThinking(Session session, ThinkingAssistantContent thinkingAssistantContent) {
        log.debug("Received thinkingAssistantContent {}", thinkingAssistantContent.getThinking());
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * アシスタントのツール呼び出し（tool_use）を受け取る。この基本実装では引数（input）をデバッグログに出すだけ。
     * 【補足】実際のツール実行は CLI 側で行われる。ここは「何を呼んだか」の通知を受けるだけ。
     */
    @Override
    public void onToolUse(Session session, ToolUseAssistantContent toolUseAssistantContent) {
        log.debug("Received toolUseAssistantContent {}", toolUseAssistantContent.getInput());
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * ツールの実行結果（tool_result）を受け取る。この基本実装ではデバッグログに出すだけ。
     * 【補足】log.isDebugEnabled() で囲むのは、toString() による文字列化コストを無駄に払わないため。
     */
    @Override
    public void onToolResult(Session session, ToolResultAssistantContent toolResultAssistantContent) {
        if (log.isDebugEnabled()) {
            log.debug("Received toolResultAssistantContent {}", toolResultAssistantContent);
        }
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 上記以外の種類のアシスタント出力を受け取る。この基本実装ではデバッグログに出すだけ。
     */
    @Override
    public void onOtherContent(Session session, AssistantContent<?> other) {
        if (log.isDebugEnabled()) {
            log.debug("Received other content {}", other);
        }
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * CLI からの権限確認要求（ツール実行してよいか）に応答する。
     * この基本実装では defaultPermissionOperation に従い、一律に拒否（Deny）か許可（Allow）を返す。
     * 【補足】既定値は deny（安全側）。許可する場合は CLI から受け取った入力をそのまま updatedInput として返す。
     * 利用者は setDefaultPermissionOperation(Operation.allow) で全許可に切り替えるか、
     * このメソッドを上書きしてツール名・引数ごとに判断できる。
     */
    @Override
    public Behavior onPermissionRequest(Session session, CLIControlPermissionRequest permissionRequest) {
        if (Operation.deny.equals(this.defaultPermissionOperation)) {
            log.info("use defaultPermissionOperation Permission denied.");
            return new Deny().setMessage("Permission denied.");
        } else {
            log.info("use defaultPermissionOperation Permission allowed.");
            return new Allow().setUpdatedInput(permissionRequest.getInput());
        }
    }

    // 【補足】権限確認以外の制御要求は汎用的な既定応答を決められないため、上書きしないと例外になる。
    // 利用者がその種の要求を受ける場合は、必ずこのメソッドを実装する必要がある。
    @Override
    public ControlResponsePayload onOtherControlRequest(Session session, ControlRequestPayload requestPayload) {
        throw new RuntimeException("need override onOtherControlRequest");
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * トークン使用量（usage）を受け取る。この基本実装では INFO ログに出すだけ。
     */
    @Override
    public void onUsage(Session session, AssistantUsage AssistantUsage) {
        log.info("received usage {} of message {}", AssistantUsage.getUsage(), AssistantUsage.getMessageId());
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 権限確認要求の処理に許す時間を返す。この基本実装では一律 defaultEventTimeout（既定 60 秒）。
     * 【補足】この時間内に応答できないと、呼び出し側（セッションのイベント処理）がタイムアウトとして扱う。
     */
    @Override
    public Timeout onPermissionRequestTimeout(Session session, CLIControlPermissionRequest permissionRequest) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * その他の制御要求（control request）の処理に許す時間を返す。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onOtherControlRequestTimeout(Session session, ControlRequestPayload requestPayload) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * テキスト出力の処理に許す時間を返す。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onTextTimeout(Session session, TextAssistantContent textAssistantContent) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 思考出力の処理に許す時間を返す。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onThinkingTimeout(Session session, ThinkingAssistantContent thinkingAssistantContent) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * ツール呼び出しの処理に許す時間を返す。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onToolUseTimeout(Session session, ToolUseAssistantContent toolUseAssistantContent) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * ツール実行結果の処理に許す時間を返す。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onToolResultTimeout(Session session, ToolResultAssistantContent toolResultAssistantContent) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * その他の出力の処理に許す時間を返す。この基本実装では defaultEventTimeout。
     */
    @Override
    public Timeout onOtherContentTimeout(Session session, AssistantContent<?> other) {
        return defaultEventTimeout;
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * 権限確認要求への既定の応答（allow / deny）を設定する。
     * 【補足】戻り値が this なので new AssistantContentSimpleConsumers().setDefaultPermissionOperation(...) のようにメソッドチェーンで書ける。
     */
    @Override
    public AssistantContentSimpleConsumers setDefaultPermissionOperation(Operation defaultPermissionOperation) {
        this.defaultPermissionOperation = defaultPermissionOperation;
        return this;
    }

    /**
     * Constructor.
     *
     *
     * 日本語
     * コンストラクター。
     * @param defaultPermissionOperation The default permission operation.
     *
     * 既定の権限判断。
     * @param defaultEventTimeout The default event timeout.
     *
     * イベント処理の既定のタイムアウト。
     */
    public AssistantContentSimpleConsumers(Operation defaultPermissionOperation, Timeout defaultEventTimeout) {
        this.defaultPermissionOperation = defaultPermissionOperation;
        this.defaultEventTimeout = defaultEventTimeout;
    }

    /**
     * Constructor.
     *
     * 日本語
     * コンストラクター。
     */
    public AssistantContentSimpleConsumers() {
    }

    /**
     * The default permission operation.
     *
     * 日本語
     * 既定の権限判断。
     */
    private Operation defaultPermissionOperation = Operation.deny;

    /**
     * The default event timeout.
     *
     * 日本語
     * イベント処理の既定のタイムアウト。
     */
    protected Timeout defaultEventTimeout = Timeout.TIMEOUT_60_SECONDS;

    private static final Logger log = LoggerFactory.getLogger(AssistantContentSimpleConsumers.class);
}
