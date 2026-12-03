package com.alibaba.qwen.code.cli.session;

import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.cli.QwenCodeCli;
import com.alibaba.qwen.code.cli.protocol.data.AssistantUsage;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.PermissionMode;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolResultAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior.Operation;
import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKSystemMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.session.event.consumers.AssistantContentSimpleConsumers;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventConsumers;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers;
import com.alibaba.qwen.code.cli.session.exception.SessionControlException;
import com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.Timeout;
import org.apache.commons.lang3.StringUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Java SDK の Session（Qwen Code CLI プロセスとの 1 つの会話セッション）のテスト。
// 2 種類のテストが混在している:
//   - @Tag("integration") 付き: 実際に CLI を起動してプロンプト送信・権限モード変更・モデル切替・中断を行う結合テスト
//     （CLI のインストールとモデル接続が必要。結果はログ出力で目視確認する形で、assert はほぼ無い）
//   - タグなし: 偽のトランスポート（TestTransport / FakeTransport）で CLI を置き換えた単体テスト。
//     利用不可状態での例外、初期化失敗時の例外の包み方、control_response の subtype 判定とログ警告などを検証する
// 本体の実装は src/main/java/.../session/Session.java（sendPrompt()、getControlResponseSubtype() など）。
class SessionTest {

    private static final Logger log = LoggerFactory.getLogger(SessionTest.class);
    // 【補足】初期化要求への偽の応答 JSON。INIT_RESPONSE は TestTransport 用、INITIALIZE_RESPONSE は FakeTransport 用
    // （request_id や session_id を含む、より本物に近い形）。
    private static final String INIT_RESPONSE = "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\","
            + "\"response\":{\"subtype\":\"initialize\",\"capabilities\":{}}}}";
    private static final String INITIALIZE_RESPONSE
            = "{\"type\":\"control_response\",\"response\":{\"request_id\":\"init\",\"subtype\":\"success\","
            + "\"response\":{\"subtype\":\"initialize\",\"session_id\":\"session-test\"}}}";

    // 【補足】JUnit 5 がテストごとに一時ディレクトリを作って注入し、終了後に削除する。
    @TempDir
    Path tempDir;

    // 【補足】部分メッセージ（ストリーミング途中の断片）を受け取る設定でプロンプトを送り、テキスト・思考・ツール使用・
    // ツール結果・トークン使用量の各コールバックが呼ばれることをログで確認する。ツール実行の許可は常に allow。
    @Test
    @Tag("integration")
    void partialSendPromptSuccessfully() throws SessionControlException, SessionSendPromptException {
        Session session = QwenCodeCli.newSession(new TransportOptions().setIncludePartialMessages(true));
        session.sendPrompt("in the dir src/test/temp/, create file empty file test.touch", new SessionEventSimpleConsumers() {
        }.setAssistantContentConsumer(new AssistantContentSimpleConsumers() {
            @Override
            public void onText(Session session, TextAssistantContent textAssistantContent) {
                log.info("receive textAssistantContent {}", textAssistantContent);
            }

            @Override
            public void onThinking(Session session, ThinkingAssistantContent thinkingAssistantContent) {
                log.info("receive thinkingAssistantContent {}", thinkingAssistantContent);
            }

            @Override
            public void onToolUse(Session session, ToolUseAssistantContent toolUseAssistantContent) {
                log.info("receive toolUseAssistantContent {}", toolUseAssistantContent);
            }

            @Override
            public void onToolResult(Session session, ToolResultAssistantContent toolResultAssistantContent) {
                log.info("receive toolResultAssistantContent {}", toolResultAssistantContent);
            }

            public void onOtherContent(Session session, AssistantContent<?> other) {
                log.info("receive otherContent {}", other);
            }

            @Override
            public void onUsage(Session session, AssistantUsage assistantUsage) {
                log.info("receive assistantUsage {}", assistantUsage);
            }
        }.setDefaultPermissionOperation(Operation.allow)));
    }

    // 【補足】権限モード（YOLO / PLAN / AUTO_EDIT）を切り替えながらファイル操作を依頼し、
    // 各モードで setPermissionMode が成功するか・動作がどう変わるかをログで確認する。
    @Test
    @Tag("integration")
    void setPermissionModeSuccessfully() throws SessionControlException, SessionSendPromptException {
        Session session = QwenCodeCli.newSession(new TransportOptions());

        log.info(session.setPermissionMode(PermissionMode.YOLO).map(s -> s ? "setPermissionMode 1 success" : "setPermissionMode 1 error")
                .orElse("setPermissionMode 1 unknown"));
        session.sendPrompt("in the dir src/test/temp/, create file empty file test.touch", new SessionEventSimpleConsumers());

        log.info(session.setPermissionMode(PermissionMode.PLAN).map(s -> s ? "setPermissionMode 2 success" : "setPermissionMode 2 error")
                .orElse("setPermissionMode 2 unknown"));
        session.sendPrompt("rename test.touch to test_rename.touch", new SessionEventSimpleConsumers());

        log.info(session.setPermissionMode(PermissionMode.AUTO_EDIT).map(s -> s ? "setPermissionMode 3 success" : "setPermissionMode 3 error")
                .orElse("setPermissionMode 3 unknown"));
        session.sendPrompt("rename test.touch to test_rename.touch", new SessionEventSimpleConsumers());

        session.sendPrompt("rename test.touch to test_rename.touch again user will allow",
                new SessionEventSimpleConsumers().setAssistantContentConsumer(new AssistantContentSimpleConsumers().setDefaultPermissionOperation(Operation.allow)));

        session.close();
    }

    // 【補足】同じセッション内でモデルを 3 回切り替え、それぞれでプロンプトが処理できることをログで確認する。
    @Test
    @Tag("integration")
    void sendPromptAndSetModelSuccessfully() throws SessionControlException, SessionSendPromptException {
        Session session = QwenCodeCli.newSession(new TransportOptions());

        log.info(session.setModel("qwen3-coder-flash").map(s -> s ? "setModel 1 success" : "setModel 1 error").orElse("setModel 1 unknown"));
        writeSplitLine("setModel 1 end");

        session.sendPrompt("hello world", new SessionEventSimpleConsumers());
        writeSplitLine("prompt 1 end");

        log.info(session.setModel("qwen3-coder-plus").map(s -> s ? "setModel 2 success" : "setModel 2 error").orElse("setModel 2 unknown"));
        writeSplitLine("setModel 1 end");

        session.sendPrompt("Check how many files are in the current directory", new SessionEventSimpleConsumers());
        writeSplitLine("prompt 2 end");

        log.info(session.setModel("qwen3-max").map(s -> s ? "setModel 3 success" : "setModel 3 error").orElse("setModel 3 unknown"));
        writeSplitLine("setModel 1 end");

        session.sendPrompt("Check how many xml files are in the current directory", new SessionEventSimpleConsumers());
        writeSplitLine("prompt 3 end");

        session.close();
    }

    // 【補足】アシスタントのメッセージを受け取るたびに interrupt()（中断）し、continueSession() で再開して
    // 次のプロンプトを送れることを確認する。イベント処理の既定タイムアウトは 90 秒に延ばしている。
    @Test
    @Tag("integration")
    void sendPromptAndInterruptContinueSuccessfully() throws SessionControlException, SessionSendPromptException {
        Session session = QwenCodeCli.newSession();

        SessionEventConsumers sessionEventConsumers = new SessionEventSimpleConsumers() {

            @Override
            public void onSystemMessage(Session session, SDKSystemMessage systemMessage) {
                log.info("systemMessage: {}", systemMessage);
            }

            @Override
            public void onResultMessage(Session session, SDKResultMessage resultMessage) {
                log.info("resultMessage: {}", resultMessage);
            }

            @Override
            public void onAssistantMessage(Session session, SDKAssistantMessage assistantMessage) {
                log.info("assistantMessage: {}", assistantMessage);
                try {
                    session.interrupt();
                } catch (SessionControlException e) {
                    log.error("interrupt error", e);
                }
            }

            @Override
            public void onControlResponse(Session session, CLIControlResponse<?> cliControlResponse) {
                log.info("cliControlResponse: {}", cliControlResponse);
            }

            @Override
            public void onOtherMessage(Session session, String message) {
                log.info("otherMessage: {}", message);
            }
        }.setDefaultEventTimeout(new Timeout(90L, TimeUnit.SECONDS));

        session.sendPrompt("Check how many files are in the current directory", sessionEventConsumers);
        writeSplitLine("prompt 1 end");

        session.continueSession();
        session.sendPrompt("hello world", sessionEventConsumers);
        writeSplitLine("prompt 2 end");

        session.continueSession();
        session.sendPrompt("How many Java files are in the current directory", sessionEventConsumers);
        writeSplitLine("prompt 3 end");

        session.close();
    }

    public void writeSplitLine(String line) {
        log.info("{}  {}", line, StringUtils.repeat("=", 300));
    }

    // 【補足】トランスポートが利用不可（CLI プロセスが終了した等）になった後は、sendPrompt / interrupt / setModel /
    // setPermissionMode がすべて SessionControlException になることを確認する（Session.checkAvailable() の検証）。
    @Test
    void unavailableSessionOperationsThrowSessionControlException() throws SessionControlException {
        TestTransport transport = new TestTransport();
        Session session = new Session(transport);

        transport.setAvailable(false);

        assertThrows(SessionControlException.class,
                () -> session.sendPrompt("hello", new SessionEventSimpleConsumers()));
        assertThrows(SessionControlException.class, session::interrupt);
        assertThrows(SessionControlException.class, () -> session.setModel("qwen3-coder-flash"));
        assertThrows(SessionControlException.class, () -> session.setPermissionMode(PermissionMode.DEFAULT));
    }

    // 【補足】最初から利用不可のトランスポートでは、Session の生成自体が失敗すること。
    @Test
    void unavailableTransportConstructorThrowsSessionControlException() {
        TestTransport transport = new TestTransport();
        transport.setAvailable(false);

        assertThrows(SessionControlException.class, () -> new Session(transport));
    }

    // 【補足】初期化要求の送受信で IOException が起きた場合、SessionControlException に包んで投げること。
    @Test
    void initializationFailureThrowsSessionControlException() {
        TestTransport transport = new TestTransport();
        transport.setInitializeFailure(new IOException("init failed"));

        assertThrows(SessionControlException.class, () -> new Session(transport));
    }

    // 【補足】QwenCodeCli.newSession() で、存在しない実行ファイルを指定してプロセス起動に失敗した場合、
    // "initialized ProcessTransport error!" で始まる RuntimeException（原因は IOException）になること。
    @Test
    void newSessionWrapsCreationFailuresInRuntimeException() {
        RuntimeException failure = assertThrows(RuntimeException.class,
                () -> QwenCodeCli.newSession(
                        new TransportOptions().setPathToQwenExecutable("/nonexistent/qwen-code")));

        assertTrue(failure.getMessage().startsWith("initialized ProcessTransport error!"));
        assertInstanceOf(IOException.class, failure.getCause());
    }

    // 【補足】プロセス起動は成功するが初期化に失敗する場合（1 行読んで何も返さず終了するシェルスクリプトを CLI の代わりに使う）、
    // "initialized Session error!" で始まる RuntimeException（原因は SessionControlException）になること。
    // シェルスクリプトを使うため Windows では無効化している。
    @Test
    @DisabledOnOs(OS.WINDOWS)
    void newSessionWrapsInitializationFailuresInRuntimeException() throws IOException {
        Path executable = tempDir.resolve("exit-after-input.sh");
        Files.write(executable, "#!/bin/sh\nread line\nexit 0\n".getBytes(StandardCharsets.UTF_8));
        executable.toFile().setExecutable(true);

        RuntimeException failure = assertThrows(RuntimeException.class,
                () -> QwenCodeCli.newSession(
                        new TransportOptions().setPathToQwenExecutable(executable.toString())));

        assertTrue(failure.getMessage().startsWith("initialized Session error!"));
        assertInstanceOf(SessionControlException.class, failure.getCause());
    }

    // 【補足】以下の一連のテストは、control_response の subtype 判定（Session.getControlResponseSubtype()）と警告ログの検証。
    // 共通の作り: FakeTransport に「control_response → (assistant) → result → canary（番兵）」の行を流す。
    // result でターンが終わるはずなので、canary まで処理されていない（処理行数が result までの数）ことで
    // 「ターンの終わりで正しく止まった」ことを確かめる。ログは ListAppender で捕まえて WARN の有無を調べる。
    //
    // 【補足】このテスト: response 内の subtype が error なら警告ログを出しつつ、ターンを中断せず
    // 後続の assistant と result まで読み切る（drain する）こと。
    @Test
    void sendPromptDrainsTurnWhenControlResponseSubtypeIsNestedError() throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"response\":{\"request_id\":\"set-model\",\"subtype\":\"error\","
                        + "\"error\":\"set model failed\"}}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"still consumed\"}]}}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        AtomicInteger controlResponses = new AtomicInteger();
        AtomicInteger results = new AtomicInteger();
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers() {
                @Override
                public void onControlResponse(Session session, CLIControlResponse<?> cliControlResponse) {
                    controlResponses.incrementAndGet();
                }

                @Override
                public void onResultMessage(Session session, SDKResultMessage sdkResultMessage) {
                    results.incrementAndGet();
                }
            });
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(3, transport.getProcessedPromptLineCount());
        assertEquals(1, controlResponses.get());
        assertEquals(1, results.get());
        assertTrue(hasControlResponseErrorWarning(logAppender, "set model failed"));
    }

    // 【補足】response 内に subtype が無い場合は、トップレベルの subtype（error）を使って判定すること。
    @Test
    void sendPromptUsesTopLevelSubtypeWhenNestedSubtypeIsMissing() throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"subtype\":\"error\",\"response\":{\"request_id\":\"set-model\","
                        + "\"error\":\"set model failed\"}}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers());
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(2, transport.getProcessedPromptLineCount());
        assertTrue(hasControlResponseErrorWarning(logAppender, "set model failed"));
    }

    // 【補足】response オブジェクト自体が無い場合も、トップレベルの subtype で判定すること。
    @Test
    void sendPromptUsesTopLevelSubtypeWhenResponseObjectIsMissing()
            throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"subtype\":\"error\",\"request_id\":\"set-model\","
                        + "\"error\":\"set model failed\"}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers());
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(2, transport.getProcessedPromptLineCount());
        assertTrue(hasControlResponseErrorWarning(logAppender, "set model failed"));
    }

    // 【補足】success の場合は警告を出さず、そのまま result まで処理が続くこと。
    @Test
    void sendPromptContinuesAfterNestedControlResponseSuccess() throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"response\":{\"request_id\":\"set-model\",\"subtype\":\"success\","
                        + "\"response\":{\"message\":\"ok\"}}}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        AtomicInteger controlResponses = new AtomicInteger();
        AtomicInteger results = new AtomicInteger();
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers() {
                @Override
                public void onControlResponse(Session session, CLIControlResponse<?> cliControlResponse) {
                    controlResponses.incrementAndGet();
                }

                @Override
                public void onResultMessage(Session session, SDKResultMessage sdkResultMessage) {
                    results.incrementAndGet();
                }
            });
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(2, transport.getProcessedPromptLineCount());
        assertEquals(1, controlResponses.get());
        assertEquals(1, results.get());
        assertFalse(hasControlResponseErrorWarning(logAppender, "ok"));
    }

    // 【補足】"error_extra" のように error を含むだけの値では警告しないこと（完全一致で判定している）。
    @Test
    void sendPromptDoesNotWarnWhenControlResponseSubtypeIsNotExactError()
            throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"response\":{\"request_id\":\"set-model\",\"subtype\":\"error_extra\","
                        + "\"error\":\"not an exact error subtype\"}}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers());
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(2, transport.getProcessedPromptLineCount());
        assertFalse(
                hasControlResponseErrorWarning(logAppender, "not an exact error subtype"));
    }

    // 【補足】途中経過（progress）の応答では警告しないこと。
    @Test
    void sendPromptDoesNotWarnWhenControlResponseSubtypeIsProgress()
            throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"response\":{\"request_id\":\"set-model\",\"subtype\":\"progress\","
                        + "\"response\":{\"message\":\"still working\"}}}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers());
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(2, transport.getProcessedPromptLineCount());
        assertFalse(hasControlResponseErrorWarning(logAppender, "still working"));
    }

    // 【補足】subtype がどこにも無い応答では警告しないこと。
    @Test
    void sendPromptDoesNotWarnWhenControlResponseSubtypeIsMissing()
            throws SessionControlException, SessionSendPromptException {
        FakeTransport transport = new FakeTransport(
                "{\"type\":\"control_response\",\"response\":{\"request_id\":\"set-model\","
                        + "\"response\":{\"message\":\"no subtype\"}}}",
                "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}",
                "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"canary\"}]}}");

        Session session = new Session(transport);
        ListAppender<ILoggingEvent> logAppender = attachSessionLogAppender();

        try {
            session.sendPrompt("hello", new SessionEventSimpleConsumers());
        } finally {
            detachSessionLogAppender(logAppender);
        }

        assertEquals(2, transport.getProcessedPromptLineCount());
        assertFalse(hasControlResponseErrorWarning(logAppender, "no subtype"));
    }

    // 【補足】Session クラスのロガー（Logback）に、ログイベントをメモリ上のリストに溜める ListAppender を付け外しする。
    // SLF4J のインターフェースから Logback の実装クラスへキャストしている点に注意（テスト用の手法）。
    private static ListAppender<ILoggingEvent> attachSessionLogAppender() {
        ch.qos.logback.classic.Logger sessionLogger = (ch.qos.logback.classic.Logger) LoggerFactory
                .getLogger(Session.class);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        sessionLogger.addAppender(appender);
        return appender;
    }

    private static void detachSessionLogAppender(ListAppender<ILoggingEvent> appender) {
        ch.qos.logback.classic.Logger sessionLogger = (ch.qos.logback.classic.Logger) LoggerFactory
                .getLogger(Session.class);
        sessionLogger.detachAppender(appender);
        appender.stop();
    }

    // 【補足】"control_response error" を含み、かつ期待する内容を含む WARN ログがあるかどうか。
    private static boolean hasControlResponseErrorWarning(
            ListAppender<ILoggingEvent> appender, String expectedPayload) {
        return appender.list.stream()
                .anyMatch(event -> event.getLevel().equals(Level.WARN)
                        && event.getFormattedMessage().contains("control_response error")
                        && event.getFormattedMessage().contains(expectedPayload));
    }

    // 【補足】CLI が出力する assistant メッセージの JSON を fastjson2 で SDKAssistantMessage に変換できることを確認する
    // （例外が出ないことの確認のみ。中身はログで目視）。
    @Test
    void testJSON() {
        String json
                = "{\"type\":\"assistant\",\"uuid\":\"ed8374fe-a4eb-4fc0-9780-9bd2fd831cda\","
                + "\"session_id\":\"166badc0-e6d3-4978-ae47-4ccd51c468ef\",\"message\":{\"content\":[{\"text\":\"Hello! How can I help you with the"
                + " Qwen Code SDK for Java today?\",\"type\":\"text\"}],\"id\":\"ed8374fe-a4eb-4fc0-9780-9bd2fd831cda\","
                + "\"model\":\"qwen3-coder-plus\",\"role\":\"assistant\",\"type\":\"message\",\"usage\":{\"cache_read_input_tokens\":12766,"
                + "\"input_tokens\":12770,\"output_tokens\":17,\"total_tokens\":12787}}}";
        SDKAssistantMessage assistantMessage = JSON.parseObject(json, SDKAssistantMessage.class);
        log.info("the assistantMessage: {}", assistantMessage);
    }

    // 【補足】利用可否と初期化失敗を外から設定できる偽トランスポート。プロンプト送信時には何も返さない。
    private static final class TestTransport implements Transport {
        private boolean available = true;
        private IOException initializeFailure;
        private final TransportOptions transportOptions = new TransportOptions();

        void setAvailable(boolean available) {
            this.available = available;
        }

        void setInitializeFailure(IOException initializeFailure) {
            this.initializeFailure = initializeFailure;
        }

        @Override
        public TransportOptions getTransportOptions() {
            return transportOptions;
        }

        @Override
        public boolean isReading() {
            return false;
        }

        @Override
        public void start() throws IOException {
            available = true;
        }

        @Override
        public void close() throws IOException {
            available = false;
        }

        @Override
        public boolean isAvailable() {
            return available;
        }

        @Override
        public String inputWaitForOneLine(String message)
                throws IOException, ExecutionException, InterruptedException, TimeoutException {
            if (initializeFailure != null) {
                throw initializeFailure;
            }
            return INIT_RESPONSE;
        }

        @Override
        public void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction) throws IOException {
        }

        @Override
        public void inputNoWaitResponse(String message) throws IOException {
        }
    }

    // 【補足】コンストラクタで渡した行を順にコールバックへ流す偽トランスポート。コールバックが true（ターン終了）を返したら止め、
    // それまでに処理した行数を数える（getProcessedPromptLineCount()）。
    private static class FakeTransport implements Transport {
        private final String[] promptLines;
        private final AtomicInteger processedPromptLineCount = new AtomicInteger();

        FakeTransport(String... promptLines) {
            this.promptLines = promptLines;
        }

        @Override
        public TransportOptions getTransportOptions() {
            return new TransportOptions();
        }

        @Override
        public boolean isReading() {
            return false;
        }

        @Override
        public void start() throws IOException {
        }

        @Override
        public void close() throws IOException {
        }

        @Override
        public boolean isAvailable() {
            return true;
        }

        @Override
        public String inputWaitForOneLine(String message) {
            return INITIALIZE_RESPONSE;
        }

        @Override
        public void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction) {
            for (String line : promptLines) {
                processedPromptLineCount.incrementAndGet();
                if (callBackFunction.apply(line)) {
                    return;
                }
            }
        }

        @Override
        public void inputNoWaitResponse(String message) throws IOException {
        }

        int getProcessedPromptLineCount() {
            return processedPromptLineCount.get();
        }
    }
}
