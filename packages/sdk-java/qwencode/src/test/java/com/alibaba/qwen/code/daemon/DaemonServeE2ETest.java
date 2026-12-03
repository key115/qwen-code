package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

// 【補足】このファイルの役割: 実際に起動している Qwen Code デーモン（qwen serve）に対して Java SDK の
// DaemonClient / DaemonSessionClient を動かす E2E テスト。モックは使わない。
// 環境変数 QWEN_DAEMON_E2E_BASE_URL が設定されているときだけ実行される（@EnabledIfEnvironmentVariable）。
// 他に使う環境変数:
//   - QWEN_DAEMON_E2E_TOKEN: 認証用 Bearer トークン（任意）
//   - QWEN_DAEMON_E2E_WORKSPACE: セッションの作業ディレクトリ（任意。指定時は生成ファイルの中身も検証）
//   - QWEN_DAEMON_E2E_EXPECTED_TEXT: 応答に含まれるべき文字列
//   - QWEN_DAEMON_E2E_DEADLINE_PROMPT / CANCEL_PROMPT / TEARDOWN_PROMPT / DIRECT_PROMPT: 各シナリオ用のプロンプト
// 【推測】デーモン側はテスト用の偽モデル（決まった応答を返す）で起動され、プロンプトに応じて
// ツール呼び出しや長時間応答を再現する前提と思われる。
@Tag("daemon-integration")
@EnabledIfEnvironmentVariable(named = "QWEN_DAEMON_E2E_BASE_URL", matches = ".+")
class DaemonServeE2ETest {
    // 【補足】基本の 1 ターンを通しで検証する: プロンプト送信 → 受理（acceptance、eventEpoch 付き）→
    // テキストのストリーミング受信 → ツール呼び出し → 権限要求に最初の選択肢で応答 → COMPLETE で終了。
    // ツール・権限イベントが 1 回以上届き、期待テキストが含まれ、ワークスペースにファイルが作られたことを確認する。
    @Test
    void runsPromptToolPermissionAndTerminalAgainstRealDaemon() throws Exception {
        String workspace = System.getenv("QWEN_DAEMON_E2E_WORKSPACE");
        String expectedText = System.getenv().getOrDefault(
                "QWEN_DAEMON_E2E_EXPECTED_TEXT", "java daemon e2e complete");

        try (DaemonClient daemon = newDaemonClient();
                DaemonSessionClient session = createSession(daemon)) {
            AtomicInteger tools = new AtomicInteger();
            AtomicInteger permissions = new AtomicInteger();
            StringBuilder text = new StringBuilder();
            PromptObserver observer = new PromptObserver() {
                @Override
                public void onText(String chunk, DaemonEvent event) {
                    text.append(chunk);
                }

                @Override
                public void onTool(Map<String, Object> update,
                        DaemonEvent event) {
                    tools.incrementAndGet();
                }

                @Override
                public void onPermission(PermissionRequest permission,
                        DaemonEvent event) {
                    permissions.incrementAndGet();
                    assertTrue(session.respondToPermission(
                            permission.getRequestId(),
                            PermissionResponse.selected(firstOption(permission))));
                }

                @Override
                public void onEvent(DaemonEvent event) {
                    System.out.println("Java daemon E2E event: "
                            + event.getType() + " #" + event.getId());
                }
            };

            PromptCall call = session.startPrompt(PromptRequest.text(
                    "Create the requested test file, then report completion."),
                    observer);
            PromptAcceptance acceptance = call.acceptanceFuture()
                    .orTimeout(5, TimeUnit.SECONDS).join();
            assertTrue(acceptance.getEventEpoch() != null);
            PromptTerminal terminal = call.completionFuture()
                    .orTimeout(30, TimeUnit.SECONDS).join();
            assertEquals(PromptTerminal.Kind.COMPLETE, terminal.getKind());
            assertTrue(text.toString().contains(expectedText));
            assertTrue(tools.get() > 0);
            assertTrue(permissions.get() > 0);
            if (workspace != null && !workspace.isBlank()) {
                assertEquals("created by Java daemon E2E", Files.readString(
                        Path.of(workspace, "created.txt"),
                        StandardCharsets.UTF_8));
            }
        }
    }

    // 【補足】プロンプトに 500ms の期限（deadline）を付けると、期限切れで code="prompt_deadline_exceeded" の
    // PromptTurnException になること、その後も同じセッションで次のプロンプトを正常に実行できる（壊れない）ことを検証する。
    @Test
    void deadlineTerminalIsReliableAndSessionRemainsReusable() {
        String deadlinePrompt = requiredEnvironment(
                "QWEN_DAEMON_E2E_DEADLINE_PROMPT");
        String directPrompt = requiredEnvironment(
                "QWEN_DAEMON_E2E_DIRECT_PROMPT");
        String expectedText = System.getenv().getOrDefault(
                "QWEN_DAEMON_E2E_EXPECTED_TEXT", "java daemon e2e complete");

        try (DaemonClient daemon = newDaemonClient();
                DaemonSessionClient session = createSession(daemon)) {
            PromptTurnException failure = assertThrows(PromptTurnException.class,
                    () -> session.promptText(PromptRequest.builder()
                            .addText(deadlinePrompt)
                            .deadline(Duration.ofMillis(500))
                            .build()));
            assertEquals("prompt_deadline_exceeded",
                    failure.getTerminal().getCode());

            PromptTextResult followUp = session.promptText(directPrompt);
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    followUp.getTerminal().getKind());
            assertTrue(followUp.getText().contains(expectedText));
        }
    }

    // 【補足】実行中プロンプトのキャンセルを検証する。replay_complete イベント（過去イベントの再送が終わり
    // ライブ購読に入った合図）を待ってから cancelActivePrompt() を呼ぶ。キャンセルとターン終了は競合しうるため、
    // 終端は「COMPLETE かつ stopReason=cancelled」か「エラー -32603 Request was aborted.」のどちらでも許容する。
    // どちらにせよ終端イベントが必ず届き、その後セッションを再利用できることが重要。
    @Test
    void cancelledPromptReceivesReliableTerminal() throws Exception {
        String cancelPrompt = requiredEnvironment(
                "QWEN_DAEMON_E2E_CANCEL_PROMPT");
        String directPrompt = requiredEnvironment(
                "QWEN_DAEMON_E2E_DIRECT_PROMPT");
        String expectedText = System.getenv().getOrDefault(
                "QWEN_DAEMON_E2E_EXPECTED_TEXT", "java daemon e2e complete");
        CountDownLatch streamReady = new CountDownLatch(1);

        try (DaemonClient daemon = newDaemonClient();
                DaemonSessionClient session = createSession(daemon)) {
            PromptCall call = session.startPrompt(PromptRequest.text(cancelPrompt),
                    streamReadyObserver(streamReady));
            call.acceptanceFuture().get(5, TimeUnit.SECONDS);
            assertTrue(streamReady.await(5, TimeUnit.SECONDS));
            session.cancelActivePrompt();

            PromptTerminal terminal = call.completionFuture()
                    .get(10, TimeUnit.SECONDS);
            if (terminal.getKind() == PromptTerminal.Kind.COMPLETE) {
                assertEquals("cancelled", terminal.getStopReason());
            } else {
                assertEquals("-32603", terminal.getCode());
                assertEquals("Request was aborted.", terminal.getMessage());
            }

            PromptTextResult followUp = session.promptText(directPrompt);
            assertTrue(followUp.getText().contains(expectedText));
        }
    }

    // 【補足】権限要求で止まっているターンの最中に、SDK を介さず生の HTTP DELETE /session/{id} でセッションを
    // 破棄した場合を検証する。セッション破棄（teardown）でも、実行中のプロンプトにはセッション失敗より先に
    // 終端（cancelled の COMPLETE か ERROR）が届き、completionFuture が 10 秒以内に完了しなければならない。
    // DELETE 自体の応答が通信エラーで失われても、終端が届けば DELETE が実行されたと判断できる。
    @Test
    void teardownDeliversTerminalBeforeSessionFailure() throws Exception {
        String teardownPrompt = requiredEnvironment(
                "QWEN_DAEMON_E2E_TEARDOWN_PROMPT");
        String baseUrl = requiredEnvironment("QWEN_DAEMON_E2E_BASE_URL");
        String token = System.getenv("QWEN_DAEMON_E2E_TOKEN");
        CountDownLatch permissionPending = new CountDownLatch(1);

        try (DaemonClient daemon = newDaemonClient()) {
            DaemonSessionClient session = createSession(daemon);
            try {
                PromptCall call = session.startPrompt(
                        PromptRequest.text(teardownPrompt),
                        eventObserver("permission_request", permissionPending));
                call.acceptanceFuture().get(5, TimeUnit.SECONDS);
                assertTrue(permissionPending.await(10, TimeUnit.SECONDS));

                HttpRequest.Builder request = HttpRequest.newBuilder()
                        .uri(URI.create(baseUrl + "/session/"
                                + session.getSessionId()))
                        .header("X-Qwen-Client-Id", session.getClientId())
                        .DELETE();
                if (token != null && !token.isBlank()) {
                    request.header("Authorization", "Bearer " + token);
                }
                try {
                    HttpResponse<Void> response = HttpClient.newBuilder()
                            .version(HttpClient.Version.HTTP_1_1)
                            .build()
                            .send(request.build(),
                                    HttpResponse.BodyHandlers.discarding());
                    assertEquals(204, response.statusCode());
                } catch (java.io.IOException ignored) {
                    // The terminal below proves that the ambiguous DELETE ran.
                    // 以下の終端状態により、成否が不明だった DELETE が実行されたと分かる。
                }

                PromptTerminal terminal = call.completionFuture()
                        .get(10, TimeUnit.SECONDS);
                if (terminal.getKind() == PromptTerminal.Kind.COMPLETE) {
                    assertEquals("cancelled", terminal.getStopReason());
                } else {
                    assertEquals(PromptTerminal.Kind.ERROR,
                            terminal.getKind());
                }
            } finally {
                session.destroySession();
            }
        }
    }

    // 【補足】以下はヘルパー。newDaemonClient(): 環境変数の URL・トークンでクライアントを作る（ハートビート無効）。
    // createSession(): 承認モード DEFAULT（ツール実行ごとに権限要求が来る）でセッションを作る。
    // eventObserver(): 指定タイプのイベントを受けたらラッチを解放するオブザーバー。
    // firstOption(): 権限要求の選択肢から最初の optionId を取り出す（無ければ AssertionError）。
    private static DaemonClient newDaemonClient() {
        String token = System.getenv("QWEN_DAEMON_E2E_TOKEN");
        DaemonClient.Builder builder = DaemonClient.builder()
                .baseUri(URI.create(requiredEnvironment(
                        "QWEN_DAEMON_E2E_BASE_URL")))
                .heartbeatInterval(Duration.ZERO);
        if (token != null && !token.isBlank()) {
            builder.bearerToken(token);
        }
        return builder.build();
    }

    private static DaemonSessionClient createSession(DaemonClient daemon) {
        String workspace = System.getenv("QWEN_DAEMON_E2E_WORKSPACE");
        CreateSessionRequest.Builder request = CreateSessionRequest.builder()
                .approvalMode(DaemonApprovalMode.DEFAULT);
        if (workspace != null && !workspace.isBlank()) {
            request.workspaceCwd(workspace);
        }
        return daemon.createSession(request.build());
    }

    private static PromptObserver streamReadyObserver(CountDownLatch ready) {
        return eventObserver("replay_complete", ready);
    }

    private static PromptObserver eventObserver(String eventType,
            CountDownLatch ready) {
        return new PromptObserver() {
            @Override
            public void onEvent(DaemonEvent event) {
                if (eventType.equals(event.getType())) {
                    ready.countDown();
                }
            }
        };
    }

    private static String requiredEnvironment(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }

    private static String firstOption(PermissionRequest permission) {
        for (Object option : permission.getOptions()) {
            if (option instanceof Map) {
                Object optionId = ((Map<?, ?>) option).get("optionId");
                if (optionId instanceof String) {
                    return (String) optionId;
                }
            }
        }
        throw new AssertionError("Permission request did not contain an optionId");
    }
}
