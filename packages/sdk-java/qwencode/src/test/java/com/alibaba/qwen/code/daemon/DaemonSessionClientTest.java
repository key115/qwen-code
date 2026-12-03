package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: Java SDK のデーモン接続クライアント DaemonClient / DaemonSessionClient の
// 単体テスト群（約 150 件）。実デーモンの代わりに JDK 標準の HttpServer で偽デーモンを立て、
// エンドポイントごとにハンドラー（createContext）を差し替えて、正常系・異常系・競合（レース）を再現する。
// 対象となるデーモン API の流れ（qwen serve の HTTP ブリッジ）:
//   1. GET /capabilities … 対応機能（features）と通信方式（transports）を確認
//   2. POST /session … セッション作成（sessionId と clientId が返る）
//   3. POST /session/{id}/prompt … プロンプト投入。202 で promptId と lastEventId（受付時点のイベント番号）が返る
//   4. GET /session/{id}/events … SSE でイベントを購読（Last-Event-ID で続きから再接続できる）
//   5. 終端イベント（turn_complete / turn_error）でターン終了。detach / DELETE でセッションから離脱・破棄
// テスト全体を通じた重要な設計方針:
//   - fail closed: 不正・曖昧な応答は「成功」扱いにせず、必ず例外（結果不明 OutcomeUnknown / Indeterminate 等）にする
//   - 副作用のある要求（prompt, create 等）は自動リトライしない（二重実行を防ぐ）
//   - ロックや遅いコールバックでクライアント全体が固まらない
class DaemonSessionClientTest {

    // Keep local feedback strict while leaving room for shared CI runners to
    // schedule both sides of these in-process HTTP and concurrency fixtures.
    // ローカルでは問題を速やかに検出しつつ、共有 CI ランナーでは
    // 同一プロセス内の HTTP 通信や並行処理をテストする両側に実行時間を確保する。
    private static final boolean CI = Boolean.parseBoolean(System.getenv("CI"));
    private static final long ASYNC_WAIT_SECONDS = CI ? 60 : 1;
    private static final long TIMEOUT_UPPER_BOUND_MILLIS = CI ? 5000 : 900;
    private static final long TIMEOUT_FIXTURE_STALL_MILLIS =
            TIMEOUT_UPPER_BOUND_MILLIS + 1000;
    private static final Duration STALLED_RESPONSE_REQUEST_TIMEOUT =
            Duration.ofMillis(CI ? 3000 : 150);
    private static final long NON_BLOCKING_UPPER_BOUND_MILLIS = CI ? 5000 : 500;
    private static final Duration CONNECT_TIMEOUT =
            Duration.ofSeconds(CI ? 60 : 2);
    private static final Duration REQUEST_TIMEOUT =
            Duration.ofSeconds(CI ? 60 : 2);
    private static final Duration OBSERVATION_TIMEOUT =
            Duration.ofSeconds(CI ? 60 : 3);
    private static final Duration IDLE_TIMEOUT =
            Duration.ofSeconds(CI ? 60 : 1);

    private HttpServer server;
    private ExecutorService serverExecutor;
    private URI baseUri;
    // 【補足】POST /session で受け取った要求本文。「作成要求が送られたか／中身は何か」の確認に使う（未送信なら null）。
    private AtomicReference<String> createBody;

    // 【補足】各テスト前に偽デーモンを起動する。既定では:
    //   - /capabilities: スレッド単位スコープ・ハートビート・絶対期限・セッション ID 指定に対応、transports=rest
    //   - /session: POST なら session-1 / client-1 を返す（それ以外は 404）
    // 個々のテストは removeContext / createContext でこれらを上書きしたり、/session/session-1/... を追加したりする。
    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        serverExecutor = Executors.newCachedThreadPool();
        createBody = new AtomicReference<>();
        server.setExecutor(serverExecutor);
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":["
                        + "\"session_scope_override\",\"client_heartbeat\","
                        + "\"prompt_absolute_deadline\",\"session_id_override\"],"
                        + "\"transports\":[\"rest\"]}"));
        server.createContext("/session", exchange -> {
            if ("POST".equals(exchange.getRequestMethod())
                    && "/session".equals(exchange.getRequestURI().getPath())) {
                createBody.set(new String(exchange.getRequestBody().readAllBytes(),
                        StandardCharsets.UTF_8));
                sendJson(exchange, 200, sessionJson());
                return;
            }
            sendJson(exchange, 404, "{}");
        });
        server.start();
        baseUri = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
    }

    @AfterEach
    void tearDown() {
        if (server != null) {
            server.stop(0);
        }
        if (serverExecutor != null) {
            serverExecutor.shutdownNow();
        }
    }

    // 【補足】基本の正常系。prompt の 202 応答を返す前にイベント（テキスト "hello" と終端）が発生していても、
    // 受付時の lastEventId=0 から SSE を購読するので取りこぼさずに再生（replay）できることを検証する。
    // あわせて送信ヘッダー（Last-Event-ID=0、Accept-Encoding=identity、Bearer 認証、X-Qwen-Client-Id）と、
    // 作成要求の sessionScope=thread、プロンプト要求の deadlineMs も確認する。
    @Test
    void replaysTextAndTerminalEmittedBeforeAdmissionResponse() {
        AtomicReference<String> lastEventId = new AtomicReference<>();
        AtomicReference<String> acceptEncoding = new AtomicReference<>();
        AtomicReference<String> authorization = new AtomicReference<>();
        AtomicReference<String> clientId = new AtomicReference<>();
        AtomicReference<String> promptBody = new AtomicReference<>();
        AtomicReference<String> replay = new AtomicReference<>();
        server.createContext("/session/session-1/prompt", exchange -> {
            promptBody.set(new String(exchange.getRequestBody().readAllBytes(),
                    StandardCharsets.UTF_8));
            replay.set(textEvent(1, "hello") + terminalEvent(2));
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange -> {
            lastEventId.set(exchange.getRequestHeaders().getFirst("Last-Event-ID"));
            acceptEncoding.set(exchange.getRequestHeaders().getFirst("Accept-Encoding"));
            authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
            clientId.set(exchange.getRequestHeaders().getFirst("X-Qwen-Client-Id"));
            sendSse(exchange, replay.get());
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder().bearerToken("test-token").build();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTextResult result = session.promptText(PromptRequest.builder()
                    .addText("say hello")
                    .deadline(Duration.ofMillis(1234))
                    .build());
            assertEquals("hello", result.getText());
            assertEquals(PromptTerminal.Kind.COMPLETE, result.getTerminal().getKind());
            assertEquals("0", lastEventId.get());
            assertEquals("identity", acceptEncoding.get());
            assertEquals("Bearer test-token", authorization.get());
            assertEquals("client-1", clientId.get());
            assertTrue(createBody.get().contains("\"sessionScope\":\"thread\""));
            assertTrue(promptBody.get().contains("\"deadlineMs\":1234"));
        }
    }

    // 【補足】capabilities() の戻り値で機能判定・transports 取得ができ、生データ getRaw() が内部 JSON ライブラリ
    // （fastjson2）の型を外部に漏らさない（標準の Map 等である）ことを検証する。公開 API が実装ライブラリに依存しないため。
    @Test
    void exposesCapabilitiesWithoutFastjsonTypes() {
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":["
                        + "\"session_events\"],\"transports\":[\"rest\"],"
                        + "\"workspaceCwd\":\"/tmp/work\"}"));

        try (DaemonClient daemon = newClient()) {
            DaemonCapabilities capabilities = daemon.capabilities();
            assertTrue(capabilities.supports("session_events"));
            assertEquals(List.of("rest"), capabilities.getTransports());
            assertTrue(!capabilities.getRaw().getClass().getName()
                    .startsWith("com.alibaba.fastjson2"));
        }
    }

    // 【補足】SDK は Accept-Encoding: identity（圧縮なし）を要求している。それでも gzip 圧縮応答が来たら
    // 解釈を試みずにプロトコル違反（DaemonProtocolException）とすることを検証する。
    @Test
    void rejectsCompressedRestResponse() {
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.getResponseHeaders().set("Content-Encoding", "gzip");
            byte[] body = "{\"v\":1}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });

        try (DaemonClient daemon = newClient()) {
            DaemonProtocolException failure = assertThrows(
                    DaemonProtocolException.class, daemon::capabilities);
            assertTrue(failure.getMessage().contains(
                    "unsupported Content-Encoding"));
        }
    }

    // 【補足】URL に user:password を埋め込んだ baseUri はビルド時点で拒否する。認証情報がログや例外メッセージに
    // URL ごと漏れるのを防ぐため（認証は bearerToken() で渡す）。
    @Test
    void rejectsCredentialsInBaseUri() {
        IllegalArgumentException failure = assertThrows(
                IllegalArgumentException.class,
                () -> DaemonClient.builder()
                        .baseUri(URI.create("http://user:password@127.0.0.1:4170"))
                        .build());
        assertTrue(failure.getMessage().contains("without credentials"));
    }

    // 【補足】capabilities 応答に必須の transports が無ければプロトコル違反とする。
    @Test
    void rejectsMissingCapabilitiesTransports() {
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":[]}"));

        try (DaemonClient daemon = newClient()) {
            assertThrows(DaemonProtocolException.class, daemon::capabilities);
        }
    }

    // 【補足】デーモンが session_scope_override に非対応だと、SDK が要求する「スレッド単位のセッション」を保証できない。
    // その場合は作成要求を送る前（createBody が null のまま）に拒否することを検証する。
    @Test
    void refusesToCreateWhenThreadScopeCannotBeGuaranteed() {
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":[],"
                        + "\"transports\":[\"rest\"]}"));

        try (DaemonClient daemon = newClient()) {
            assertThrows(DaemonProtocolException.class, daemon::createSession);
            assertEquals(null, createBody.get());
        }
    }

    // 【補足】transports に "rest" が無い（websocket のみ）デーモンには、作成要求を送らずに拒否する。
    @Test
    void refusesToCreateWhenRestTransportIsNotAdvertised() {
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":["
                        + "\"session_scope_override\"],"
                        + "\"transports\":[\"websocket\"]}"));

        try (DaemonClient daemon = newClient()) {
            assertThrows(DaemonProtocolException.class, daemon::createSession);
            assertEquals(null, createBody.get());
        }
    }

    // 【補足】呼び出し側が指定したセッション ID（大文字の UUID）をそのまま要求に載せ、応答の ID（小文字）とは
    // 大文字小文字を無視して同一と判定できることを検証する。
    @Test
    void serializesAndVerifiesCallerSuppliedSessionId() {
        String sessionId = "550e8400-e29b-41d4-a716-446655440000";
        String requestedSessionId = sessionId.toUpperCase(java.util.Locale.ROOT);
        server.removeContext("/session");
        server.createContext("/session", exchange -> {
            createBody.set(new String(exchange.getRequestBody().readAllBytes(),
                    StandardCharsets.UTF_8));
            sendJson(exchange, 200, sessionJson(sessionId, "client-fixed"));
        });
        server.createContext("/session/" + sessionId + "/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient ignored = daemon.createSession(
                        CreateSessionRequest.builder().sessionId(requestedSessionId).build())) {
            assertTrue(createBody.get().contains(
                    "\"sessionId\":\"" + requestedSessionId + "\""));
        }
    }

    // 【補足】デーモンが session_id_override 非対応なのにセッション ID を指定した場合、作成要求（状態を変える操作 = mutation）
    // を送る前に拒否する。送ってしまうと ID を無視した別 ID のセッションが作られかねない。
    @Test
    void refusesCallerSuppliedSessionIdBeforeMutationWhenCapabilityIsMissing() {
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":["
                        + "\"session_scope_override\"],"
                        + "\"transports\":[\"rest\"]}"));

        try (DaemonClient daemon = newClient()) {
            assertThrows(DaemonProtocolException.class,
                    () -> daemon.createSession(CreateSessionRequest.builder()
                            .sessionId("550e8400-e29b-41d4-a716-446655440000")
                            .build()));
            assertNull(createBody.get());
        }
    }

    // 【補足】指定した ID と違う ID のセッションが返ってきたら、作成の成否が判断できないため
    // SessionCreationOutcomeUnknownException（原因は DaemonProtocolException）にする。
    @Test
    void mismatchedCallerSuppliedSessionIdIsOutcomeUnknown() {
        server.removeContext("/session");
        server.createContext("/session", exchange -> sendJson(exchange, 200,
                sessionJson("550e8400-e29b-41d4-a716-446655440999", "client-fixed")));

        try (DaemonClient daemon = newClient()) {
            SessionCreationOutcomeUnknownException failure = assertThrows(
                    SessionCreationOutcomeUnknownException.class,
                    () -> daemon.createSession(CreateSessionRequest.builder()
                            .sessionId("550e8400-e29b-41d4-a716-446655440000")
                            .build()));
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】2 つ目のセッション作成がサーバー側で止まっている間も、既存セッションへの cancel 要求が
    // 待たされずに届くことを検証する。クライアント全体を 1 つのロックで直列化していると、ここで固まる。
    // CountDownLatch でサーバーハンドラーの進行を制御し、競合タイミングを確定的に再現している。
    @Test
    void slowSessionCreationDoesNotBlockExistingSessionMutation()
            throws Exception {
        CountDownLatch createStarted = new CountDownLatch(1);
        CountDownLatch releaseCreate = new CountDownLatch(1);
        CountDownLatch cancelReceived = new CountDownLatch(1);
        server.createContext("/session/session-1/cancel", exchange -> {
            cancelReceived.countDown();
            sendNoContent(exchange, 204);
        });
        server.createContext("/session/session-1/detach", noContent());
        server.createContext("/session/session-2/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient first = daemon.createSession()) {
            server.removeContext("/session");
            server.createContext("/session", exchange -> {
                createStarted.countDown();
                await(releaseCreate);
                sendJson(exchange, 200,
                        sessionJson("session-2", "client-2"));
            });
            CompletableFuture<DaemonSessionClient> creating =
                    CompletableFuture.supplyAsync(daemon::createSession);
            try {
                assertTrue(createStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                CompletableFuture<Void> cancelling = CompletableFuture.runAsync(
                        first::cancelActivePrompt);
                assertTrue(cancelReceived.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                cancelling.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            } finally {
                releaseCreate.countDown();
            }
            try (DaemonSessionClient second = creating.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS)) {
                assertEquals("session-2", second.getSessionId());
            }
        }
    }

    // 【補足】セッション作成の応答待ち中に DaemonClient.close() が呼ばれた場合を検証する。手順:
    //   1. 作成要求をサーバー側で止める → 2. close() は作成完了を待たずに終わる →
    //   3. 作成応答を解放 → 4. 作成呼び出しは IllegalStateException で失敗し、
    //   5. 実際には作られてしまったセッション（client-2）へ detach が送られて後始末される
    // close と競合して「負けた」作成でも、サーバー側にセッションを置き去りにしないことが重要。
    @Test
    void clientCloseDetachesSessionCreatedByLosingRace() throws Exception {
        CountDownLatch createStarted = new CountDownLatch(1);
        CountDownLatch releaseCreate = new CountDownLatch(1);
        CountDownLatch detachReceived = new CountDownLatch(1);
        AtomicReference<String> detachedClient = new AtomicReference<>();
        server.removeContext("/session");
        server.createContext("/session", exchange -> {
            createStarted.countDown();
            await(releaseCreate);
            sendJson(exchange, 200, sessionJson("session-2", "client-2"));
        });
        server.createContext("/session/session-2/detach", exchange -> {
            detachedClient.set(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Client-Id"));
            detachReceived.countDown();
            sendNoContent(exchange, 204);
        });

        DaemonClient daemon = newClient();
        CompletableFuture<DaemonSessionClient> creating =
                CompletableFuture.supplyAsync(daemon::createSession);
        try {
            assertTrue(createStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture.runAsync(daemon::close)
                    .get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            assertTrue(!creating.isDone());
            releaseCreate.countDown();
            CompletionException failure = assertThrows(
                    CompletionException.class, creating::join);
            assertInstanceOf(IllegalStateException.class, failure.getCause());
            assertTrue(detachReceived.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            assertEquals("client-2", detachedClient.get());
        } finally {
            releaseCreate.countDown();
            daemon.close();
        }
    }

    // 【補足】デーモンが prompt_absolute_deadline 非対応なのに期限付きプロンプトを送ろうとしたら、
    // プロンプト要求を 1 件も送らずに（promptRequests=0）拒否する。期限が守られない実行を始めないため。
    @Test
    void refusesDeadlineBeforePromptWhenDaemonCannotGuaranteeIt() {
        AtomicInteger promptRequests = new AtomicInteger();
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":["
                        + "\"session_scope_override\"],"
                        + "\"transports\":[\"rest\"]}"));
        server.createContext("/session/session-1/prompt", exchange -> {
            promptRequests.incrementAndGet();
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptRequest request = PromptRequest.builder()
                    .addText("go")
                    .deadline(Duration.ofSeconds(1))
                    .build();
            assertThrows(DaemonProtocolException.class,
                    () -> session.startPrompt(request, PromptObserver.NOOP));
            assertEquals(0, promptRequests.get());
        }
    }

    // 【補足】ミリ秒に変換するとオーバーフローする巨大な期限は Builder の時点で拒否する。
    @Test
    void rejectsDeadlineOutsideMillisecondRange() {
        assertThrows(IllegalArgumentException.class,
                () -> PromptRequest.builder().addText("go")
                        .deadline(Duration.ofSeconds(Long.MAX_VALUE)));
    }

    // 【補足】期限の上限は Integer.MAX_VALUE ミリ秒（約 24.8 日）で、それを超える値は SDK 側で拒否する。
    // 【推測】デーモン（Node.js）の setTimeout は 32 ビット符号付き整数を超える遅延を受け付けず即時発火扱いになるため、
    // テスト名の「daemon deadline timer range」はその範囲を指していると思われる。
    @Test
    void enforcesDaemonDeadlineTimerRange() {
        PromptRequest maximum = PromptRequest.builder().addText("go")
                .deadline(Duration.ofMillis(Integer.MAX_VALUE))
                .build();
        assertEquals(Long.valueOf(Integer.MAX_VALUE),
                maximum.getDeadlineMillis());
        assertThrows(IllegalArgumentException.class,
                () -> PromptRequest.builder().addText("go")
                        .deadline(Duration.ofMillis(
                                (long) Integer.MAX_VALUE + 1L)));
    }

    // 【補足】SSE の再接続を検証する。1 回目の接続は id=1 のテキストだけで切れる → 2 回目は Last-Event-ID=1 で
    // 再接続し、サーバーが重複して id=1（"duplicate"）を再送しても無視し、id=2 の終端で完了する。
    // observer が受け取るのは "one" だけ（重複排除）、送ったカーソルは "0" → "1"。
    @Test
    void reconnectsFromCommittedCursorAndDeduplicatesReplay() {
        AtomicInteger subscriptions = new AtomicInteger();
        List<String> cursors = new ArrayList<>();
        List<String> observed = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            synchronized (cursors) {
                cursors.add(exchange.getRequestHeaders().getFirst("Last-Event-ID"));
            }
            if (subscriptions.incrementAndGet() == 1) {
                sendSse(exchange, textEvent(1, "one"));
            } else {
                sendSse(exchange, textEvent(1, "duplicate") + terminalEvent(2));
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onText(String text, DaemonEvent event) {
                            observed.add(text);
                        }
                    });
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    call.completionFuture().join().getKind());
        }
        assertEquals(List.of("one"), observed);
        assertEquals(List.of("0", "1"), cursors);
    }

    // 【補足】イベントエポック（eventEpoch）は「イベント番号の系列」を識別する値。デーモン再起動などで番号が
    // 振り直されると変わる。受付応答で得たエポックを、全ての SSE 接続（再接続含む）で X-Qwen-Event-Epoch として送ることを検証する。
    @Test
    void sendsAdmissionEpochOnEverySseConnection() {
        AtomicInteger subscriptions = new AtomicInteger();
        List<String> cursors = new ArrayList<>();
        List<String> epochs = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0,"
                                + "\"eventEpoch\":\"epoch-admission\"}"));
        server.createContext("/session/session-1/events", exchange -> {
            cursors.add(exchange.getRequestHeaders().getFirst("Last-Event-ID"));
            epochs.add(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Event-Epoch"));
            if (subscriptions.incrementAndGet() == 1) {
                sendSseWithEpoch(exchange, textEvent(1, "one"),
                        "epoch-admission");
            } else {
                sendSseWithEpoch(exchange, terminalEvent(2),
                        "epoch-admission");
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            PromptAcceptance acceptance = call.acceptanceFuture().join();
            assertEquals("epoch-admission", acceptance.getEventEpoch());
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    call.completionFuture().join().getKind());
        }
        assertEquals(List.of("0", "1"), cursors);
        assertEquals(List.of("epoch-admission", "epoch-admission"), epochs);
    }

    // 【補足】受付応答にエポックが無い（旧デーモン）場合、最初の SSE 接続はエポック無しで行い、SSE 応答ヘッダーで
    // 知ったエポックを再接続時から送ることを検証する。
    @Test
    void learnsEpochFromSseResponseAndSendsItOnReconnect() {
        AtomicInteger subscriptions = new AtomicInteger();
        List<String> epochs = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            epochs.add(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Event-Epoch"));
            if (subscriptions.incrementAndGet() == 1) {
                sendSseWithEpoch(exchange, textEvent(1, "one"),
                        "epoch-learned");
            } else {
                sendSseWithEpoch(exchange, terminalEvent(2),
                        "epoch-learned");
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            assertNull(call.acceptanceFuture().join().getEventEpoch());
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    call.completionFuture().join().getKind());
        }
        assertEquals(2, epochs.size());
        assertNull(epochs.get(0));
        assertEquals("epoch-learned", epochs.get(1));
    }

    // 【補足】SSE 応答にエポックヘッダーが無くても、既に知っているエポックを忘れず再接続時にも送ることを検証する。
    @Test
    void retainsKnownEpochWhenSseResponseOmitsHeader() {
        AtomicInteger subscriptions = new AtomicInteger();
        List<String> epochs = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0,"
                                + "\"eventEpoch\":\"epoch-known\"}"));
        server.createContext("/session/session-1/events", exchange -> {
            epochs.add(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Event-Epoch"));
            if (subscriptions.incrementAndGet() == 1) {
                sendSse(exchange, textEvent(1, "one"));
            } else {
                sendSse(exchange, terminalEvent(2));
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    session.promptText("go").getTerminal().getKind());
        }
        assertEquals(List.of("epoch-known", "epoch-known"), epochs);
    }

    // 【補足】古いエポック（epoch-old）のカーソル 2 で接続したら、サーバーが新エポックと state_resync_required を返した場合。
    // 旧系列の番号 2 の続きとして新系列のイベント 3 を受け入れると、別物のイベントを混ぜてしまう。
    // そこで「event epoch changed」の PromptOutcomeIndeterminateException（結果不明）にすることを検証する。
    @Test
    void preventsStaleCursorFromAcceptingNewEpochSuffix() {
        AtomicReference<String> requestEpoch = new AtomicReference<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":2,"
                                + "\"eventEpoch\":\"epoch-old\"}"));
        server.createContext("/session/session-1/events", exchange -> {
            requestEpoch.set(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Event-Epoch"));
            String events = "epoch-old".equals(requestEpoch.get())
                    ? "event: state_resync_required\ndata: {\"v\":1,"
                            + "\"type\":\"state_resync_required\",\"data\":{"
                            + "\"reason\":\"epoch_reset\","
                            + "\"detail\":\"epoch_mismatch\"}}\n\n"
                    : terminalEvent(3);
            sendSseWithEpoch(exchange, events, "epoch-new");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertTrue(failure.getMessage().contains("event epoch changed"));
        }
        assertEquals("epoch-old", requestEpoch.get());
    }

    // 【補足】SSE 応答のエポック値が書式違反（空白を含む）なら、終端イベントが来ていても成功扱いせず結果不明にする（fail closed）。
    @Test
    void failsClosedOnMalformedSseResponseEpoch() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSseWithEpoch(exchange, terminalEvent(1), "invalid epoch"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertTrue(failure.getMessage()
                    .contains("X-Qwen-Event-Epoch must match"));
        }
    }

    // 【補足】エポックヘッダーが 2 つ（値が異なる）ある応答はどちらを信じるべきか決められないので、結果不明にする。
    @Test
    void failsClosedOnDuplicateSseResponseEpochHeaders() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            byte[] bytes = ("retry: 0\n\n" + terminalEvent(1))
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "text/event-stream");
            exchange.getResponseHeaders().add("X-Qwen-Event-Epoch", "epoch-a");
            exchange.getResponseHeaders().add("X-Qwen-Event-Epoch", "epoch-b");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertTrue(failure.getMessage()
                    .contains("multiple event epoch headers"));
        }
    }

    // 【補足】受付応答（202）のエポックが不正な場合、プロンプトが受理されたか判断できないので
    // PromptAdmissionUnknownException（受付結果不明）にする。呼び出し側は安易に再送してはいけない。
    @Test
    void rejectsMalformedAdmissionEpochAsUnknownAdmission() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0,"
                                + "\"eventEpoch\":\"invalid epoch\"}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptAdmissionUnknownException failure = assertThrows(
                    PromptAdmissionUnknownException.class,
                    () -> session.promptText("go"));
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】1 回目の SSE 応答で受け取った "retry: 1000"（再接続まで 1 秒待て）を、2 回目以降の接続でも
    // 使い続けることを検証する。2 回目は本文なしで切れるが、そこでも待ち時間を既定値に戻さない。
    // 接続時刻の間隔がどちらも 800ms 以上であることで確認する（時間の揺らぎを考慮して 1000 より緩めている）。
    @Test
    void retainsServerRetryDelayAcrossSseConnections() {
        AtomicInteger subscriptions = new AtomicInteger();
        List<Long> openedAt = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            synchronized (openedAt) {
                openedAt.add(System.nanoTime());
            }
            int attempt = subscriptions.incrementAndGet();
            if (attempt == 1) {
                byte[] retry = "retry: 1000\n\n".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type",
                        "text/event-stream");
                exchange.sendResponseHeaders(200, retry.length);
                exchange.getResponseBody().write(retry);
                exchange.close();
            } else if (attempt == 2) {
                exchange.getResponseHeaders().set("Content-Type",
                        "text/event-stream");
                sendNoContent(exchange, 200);
            } else {
                sendSse(exchange, terminalEvent(1));
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join().getKind());
        }
        assertEquals(3, openedAt.size());
        assertTrue(Duration.ofNanos(openedAt.get(1) - openedAt.get(0))
                .toMillis() >= 800);
        assertTrue(Duration.ofNanos(openedAt.get(2) - openedAt.get(1))
                .toMillis() >= 800);
    }

    // 【補足】イベント ID が 1 → 3 と飛んだ（2 が欠落した）場合、途中のテキストを取りこぼした可能性があるため
    // 成功扱いせず結果不明にする。それまでに得た部分テキスト "partial" は例外から取得でき、「不完全」フラグが立つ。
    @Test
    void failsClosedOnIdGapAndReturnsIncompletePartialText() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "partial") + terminalEvent(3)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertEquals("partial", failure.getPartialText());
            assertTrue(failure.hasIncompletePartialText());
        }
    }

    // 【補足】text フィールドの無い agent_message_chunk（壊れたテキスト断片）を黙って読み飛ばすと、
    // 「途中が欠けたテキストで成功」という誤った結果になる。そこで結果不明にすることを検証する。
    // さらに、結果不明のターンはサーバー側でまだ動いている可能性があるので、同じセッションで次のプロンプトを
    // 始めようとすると PromptAlreadyActiveException になる（安全でない再利用を防ぐ）ことも確認する。
    @Test
    void malformedTextChunkCannotBecomeTruncatedSuccess() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                updateEvent(1, "agent_message_chunk",
                        "\"content\":{\"type\":\"text\"}")
                        + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
            assertThrows(PromptAlreadyActiveException.class,
                    () -> session.startPrompt(
                            PromptRequest.text("unsafe-reuse"),
                            PromptObserver.NOOP));
        }
    }

    // 【補足】別セッション（session-2）宛ての更新イベントが混入した場合、そのテキストを取り込まず（部分テキストは空）
    // プロトコル違反として結果不明にすることを検証する。他人の出力が混ざる事故を防ぐ。
    @Test
    void updateForAnotherSessionCannotContaminatePromptText() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        String wrongSessionUpdate = textEvent(1, "wrong")
                .replace("\"sessionId\":\"session-1\"",
                        "\"sessionId\":\"session-2\"");
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                wrongSessionUpdate + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertEquals("", failure.getPartialText());
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
        }
    }

    // 【補足】stopReason の無い turn_complete（不正な終端）は成功扱いにしない。検証前に observer へ配らない
    // （onEvent が 0 回）ことも確認する。不正なイベントで利用者のコードを動かさないため。
    @Test
    void malformedTerminalCannotBecomeSuccess() {
        AtomicInteger rawEvents = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                "id: 1\nevent: turn_complete\ndata: {\"id\":1,\"v\":1,"
                        + "\"type\":\"turn_complete\",\"promptId\":"
                        + "\"prompt-1\",\"data\":{\"sessionId\":"
                        + "\"session-1\",\"promptId\":\"prompt-1\"}}\n\n"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            new PromptObserver() {
                                @Override
                                public void onEvent(DaemonEvent event) {
                                    rawEvents.incrementAndGet();
                                }
                            }).completionFuture().join());
            PromptOutcomeIndeterminateException outcome = assertInstanceOf(
                    PromptOutcomeIndeterminateException.class, failure.getCause());
            assertInstanceOf(DaemonProtocolException.class, outcome.getCause());
            assertEquals(0, rawEvents.get());
        }
    }

    // 【補足】JSON 内に stopReason が 2 回（end_turn と other）ある終端は、パーサーによって解釈が分かれる曖昧な入力。
    // 後勝ちで黙って受け入れず、プロトコル違反として結果不明にすることを検証する。
    @Test
    void duplicateTerminalFieldCannotBecomeSuccess() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                "id: 1\nevent: turn_complete\ndata: {\"id\":1,\"v\":1,"
                        + "\"type\":\"turn_complete\",\"promptId\":"
                        + "\"prompt-1\",\"data\":{\"sessionId\":"
                        + "\"session-1\",\"promptId\":\"prompt-1\","
                        + "\"stopReason\":\"end_turn\","
                        + "\"stopReason\":\"other\"}}\n\n"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join());
            PromptOutcomeIndeterminateException outcome = assertInstanceOf(
                    PromptOutcomeIndeterminateException.class, failure.getCause());
            assertInstanceOf(DaemonProtocolException.class, outcome.getCause());
        }
    }

    // 【補足】別セッション宛ての終端イベントで、自分のプロンプトを完了扱いにしないことを検証する。
    @Test
    void terminalForAnotherSessionCannotCompletePrompt() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEventForSession(1, "session-2")));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join());
            PromptOutcomeIndeterminateException outcome = assertInstanceOf(
                    PromptOutcomeIndeterminateException.class, failure.getCause());
            assertInstanceOf(DaemonProtocolException.class, outcome.getCause());
        }
    }

    // 【補足】toolCallId が null の権限要求（どのツールの許可か分からない）は observer.onPermission に渡さず、
    // 結果不明で失敗させる。利用者が中身の分からない要求を誤って許可するのを防ぐ。
    @Test
    void malformedPermissionRequestFailsClosed() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        String malformedPermission = permissionEvent(1)
                .replace("\"toolCallId\":\"tool-1\"",
                        "\"toolCallId\":null");
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, malformedPermission + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            new PromptObserver() {
                                @Override
                                public void onPermission(PermissionRequest request,
                                        DaemonEvent event) {
                                    fail("Malformed permission must not be dispatched");
                                }
                            }).completionFuture().join());
            PromptOutcomeIndeterminateException outcome = assertInstanceOf(
                    PromptOutcomeIndeterminateException.class, failure.getCause());
            assertInstanceOf(DaemonProtocolException.class, outcome.getCause());
        }
    }

    // 【補足】利用者の observer（onText）が例外を投げた場合、その後に終端が来ても成功扱いにせず結果不明にする。
    // observer がテキストを取りこぼしている以上、利用者から見た結果は完全ではないため。
    @Test
    void observerFailureDoesNotBecomeSuccess() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "hello") + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onText(String text, DaemonEvent event) {
                            throw new IllegalStateException("observer failed");
                        }
                    });
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
        }
    }

    // 【補足】観測タイムアウト（observation timeout = ターン全体を見守る上限時間）100ms に対し、observer が 200ms
    // かかる場合、終端イベントを受け取っていても時間切れとして結果不明になることを検証する。
    // observer の処理時間もタイムアウトに含まれる（遅い observer で上限を超えて待たされない）。
    @Test
    void slowTerminalObserverCannotOutrunObservationTimeout() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptRequest request = PromptRequest.text("go")
                    .withObservationTimeout(Duration.ofMillis(100));
            PromptCall call = session.startPrompt(request, new PromptObserver() {
                @Override
                public void onEvent(DaemonEvent event) {
                    sleep(200);
                }
            });
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
        }
    }

    // 【補足】イベント種別ごとの型付きコールバックへの振り分けと呼び出し順を検証する:
    //   agent_thought_chunk → onThought、tool_call → onTool、_meta.usage 付きチャンク → onUsage、
    //   permission_request → onPermission、そして各イベントの直後に生イベント onEvent が呼ばれる。
    // onPermission 内で respondToPermission("allow_once") を呼ぶと、/permission/request-1 へ optionId が送られることも確認する。
    // 期待順: thought:think, raw:1, tool:tool-1, raw:2, usage:3, raw:3, permission:request-1, raw:4, raw:5
    @Test
    void dispatchesThoughtToolUsagePermissionAndRawEventsInOrder() {
        List<String> calls = new ArrayList<>();
        AtomicReference<String> permissionBody = new AtomicReference<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                updateEvent(1, "agent_thought_chunk",
                        "\"content\":{\"type\":\"text\",\"text\":\"think\"}")
                        + updateEvent(2, "tool_call",
                                "\"toolCallId\":\"tool-1\",\"title\":\"Read\","
                                        + "\"content\":[{\"type\":\"text\","
                                        + "\"text\":\"starting\"}]")
                        + updateEvent(3, "agent_message_chunk",
                                "\"content\":{\"type\":\"text\",\"text\":\"\"},"
                                        + "\"_meta\":{\"usage\":{\"inputTokens\":3}}")
                        + permissionEvent(4) + terminalEvent(5)));
        server.createContext("/session/session-1/permission/request-1", exchange -> {
            permissionBody.set(new String(exchange.getRequestBody().readAllBytes(),
                    StandardCharsets.UTF_8));
            sendJson(exchange, 200, "{}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptObserver observer = new PromptObserver() {
                @Override
                public void onThought(String thought, DaemonEvent event) {
                    calls.add("thought:" + thought);
                }

                @Override
                public void onTool(java.util.Map<String, Object> update,
                        DaemonEvent event) {
                    calls.add("tool:" + update.get("toolCallId"));
                }

                @Override
                public void onUsage(java.util.Map<String, Object> usage,
                        DaemonEvent event) {
                    calls.add("usage:" + usage.get("inputTokens"));
                }

                @Override
                public void onPermission(PermissionRequest request,
                        DaemonEvent event) {
                    calls.add("permission:" + request.getRequestId());
                    assertTrue(session.respondToPermission(request.getRequestId(),
                            PermissionResponse.selected("allow_once")));
                }

                @Override
                public void onEvent(DaemonEvent event) {
                    calls.add("raw:" + event.getId());
                }
            };
            PromptTerminal terminal = session.startPrompt(PromptRequest.text("go"),
                    observer).completionFuture().join();
            assertEquals(PromptTerminal.Kind.COMPLETE, terminal.getKind());
        }
        assertEquals(List.of("thought:think", "raw:1", "tool:tool-1", "raw:2",
                "usage:3", "raw:3", "permission:request-1", "raw:4", "raw:5"),
                calls);
        assertTrue(permissionBody.get().contains("\"optionId\":\"allow_once\""));
    }

    // 【補足】ACP（Agent Client Protocol）の usage_update（コンテキスト使用量 used / 上限 size）を onUsage に 1 回だけ渡すことを検証する。
    // _meta.usage も含まれているが、二重に呼ばない。
    @Test
    void dispatchesAcpUsageUpdateToTypedObserver() {
        AtomicReference<Map<String, Object>> observed = new AtomicReference<>();
        AtomicInteger usageCalls = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                updateEvent(1, "usage_update", "\"used\":12,\"size\":100,"
                        + "\"_meta\":{\"usage\":{\"inputTokens\":3}}")
                        + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTerminal terminal = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onUsage(Map<String, Object> usage,
                                DaemonEvent event) {
                            usageCalls.incrementAndGet();
                            observed.set(usage);
                        }
                    }).completionFuture().join();
            assertEquals(PromptTerminal.Kind.COMPLETE, terminal.getKind());
        }
        assertEquals(12L, ((Number) observed.get().get("used")).longValue());
        assertEquals(100L, ((Number) observed.get().get("size")).longValue());
        assertEquals(1, usageCalls.get());
    }

    // 【補足】_meta.usage がオブジェクトでない（文字列など中身不明の値）場合は onUsage を呼ばずに無視し、
    // ターン自体は正常に完了させる。_meta は拡張用の任意領域なので、ここでは fail closed にしない。
    @Test
    void ignoresOpaqueUsageMetadata() {
        AtomicInteger rawEvents = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                updateEvent(1, "agent_message_chunk",
                        "\"content\":{\"type\":\"text\",\"text\":\"ok\"},"
                                + "\"_meta\":{\"usage\":\"opaque\"}")
                        + updateEvent(2, "agent_thought_chunk",
                                "\"content\":{\"type\":\"text\",\"text\":\"t\"},"
                                        + "\"_meta\":\"opaque\"")
                        + terminalEvent(3)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTerminal terminal = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onUsage(Map<String, Object> usage,
                                DaemonEvent event) {
                            fail("Opaque usage metadata must be ignored");
                        }

                        @Override
                        public void onEvent(DaemonEvent event) {
                            rawEvents.incrementAndGet();
                        }
                    }).completionFuture().join();
            assertEquals(PromptTerminal.Kind.COMPLETE, terminal.getKind());
        }
        assertEquals(3, rawEvents.get());
    }

    // 【補足】SSE 応答が gzip 圧縮されていたら、プロトコル違反（原因）による結果不明にする。
    @Test
    void rejectsCompressedSseResponse() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.getResponseHeaders().set("Content-Encoding", "gzip");
            byte[] body = terminalEvent(1).getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
        }
    }

    // 【補足】"application/nottext/event-stream" のように、部分一致では text/event-stream に見える Content-Type を
    // 誤って受け入れないことを検証する（文字列の contains ではなく正確に判定する必要がある）。
    @Test
    void rejectsLookalikeSseContentType() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type",
                    "application/nottext/event-stream");
            byte[] body = terminalEvent(1).getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
        }
    }

    // 【補足】SSE 購読に 200 以外の成功ステータス（204 No Content）が返ってきたら、プロトコル違反として結果不明にする。
    @Test
    void unexpectedSuccessfulSseStatusIsProtocolFailure() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendNoContent(exchange, 204));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
        }
    }

    // 【補足】終端イベントの外側と data 内で promptId が食い違う場合（conflictingTerminalEvent）、どのプロンプトの
    // 終端か確定できないため結果不明にする。「信頼できる終端（reliable terminal）」と認める条件の 1 つ。
    @Test
    void rejectsConflictingPromptIdsInReliableTerminal() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, conflictingTerminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
        }
    }

    // 【補足】SSE の id: 行が無い終端イベントは、イベント列の中での位置（取りこぼしの有無）を確認できないので
    // 信頼できる終端と認めず結果不明にする。
    @Test
    void rejectsIdlessReliableTerminal() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, "event: turn_complete\ndata: {\"v\":1,"
                        + "\"type\":\"turn_complete\",\"promptId\":"
                        + "\"prompt-1\",\"data\":{\"promptId\":"
                        + "\"prompt-1\",\"stopReason\":\"end_turn\"}}\n\n"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> session.startPrompt(PromptRequest.text("go"),
                            PromptObserver.NOOP).completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
        }
    }

    // 【補足】SDK が知らない新種のイベント（future_event）は、data の形が想定外（promptId が数値）でも
    // 失敗させず onEvent にそのまま渡す。デーモンが新しいイベントを追加しても古い SDK が壊れないための前方互換性。
    @Test
    void toleratesOpaqueDataOnUnknownEvent() {
        List<String> observed = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                "id: 1\nevent: future_event\ndata: {\"id\":1,\"v\":1,"
                        + "\"type\":\"future_event\",\"promptId\":"
                        + "\"prompt-1\",\"data\":{\"promptId\":42}}\n\n"
                        + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTerminal terminal = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onEvent(DaemonEvent event) {
                            observed.add(event.getType());
                        }
                    }).completionFuture().join();
            assertEquals(PromptTerminal.Kind.COMPLETE, terminal.getKind());
        }
        assertEquals(List.of("future_event", "turn_complete"), observed);
    }

    // 【補足】state_resync_required（クライアントの状態をやり直す必要がある = 取りこぼし発生）を受けたら、
    // そのプロンプトの結果は不明として例外にする。メッセージにイベント名が含まれることも確認する。
    @Test
    void sessionFailureEventMakesOutcomeIndeterminate() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                "event: state_resync_required\ndata: {\"v\":1,\"type\":"
                        + "\"state_resync_required\",\"data\":{}}\n\n"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertTrue(failure.getMessage().contains("state_resync_required"));
        }
    }

    // 【補足】購読者向けの制御フレーム（slow_client_warning = 読み取りが遅い警告、replay_complete = 再送完了）は
    // id を持たない合成イベントだが、エラーにせず onEvent に順番どおり渡すことを検証する。
    @Test
    void dispatchesSubscriberControlFramesAsRawEvents() {
        List<String> observed = new ArrayList<>();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                syntheticEvent("slow_client_warning")
                        + syntheticEvent("replay_complete")
                        + terminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTerminal terminal = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onEvent(DaemonEvent event) {
                            observed.add(event.getType());
                        }
                    }).completionFuture().join();
            assertEquals(PromptTerminal.Kind.COMPLETE, terminal.getKind());
        }
        assertEquals(List.of("slow_client_warning", "replay_complete",
                "turn_complete"), observed);
    }

    // 【補足】ハートビート（コメント行）だけ送って終端が来ない状況で観測タイムアウト（150ms）が切れた場合:
    //   - 上限時間内に結果不明の例外で戻る
    //   - サーバーへ cancel は送らない（cancels=0）
    // 「SDK 側で待つのをやめた」だけで、サーバー側のターンを勝手に止めない設計であることを確認する。
    @Test
    void localObservationTimeoutDoesNotSendCancel() {
        AtomicInteger cancels = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            exchange.getResponseBody().write(": heartbeat\n\n"
                    .getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
        });
        server.createContext("/session/session-1/cancel", exchange -> {
            cancels.incrementAndGet();
            sendNoContent(exchange, 204);
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptRequest request = PromptRequest.text("go")
                    .withObservationTimeout(Duration.ofMillis(150));
            long started = System.nanoTime();
            assertThrows(PromptOutcomeIndeterminateException.class,
                    () -> session.promptText(request));
            assertTrue(Duration.ofNanos(System.nanoTime() - started).toMillis() < TIMEOUT_UPPER_BOUND_MILLIS);
        }
        assertEquals(0, cancels.get());
    }

    // 【補足】SSE 接続のレスポンスヘッダーすら返ってこない（ハンドシェイクで停止）場合も、観測タイムアウトで打ち切れることを検証する。
    @Test
    void localObservationTimeoutAlsoBoundsSseHandshake() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            try {
                Thread.sleep(TIMEOUT_FIXTURE_STALL_MILLIS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                exchange.close();
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptRequest request = PromptRequest.text("go")
                    .withObservationTimeout(Duration.ofMillis(150));
            long started = System.nanoTime();
            assertThrows(PromptOutcomeIndeterminateException.class,
                    () -> session.promptText(request));
            assertTrue(Duration.ofNanos(System.nanoTime() - started).toMillis() < TIMEOUT_UPPER_BOUND_MILLIS);
        }
    }

    // 【補足】プロンプト受付応答がヘッダー（202）と本文 1 バイト "{" だけ送って止まった場合を検証する:
    //   - 要求タイムアウトで打ち切られ、PromptAdmissionUnknownException（受付されたか不明）になる
    //   - 再送はしない（prompts=1）。受付済みかもしれない要求を再送すると二重実行になる
    //   - 受付不明の間は同じセッションで次のプロンプトを始められない（PromptAlreadyActiveException）
    @Test
    void requestTimeoutBoundsStalledAdmissionResponseBody() {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            prompts.incrementAndGet();
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(202, 100);
            exchange.getResponseBody().write('{');
            exchange.getResponseBody().flush();
            sleep(TIMEOUT_FIXTURE_STALL_MILLIS);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .requestTimeout(STALLED_RESPONSE_REQUEST_TIMEOUT).build();
                DaemonSessionClient session = daemon.createSession()) {
            long started = System.nanoTime();
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            assertInstanceOf(PromptAdmissionUnknownException.class,
                    failure.getCause());
            assertThrows(PromptAlreadyActiveException.class,
                    () -> session.startPrompt(
                            PromptRequest.text("unsafe-reuse"),
                            PromptObserver.NOOP));
            assertTrue(Duration.ofNanos(System.nanoTime() - started).toMillis() < TIMEOUT_UPPER_BOUND_MILLIS);
        }
        assertEquals(1, prompts.get());
    }

    // 【補足】SSE 購読が 503 を返し、そのエラー本文の送信途中で止まった場合も、エラー本文の読み取りに
    // 要求タイムアウトが効いて上限時間内に戻ることを検証する（再接続回数 0 に設定）。
    @Test
    void requestTimeoutBoundsStalledSseErrorBody() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            exchange.sendResponseHeaders(503, 100);
            exchange.getResponseBody().write('{');
            exchange.getResponseBody().flush();
            sleep(TIMEOUT_FIXTURE_STALL_MILLIS);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .requestTimeout(STALLED_RESPONSE_REQUEST_TIMEOUT)
                .maximumReconnectAttempts(0).build();
                DaemonSessionClient session = daemon.createSession()) {
            long started = System.nanoTime();
            assertThrows(PromptOutcomeIndeterminateException.class,
                    () -> session.promptText("go"));
            assertTrue(Duration.ofNanos(System.nanoTime() - started).toMillis() < TIMEOUT_UPPER_BOUND_MILLIS);
        }
    }

    // 【補足】無通信監視（SSE idle timeout = 500ms）は「完成したフレーム」ではなく「受信したバイト」で進捗を判定する
    // ことを検証する。終端イベントを 8 バイトずつ 50ms 間隔で送ると、全体では約 1 秒かかるが、バイトは途切れず届くので
    // タイムアウトせず COMPLETE になるはず。
    @Test
    void slowSseLineBytesKeepIdleWatchdogAlive() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            byte[] bytes = terminalEvent(1).getBytes(StandardCharsets.UTF_8);
            for (int offset = 0; offset < bytes.length; offset += 8) {
                int count = Math.min(8, bytes.length - offset);
                exchange.getResponseBody().write(bytes, offset, count);
                exchange.getResponseBody().flush();
                sleep(50);
            }
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        // The event needs about a second of 50ms steps to arrive, so a watchdog
        // that only saw whole frames would still expire well inside the run.
        // イベントが届くまでに 50 ms 刻みで約 1 秒かかる。フレームが完成してから
        // しか進捗を把握しない監視タイマーなら、実行中に十分な余裕をもって期限切れになる。
        try (DaemonClient daemon = clientBuilder()
                .promptObservationTimeout(Duration.ofSeconds(15))
                .sseIdleTimeout(Duration.ofMillis(500)).build();
                DaemonSessionClient session = daemon.createSession()) {
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    session.promptText("go").getTerminal().getKind());
        }
    }

    // 【補足】turn_error は「ターンがエラーで終わった」と確定できる信頼できる終端。結果不明ではなく
    // PromptTurnException（終端種別 ERROR）として投げ、それまでの部分テキストも取得できることを検証する。
    @Test
    void turnErrorIsReliableButPromptTextThrowsTurnFailure() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                textEvent(1, "partial") + errorTerminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTurnException failure = assertThrows(PromptTurnException.class,
                    () -> session.promptText("go"));
            assertEquals(PromptTerminal.Kind.ERROR, failure.getTerminal().getKind());
            assertEquals("partial", failure.getPartialText());
        }
    }

    // 【補足】期限切れ（prompt_deadline_exceeded）の turn_error は確定した終端なので、PromptTurnException の後も
    // 同じセッションで次のプロンプト（prompt-2）を実行できることを検証する。偽サーバーは Last-Event-ID で
    // 1 回目と 2 回目の購読を見分けて別々の終端を返している。DaemonServeE2ETest の同名テストの単体版。
    @Test
    void deadlineTerminalIsReliableAndSessionRemainsReusable() {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            int prompt = prompts.incrementAndGet();
            sendJson(exchange, 202, "{\"promptId\":\"prompt-" + prompt
                    + "\",\"lastEventId\":" + (prompt - 1) + "}");
        });
        server.createContext("/session/session-1/events", exchange -> {
            String cursor = exchange.getRequestHeaders().getFirst("Last-Event-ID");
            if ("0".equals(cursor)) {
                sendSse(exchange, errorTerminalEvent(1, "prompt-1",
                        "prompt_deadline_exceeded",
                        "prompt exceeded the 50ms deadline"));
            } else {
                sendSse(exchange, terminalEventForPrompt(2, "prompt-2"));
            }
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTurnException failure = assertThrows(PromptTurnException.class,
                    () -> session.promptText(PromptRequest.builder()
                            .addText("slow")
                            .deadline(Duration.ofMillis(50))
                            .build()));
            assertEquals("prompt_deadline_exceeded",
                    failure.getTerminal().getCode());
            assertEquals("prompt-1", failure.getTerminal().getPromptId());

            PromptTextResult followUp = session.promptText("continue");
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    followUp.getTerminal().getKind());
            assertEquals("prompt-2", followUp.getTerminal().getPromptId());
        }
        assertEquals(2, prompts.get());
    }

    // 【補足】セッション破棄時はまず session_closed の turn_error、その後にセッション終了イベントが届く。
    // 先に届いた確定終端（turn_error）を優先し、後続のセッション失敗で結果不明に上書きしないことを検証する。
    @Test
    void teardownTerminalWinsOverFollowingSessionFailure() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> sendSse(exchange,
                errorTerminalEvent(1, "prompt-1", "session_closed",
                        "session closed before the prompt completed")
                        + sessionClosedEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTurnException failure = assertThrows(PromptTurnException.class,
                    () -> session.promptText("go"));
            assertEquals("session_closed", failure.getTerminal().getCode());
            assertEquals(PromptTerminal.Kind.ERROR,
                    failure.getTerminal().getKind());
        }
    }

    // 【補足】キャンセルされたターンは stopReason=cancelled の turn_complete（種別 COMPLETE）として返り、
    // 例外にはならず、利用者は getStopReason() でキャンセルだったと判別できることを検証する。
    @Test
    void cancelledTurnCompleteIsReliableAndExposesStopReason() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1, "prompt-1", "cancelled")));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptTextResult result = session.promptText("go");
            assertEquals("", result.getText());
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    result.getTerminal().getKind());
            assertEquals("cancelled", result.getTerminal().getStopReason());
        }
    }

    // 【補足】promptText(request, maxBytes) の第 2 引数は集めるテキストの上限バイト数。"hello"（5 バイト）が
    // 上限 4 を超えたら、終端を待たずに PromptContentLimitException にする（メモリを無制限に使わないため）。
    @Test
    void enforcesTextCollectionLimitBeforeReliableTerminal() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "hello") + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptContentLimitException failure = assertThrows(
                    PromptContentLimitException.class,
                    () -> session.promptText(PromptRequest.text("go"), 4));
            assertEquals(4, failure.getMaximumBytes());
        }
    }

    // 【補足】絵文字（U+1F600）は Java の String では 2 つの char（サロゲートペア）、UTF-8 では 4 バイト。
    // 前半と後半が別々のイベントで届いても、結合後の UTF-8 バイト数（4）で上限 3 を判定し、
    // 部分テキストに壊れた半端な文字を入れない（空文字になる）ことを検証する。
    @Test
    void countsUtf8BytesAcrossSplitSurrogatePairs() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "\\uD83D")
                        + textEvent(2, "\\uDE00") + terminalEvent(3)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptContentLimitException failure = assertThrows(
                    PromptContentLimitException.class,
                    () -> session.promptText(PromptRequest.text("go"), 3));
            assertEquals(3, failure.getMaximumBytes());
            assertEquals("", failure.getPartialText());
        }
    }

    // 【補足】サロゲートの前半だけが届き、次に普通の文字 "b" が来た（ペアにならなかった）場合でも、
    // 部分テキストは上限 1 バイト以内の "a" に収まることを検証する。
    @Test
    void keepsPartialTextBoundedWhenSplitSurrogateIsUnpaired() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "a\\uD83D")
                        + textEvent(2, "b") + terminalEvent(3)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptContentLimitException failure = assertThrows(
                    PromptContentLimitException.class,
                    () -> session.promptText(PromptRequest.text("go"), 1));
            assertEquals("a", failure.getPartialText());
            assertEquals(1, failure.getPartialText()
                    .getBytes(StandardCharsets.UTF_8).length);
        }
    }

    // 【補足】サロゲート前半で終わったテキストの後に ID が飛んだ終端（1 → 3）が来た場合、上限超過ではなく
    // 「結果不明」が優先されることを検証する。部分テキストの後処理（半端な文字の除去）で例外の種類が変わってはいけない。
    @Test
    void preservesIndeterminateOutcomeWhenFinalizingBoundedPartialText() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "a\\uD83D")
                        + terminalEvent(3)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptOutcomeIndeterminateException failure = assertThrows(
                    PromptOutcomeIndeterminateException.class,
                    () -> session.promptText(PromptRequest.text("go"), 1));
            assertEquals("a", failure.getPartialText());
            assertEquals(1, failure.getPartialText()
                    .getBytes(StandardCharsets.UTF_8).length);
            assertInstanceOf(DaemonProtocolException.class,
                    failure.getCause().getCause());
            assertThrows(PromptAlreadyActiveException.class,
                    () -> session.startPrompt(
                            PromptRequest.text("unsafe-reuse"),
                            PromptObserver.NOOP));
        }
    }

    // 【補足】1 セッションで同時に実行できるプロンプトは 1 つ。1 つ目が終わらない（keep-alive だけ届く）うちに
    // 2 つ目を startPrompt すると、通信せず即座に PromptAlreadyActiveException になることを検証する。
    @Test
    void rejectsSecondLocalPromptUntilFirstSettles() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            exchange.getResponseBody().write(": keep-alive\n\n"
                    .getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            session.startPrompt(PromptRequest.text("first"), PromptObserver.NOOP);
            assertThrows(PromptAlreadyActiveException.class,
                    () -> session.startPrompt(PromptRequest.text("second"),
                            PromptObserver.NOOP));
        }
    }

    // 【補足】クライアント全体の同時プロンプト数上限（maximumConcurrentPrompts=1）を検証する。
    // session-1 のプロンプト実行中に session-2 でプロンプトを始めると、デーモンへ要求を送る前に
    // （secondPromptRequests=0）DaemonClientCapacityException で受付・完了の両 Future が失敗する。
    // 1 つ目は影響を受けず、ストリーム解放後に COMPLETE になる。
    @Test
    void rejectsClientWidePromptCapacityBeforeMutation() throws Exception {
        server.removeContext("/session");
        AtomicInteger created = new AtomicInteger();
        server.createContext("/session", exchange -> {
            int number = created.incrementAndGet();
            sendJson(exchange, 200, sessionJson("session-" + number,
                    "client-" + number));
        });
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        CountDownLatch streamOpened = new CountDownLatch(1);
        CountDownLatch releaseStream = new CountDownLatch(1);
        server.createContext("/session/session-1/events", exchange -> {
            streamOpened.countDown();
            await(releaseStream);
            sendSse(exchange, terminalEvent(1));
        });
        AtomicInteger secondPromptRequests = new AtomicInteger();
        server.createContext("/session/session-2/prompt", exchange -> {
            secondPromptRequests.incrementAndGet();
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-2\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/detach", noContent());
        server.createContext("/session/session-2/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1).build();
                DaemonSessionClient first = daemon.createSession();
                DaemonSessionClient second = daemon.createSession()) {
            PromptCall running = first.startPrompt(PromptRequest.text("first"),
                    PromptObserver.NOOP);
            assertEquals("prompt-1",
                    running.acceptanceFuture().join().getPromptId());
            assertTrue(streamOpened.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));

            PromptCall rejected = second.startPrompt(PromptRequest.text("second"),
                    PromptObserver.NOOP);
            CompletionException admissionFailure = assertThrows(
                    CompletionException.class,
                    () -> rejected.acceptanceFuture().join());
            CompletionException completionFailure = assertThrows(
                    CompletionException.class,
                    () -> rejected.completionFuture().join());
            assertInstanceOf(DaemonClientCapacityException.class,
                    admissionFailure.getCause());
            assertInstanceOf(DaemonClientCapacityException.class,
                    completionFailure.getCause());
            assertEquals(0, secondPromptRequests.get());

            releaseStream.countDown();
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    running.completionFuture().join().getKind());
        } finally {
            releaseStream.countDown();
        }
    }

    // 【補足】detach 要求に対してサーバーが応答せず接続を切ると、close() は DetachOutcomeUnknownException（切断できたか不明）。
    // 2 回目の close() では detach を再送しない（detaches=1）。その後 destroySession() は DELETE /session/{id} を使う。
    // detach には X-Qwen-Client-Id が付くことも確認する。
    @Test
    void closeAttemptsDetachOnlyOnceAndDestroyUsesDelete() {
        AtomicInteger detaches = new AtomicInteger();
        AtomicInteger deletes = new AtomicInteger();
        AtomicReference<String> detachClientId = new AtomicReference<>();
        server.createContext("/session/session-1/detach", exchange -> {
            detaches.incrementAndGet();
            detachClientId.set(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Client-Id"));
            exchange.close();
        });
        server.createContext("/session/session-1", exchange -> {
            if ("DELETE".equals(exchange.getRequestMethod())) {
                deletes.incrementAndGet();
                sendNoContent(exchange, 204);
                return;
            }
            sendJson(exchange, 404, "{}");
        });

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            assertThrows(DetachOutcomeUnknownException.class, session::close);
            session.close();
            session.destroySession();
        }
        assertEquals(1, detaches.get());
        assertEquals(1, deletes.get());
        assertEquals("client-1", detachClientId.get());
    }

    // 【補足】DaemonClient.close() は全セッションの detach を試み、複数失敗したら 1 つ目を本体の例外、
    // 残りを suppressed（Java の Throwable.addSuppressed で添付される副次例外）として全て保持することを検証する。
    @Test
    void clientClosePreservesEverySessionDetachFailure() {
        AtomicInteger detaches = new AtomicInteger();
        server.createContext("/session/session-1/detach", exchange -> {
            detaches.incrementAndGet();
            exchange.close();
        });

        DaemonClient daemon = newClient();
        daemon.createSession();
        daemon.createSession();
        DetachOutcomeUnknownException failure = assertThrows(
                DetachOutcomeUnknownException.class, daemon::close);
        assertEquals(1, failure.getSuppressed().length);
        assertEquals(2, detaches.get());
    }

    // 【補足】detach 済み（クライアント ID が無効になった）後の destroySession() は X-Qwen-Client-Id を付けずに送り、
    // 当該セッションの 404（既に存在しない）は「削除済み」とみなして成功扱いにすることを検証する。
    @Test
    void destroyAfterDetachOmitsRetiredClientIdAndAcceptsNotFound() {
        AtomicReference<String> deleteClientId = new AtomicReference<>();
        server.createContext("/session/session-1/detach", noContent());
        server.createContext("/session/session-1", exchange -> {
            deleteClientId.set(exchange.getRequestHeaders()
                    .getFirst("X-Qwen-Client-Id"));
            sendJson(exchange, 404,
                    "{\"error\":\"not found\",\"sessionId\":\"session-1\"}");
        });

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            session.detach();
            session.destroySession();
        }
        assertEquals(null, deleteClientId.get());
    }

    // 【補足】code=session_closing（このセッションは既に終了処理中）の 404 も、破棄の目的は達成済みとして成功扱いにする。
    @Test
    void destroyAcceptsAlreadyClosingForCurrentSession() {
        server.createContext("/session/session-1", exchange ->
                sendJson(exchange, 404,
                        "{\"error\":\"closing\",\"code\":\"session_closing\",\"sessionId\":\"session-1\"}"));

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            session.destroySession();
        }
    }

    // 【補足】sessionId を含まない汎用の 404（"route not found" = URL 自体が無い、プロキシ設定ミス等）は
    // 「削除済み」と誤解せず DaemonHttpException にする。どの 404 かを本文で区別している。
    @Test
    void destroyDoesNotTreatGenericNotFoundAsAlreadyDeleted() {
        server.createContext("/session/session-1", exchange ->
                sendJson(exchange, 404, "{\"error\":\"route not found\"}"));

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            DaemonHttpException failure = assertThrows(
                    DaemonHttpException.class, session::destroySession);
            assertEquals(404, failure.getStatusCode());
        }
    }

    // 【補足】状態変更要求（ここでは権限応答）が 200 でも本文が不正な UTF-8 なら、反映されたか判断できないので
    // MutationOutcomeUnknownException（変更結果不明）にする。
    @Test
    void malformedSuccessfulMutationResponseIsOutcomeUnknown() {
        server.createContext("/session/session-1/permission/request-1", exchange -> {
            byte[] bytes = {(byte) 0xC3, (byte) 0x28};
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            MutationOutcomeUnknownException failure = assertThrows(
                    MutationOutcomeUnknownException.class,
                    () -> session.respondToPermission("request-1",
                            PermissionResponse.cancelled()));
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】権限要求が既に解決済み（別クライアントが応答した等）の 404 なら、例外ではなく false を返す。
    // よくある競合なので、ターンの観測を止めるほどのエラーにはしない。
    @Test
    void permissionResponseReportsAlreadyResolvedWithoutStoppingObservation() {
        server.createContext("/session/session-1/permission/request-1", exchange ->
                sendJson(exchange, 404,
                        "{\"error\":\"already resolved\","
                                + "\"sessionId\":\"session-1\","
                                + "\"requestId\":\"request-1\"}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            assertTrue(!session.respondToPermission("request-1",
                    PermissionResponse.cancelled()));
        }
    }

    // 【補足】一方、requestId を含まない汎用 404 は「解決済み」とみなさず DaemonHttpException にする。
    @Test
    void permissionResponseRejectsGenericNotFound() {
        server.createContext("/session/session-1/permission/request-1", exchange ->
                sendJson(exchange, 404, "{\"error\":\"route not found\"}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            DaemonHttpException failure = assertThrows(DaemonHttpException.class,
                    () -> session.respondToPermission("request-1",
                            PermissionResponse.cancelled()));
            assertEquals(404, failure.getStatusCode());
        }
    }

    // 【補足】権限応答に想定外の成功ステータス（200 ではなく 202 Accepted = 非同期受付）が返ったら、
    // 反映済みと断定できないので変更結果不明にする。
    @Test
    void unexpectedSuccessfulMutationStatusIsOutcomeUnknown() {
        server.createContext("/session/session-1/permission/request-1", exchange ->
                sendJson(exchange, 202, "{}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            MutationOutcomeUnknownException failure = assertThrows(
                    MutationOutcomeUnknownException.class,
                    () -> session.respondToPermission("request-1",
                            PermissionResponse.cancelled()));
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】503 / 408 / 502 / 504 はプロキシやタイムアウトで返ることが多く、「サーバーが処理したかどうか」が
    // 分からない曖昧なステータス。権限応答・キャンセル・ハートビート・破棄のいずれでも変更結果不明として扱い、
    // 自動リトライしない（各 1 回ずつ、合計 requests=4）ことを検証する。
    @Test
    void ambiguousHttpMutationStatusesAreOutcomeUnknown() {
        AtomicInteger requests = new AtomicInteger();
        server.createContext("/session/session-1/permission/request-1", exchange -> {
            requests.incrementAndGet();
            sendJson(exchange, 503, "{\"error\":\"unavailable\"}");
        });
        server.createContext("/session/session-1/cancel", exchange -> {
            requests.incrementAndGet();
            sendJson(exchange, 408, "{\"error\":\"timeout\"}");
        });
        server.createContext("/session/session-1/heartbeat", exchange -> {
            requests.incrementAndGet();
            sendJson(exchange, 502, "{\"error\":\"bad gateway\"}");
        });
        server.createContext("/session/session-1", exchange -> {
            requests.incrementAndGet();
            sendJson(exchange, 504, "{\"error\":\"gateway timeout\"}");
        });

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            assertAmbiguousHttpMutation(() -> session.respondToPermission(
                    "request-1", PermissionResponse.cancelled()), 503);
            assertAmbiguousHttpMutation(session::cancelActivePrompt, 408);
            assertAmbiguousHttpMutation(session::heartbeat, 502);
            assertAmbiguousHttpMutation(session::destroySession, 504);
        }
        assertEquals(4, requests.get());
    }

    // 【補足】detach の曖昧ステータス（503）は専用の DetachOutcomeUnknownException（原因に HTTP 503）になり、
    // 2 回目の close() でも再送しないことを検証する。
    @Test
    void ambiguousDetachHttpStatusIsSpecializedAndNotRetried() {
        AtomicInteger detaches = new AtomicInteger();
        server.createContext("/session/session-1/detach", exchange -> {
            detaches.incrementAndGet();
            sendJson(exchange, 503, "{\"error\":\"unavailable\"}");
        });

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            DetachOutcomeUnknownException failure = assertThrows(
                    DetachOutcomeUnknownException.class, session::close);
            DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                    failure.getCause());
            assertEquals(503, cause.getStatusCode());
            session.close();
        }
        assertEquals(1, detaches.get());
    }

    // 【補足】400 のような確定的なエラー（明らかに処理されていない）は、本文が不正 UTF-8 でも読み取りで落ちずに
    // DaemonHttpException（ステータス 400）として報告することを検証する。
    @Test
    void definitiveHttpErrorToleratesMalformedErrorText() {
        server.createContext("/session/session-1/permission/request-1", exchange -> {
            byte[] bytes = {(byte) 0xC3, (byte) 0x28};
            exchange.sendResponseHeaders(400, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            DaemonHttpException failure = assertThrows(DaemonHttpException.class,
                    () -> session.respondToPermission("request-1",
                            PermissionResponse.cancelled()));
            assertEquals(400, failure.getStatusCode());
        }
    }

    // 【補足】セッション作成に 200 以外の成功ステータス（201）が返ったら、作成結果不明（SessionCreationOutcomeUnknownException）にする。
    @Test
    void unexpectedSuccessfulCreateStatusIsOutcomeUnknown() {
        server.removeContext("/session");
        server.createContext("/session", exchange ->
                sendJson(exchange, 201, sessionJson()));

        try (DaemonClient daemon = newClient()) {
            SessionCreationOutcomeUnknownException failure = assertThrows(
                    SessionCreationOutcomeUnknownException.class,
                    daemon::createSession);
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】作成要求への 408（Request Timeout）は作成されたか不明なので結果不明とし、再送しない（creates=1）。
    @Test
    void requestTimeoutHttpCreateFailureIsOutcomeUnknown() {
        server.removeContext("/session");
        AtomicInteger creates = new AtomicInteger();
        server.createContext("/session", exchange -> {
            creates.incrementAndGet();
            sendJson(exchange, 408, "{\"error\":\"request timeout\"}");
        });

        try (DaemonClient daemon = newClient()) {
            SessionCreationOutcomeUnknownException failure = assertThrows(
                    SessionCreationOutcomeUnknownException.class,
                    daemon::createSession);
            DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                    failure.getCause());
            assertEquals(408, cause.getStatusCode());
        }
        assertEquals(1, creates.get());
    }

    // 【補足】作成応答の clientId が書式違反（空白を含む）なら、セッションは作られたかもしれないが使えないので結果不明にする。
    @Test
    void malformedCreatedClientIdIsOutcomeUnknown() {
        server.removeContext("/session");
        server.createContext("/session", exchange -> sendJson(exchange, 200,
                sessionJson("session-1", "invalid client id")));

        try (DaemonClient daemon = newClient()) {
            SessionCreationOutcomeUnknownException failure = assertThrows(
                    SessionCreationOutcomeUnknownException.class,
                    daemon::createSession);
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】プロンプト受付の応答待ち中に session.close() を呼んだ場合、close は受付が確定するまで待ち、
    // それから detach することを検証する。先に detach すると、受付されたプロンプトの持ち主がいなくなる。
    // 100ms 待っても close が終わらず detach も 0 回 → 受付を解放 → close 完了・detach 1 回、を確認する。
    @Test
    void closeWaitsForInFlightAdmissionBeforeDetaching() throws Exception {
        CountDownLatch admissionStarted = new CountDownLatch(1);
        CountDownLatch releaseAdmission = new CountDownLatch(1);
        AtomicInteger detaches = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            admissionStarted.countDown();
            await(releaseAdmission);
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1)));
        server.createContext("/session/session-1/detach", exchange -> {
            detaches.incrementAndGet();
            sendNoContent(exchange, 204);
        });

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            assertTrue(admissionStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture<Void> close = CompletableFuture.runAsync(session::close);
            Thread.sleep(100);
            assertTrue(!close.isDone());
            assertEquals(0, detaches.get());
            releaseAdmission.countDown();
            close.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            assertEquals("prompt-1",
                    call.acceptanceFuture().join().getPromptId());
        }
        assertEquals(1, detaches.get());
    }

    // 【補足】acceptanceFuture に利用者が登録した継続処理（thenRun）が止まったままでも、セッションの
    // ライフサイクル用ロックを握っていないので close() は完了できることを検証する。
    // CompletableFuture の継続は完了させたスレッド上で同期的に動くことがあるため、SDK がロック内で Future を
    // 完了させると、利用者コードがロックを握ったまま走ってデッドロックの原因になる。close 後のプロンプトは結果不明になる。
    @Test
    void acceptanceContinuationDoesNotHoldSessionLifecycleLock() throws Exception {
        CountDownLatch admissionStarted = new CountDownLatch(1);
        CountDownLatch releaseAdmission = new CountDownLatch(1);
        CountDownLatch continuationEntered = new CountDownLatch(1);
        CountDownLatch releaseContinuation = new CountDownLatch(1);
        CountDownLatch eventsOpened = new CountDownLatch(1);
        CountDownLatch releaseEvents = new CountDownLatch(1);
        server.createContext("/session/session-1/prompt", exchange -> {
            admissionStarted.countDown();
            await(releaseAdmission);
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            exchange.getResponseBody().write(
                    "retry: 0\n\n".getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
            eventsOpened.countDown();
            await(releaseEvents);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            assertTrue(admissionStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture<Void> continuation = call.acceptanceFuture()
                    .thenRun(() -> {
                        continuationEntered.countDown();
                        await(releaseContinuation);
                    });
            releaseAdmission.countDown();
            assertTrue(continuationEntered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            assertTrue(eventsOpened.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture<Void> close = CompletableFuture.runAsync(session::close);
            try {
                close.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            } finally {
                releaseContinuation.countDown();
                releaseEvents.countDown();
            }
            continuation.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
        } finally {
            releaseAdmission.countDown();
            releaseContinuation.countDown();
            releaseEvents.countDown();
        }
    }

    // 【補足】受付 Future の継続の中で completionFuture().join()（完了まで待つ）を呼んでも、イベント観測が
    // その継続と同じスレッドで動いていないので、デッドロックせず完了まで進むことを検証する。
    @Test
    void acceptanceContinuationWaitingForTerminalCannotBlockObservation()
            throws Exception {
        CountDownLatch admissionStarted = new CountDownLatch(1);
        CountDownLatch releaseAdmission = new CountDownLatch(1);
        server.createContext("/session/session-1/prompt", exchange -> {
            admissionStarted.countDown();
            await(releaseAdmission);
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            assertTrue(admissionStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture<Void> continuation = call.acceptanceFuture()
                    .thenRun(() -> call.completionFuture().join());
            releaseAdmission.countDown();
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    call.completionFuture().get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS).getKind());
            continuation.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
        } finally {
            releaseAdmission.countDown();
        }
    }

    /** Finite while the builder validates it, NaN once the admission body
     *
     * ビルダーでの検証時には有限値だが、受付要求の本文をエンコードする
     * 時点では NaN になる。ビルダーが受け付けてもエンコードできない内容を表す。
     * is encoded: content the builder accepted that still cannot encode.
     *
     * 【補足】次のテスト専用の細工した Number。finite フラグを builder 通過後に false にすると、
     * JSON に書けない NaN に変わる。「事前検証は通ったが送信直前のエンコードで失敗する」状況を作るため。 */
    private static final class FlippingNumber extends Number {
        private volatile boolean finite = true;

        @Override
        public int intValue() {
            return 0;
        }

        @Override
        public long longValue() {
            return 0;
        }

        @Override
        public float floatValue() {
            return (float) doubleValue();
        }

        @Override
        public double doubleValue() {
            return finite ? 1.5 : Double.NaN;
        }
    }

    // 【補足】エンコードできない本文（NaN を含む）は、デーモンに送られず（promptRequests=0）IllegalArgumentException で
    // 受付失敗となる。送っていないことが確実なので「結果不明」にはせず、プロンプト枠も解放され、
    // 次のプロンプトは普通に実行できることを検証する。
    @Test
    void bodyThatCannotEncodeNeverReachesTheDaemonAndFreesThePromptSlot() {
        AtomicInteger promptRequests = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            promptRequests.incrementAndGet();
            exchange.getRequestBody().readAllBytes();
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "hello") + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder().build();
                DaemonSessionClient session = daemon.createSession()) {
            FlippingNumber number = new FlippingNumber();
            PromptRequest request = PromptRequest.builder()
                    .addContent(Map.of("type", "custom", "value", number))
                    .build();
            number.finite = false;
            PromptCall call = session.startPrompt(request, PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture()
                            .orTimeout(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS)
                            .join());
            assertInstanceOf(IllegalArgumentException.class, failure.getCause());
            assertEquals(0, promptRequests.get());
            // Nothing was dispatched, so nothing holds the session's single
            // prompt slot: the next prompt is admitted, not refused locally.
            // 一度も送信していないので、セッションに一つしかないプロンプト枠は
            // 空いている。次のプロンプトはローカルで拒否されず、受け付けられる。
            assertEquals("hello", session.promptText("say hello").getText());
            assertEquals(1, promptRequests.get());
        }
    }

    // 【補足】受付が 400 で失敗した場合、受付 Future の継続（handle）の中で completionFuture().join() を呼んでも
    // 固まらず、completionFuture も同じ DaemonHttpException で失敗することを検証する。
    // 受付失敗時、SDK は完了 Future も（継続が戻るのを待たずに）失敗させなければならない。
    @Test
    void failedAdmissionContinuationWaitingForTerminalCannotBlockFailure()
            throws Exception {
        CountDownLatch admissionStarted = new CountDownLatch(1);
        CountDownLatch releaseAdmission = new CountDownLatch(1);
        server.createContext("/session/session-1/prompt", exchange -> {
            admissionStarted.countDown();
            await(releaseAdmission);
            sendJson(exchange, 400, "{\"error\":\"rejected\"}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            assertTrue(admissionStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture<Void> continuation = call.acceptanceFuture()
                    .handle((ignored, failure) -> {
                        assertTrue(failure != null);
                        assertThrows(
                                CompletionException.class,
                                () -> call.completionFuture().join());
                        return null;
                    });
            releaseAdmission.countDown();
            CompletionException terminalFailure = assertThrows(
                    CompletionException.class,
                    () -> call.completionFuture()
                            .orTimeout(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS).join());
            assertInstanceOf(DaemonHttpException.class,
                    terminalFailure.getCause());
            continuation.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
        } finally {
            releaseAdmission.countDown();
        }
    }

    // 【補足】同時実行上限 1 のクライアントで、1 つ目の完了 Future の継続（thenCompose）から 2 つ目を開始できることを検証する。
    // 完了を通知する時点で枠（capacity）が既に解放されていないと、2 つ目が上限超過で拒否されてしまう。
    @Test
    void terminalContinuationCanStartNextPromptAtClientCapacity()
            throws Exception {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            int prompt = prompts.incrementAndGet();
            sendJson(exchange, 202, "{\"promptId\":\"prompt-" + prompt
                    + "\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEventForPrompt(1,
                        "prompt-" + prompts.get())));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall first = session.startPrompt(PromptRequest.text("one"),
                    PromptObserver.NOOP);
            CompletableFuture<PromptTerminal> second = first.completionFuture()
                    .thenCompose(ignored -> session.startPrompt(
                            PromptRequest.text("two"), PromptObserver.NOOP)
                            .completionFuture());
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    second.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS).getKind());
            assertEquals(2, prompts.get());
        }
    }

    // 【補足】完了通知（publication）を受け取る利用者の継続処理がブロックし続けると、通知待ちが無制限に溜まり得る。
    // それに対する「上限付きの背圧（bounded backpressure）」を検証する。手順:
    //   1. session-1 で 2 回プロンプトを完了させ、それぞれの完了継続をブロックさせる（未処理の通知が溜まる）
    //   2. 3 回目（final）は終端イベントの observer 内でブロックさせる
    //   3. この状態で session-2 から開始すると、1 回目は capacity 不足で拒否されるが、その失敗通知も滞留に加わり
    //      まだ完了しない（isDone=false）。2 回目は【推測】滞留中の通知が上限に達しているため、
    //      startPrompt 自体が即座に DaemonClientCapacityException を投げる
    //   4. いずれもデーモンには送られない（rejectedPromptRequests=0）
    //   5. ブロックを解放すると final は COMPLETE、拒否された呼び出しは capacity 例外で完了する
    @Test
    void blockedTerminalContinuationsApplyBoundedPublicationBackpressure()
            throws Exception {
        AtomicInteger prompts = new AtomicInteger();
        AtomicInteger sessions = new AtomicInteger();
        AtomicInteger rejectedPromptRequests = new AtomicInteger();
        CountDownLatch releaseContinuations = new CountDownLatch(1);
        CountDownLatch finalTerminalObserved = new CountDownLatch(1);
        CountDownLatch releaseFinalObserver = new CountDownLatch(1);
        List<CompletableFuture<Void>> continuations = new ArrayList<>();
        server.removeContext("/session");
        server.createContext("/session", exchange -> {
            int session = sessions.incrementAndGet();
            sendJson(exchange, 200, sessionJson("session-" + session,
                    "client-" + session));
        });
        server.createContext("/session/session-1/prompt", exchange -> {
            int prompt = prompts.incrementAndGet();
            sendJson(exchange, 202, "{\"promptId\":\"prompt-" + prompt
                    + "\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEventForPrompt(1,
                        "prompt-" + prompts.get())));
        server.createContext("/session/session-2/prompt", exchange -> {
            rejectedPromptRequests.incrementAndGet();
            sendJson(exchange, 202,
                    "{\"promptId\":\"unexpected\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/detach", noContent());
        server.createContext("/session/session-2/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build();
                DaemonSessionClient session = daemon.createSession();
                DaemonSessionClient secondSession = daemon.createSession()) {
            try {
                for (int index = 0; index < 2; index++) {
                    CountDownLatch continuationEntered = new CountDownLatch(1);
                    PromptCall call = session.startPrompt(
                            PromptRequest.text("blocking-" + index),
                            PromptObserver.NOOP);
                    continuations.add(call.completionFuture().thenRun(() -> {
                        continuationEntered.countDown();
                        await(releaseContinuations);
                    }));
                    assertTrue(continuationEntered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                }
                PromptCall finalCall = session.startPrompt(
                        PromptRequest.text("final"), new PromptObserver() {
                            @Override
                            public void onEvent(DaemonEvent event) {
                                if ("turn_complete".equals(event.getType())) {
                                    finalTerminalObserved.countDown();
                                    await(releaseFinalObserver);
                                }
                            }
                        });
                CompletableFuture<PromptTerminal> finalCompletion =
                        finalCall.completionFuture();
                assertTrue(finalTerminalObserved.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                PromptCall capacityRejected = secondSession.startPrompt(
                        PromptRequest.text("capacity-rejected"),
                        PromptObserver.NOOP);
                assertThrows(DaemonClientCapacityException.class,
                        () -> secondSession.startPrompt(
                                PromptRequest.text("publication-rejected"),
                                PromptObserver.NOOP));
                assertEquals(0, rejectedPromptRequests.get());
                assertTrue(!finalCompletion.isDone());
                assertTrue(!capacityRejected.completionFuture().isDone());
                releaseFinalObserver.countDown();
                releaseContinuations.countDown();
                assertEquals(PromptTerminal.Kind.COMPLETE,
                        finalCompletion.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS).getKind());
                CompletionException rejection = assertThrows(
                        CompletionException.class,
                        () -> capacityRejected.completionFuture().join());
                assertInstanceOf(DaemonClientCapacityException.class,
                        rejection.getCause());
            } finally {
                releaseFinalObserver.countDown();
                releaseContinuations.countDown();
            }
            for (CompletableFuture<Void> continuation : continuations) {
                continuation.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            }
        } finally {
            releaseFinalObserver.countDown();
            releaseContinuations.countDown();
        }
        assertEquals(3, prompts.get());
    }

    // 【補足】完了 Future の継続の中から DaemonClient.close() を呼んでも、close が「その継続自身の終了」を待って
    // 自己デッドロックしないことを検証する。
    @Test
    void completionContinuationCanCloseClientWithoutWaitingOnItself()
            throws Exception {
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        DaemonClient daemon = newClient();
        try {
            DaemonSessionClient session = daemon.createSession();
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            call.completionFuture().thenRun(daemon::close)
                    .get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
        } finally {
            daemon.close();
        }
    }

    // 【補足】受付待ちの最中に別スレッドで DaemonClient.close() を走らせた場合でも、受付 Future の継続
    // （中で completionFuture().join() を待つ）が close のスレッド上で同期実行されて close を止めないこと、
    // つまり Future の完了通知が非同期のまま保たれることを検証する。最終的に完了 Future も必ず完了する。
    @Test
    void clientCloseRacingAdmissionKeepsFuturePublicationAsynchronous()
            throws Exception {
        CountDownLatch admissionStarted = new CountDownLatch(1);
        CountDownLatch releaseAdmission = new CountDownLatch(1);
        server.createContext("/session/session-1/prompt", exchange -> {
            admissionStarted.countDown();
            await(releaseAdmission);
            sendJson(exchange, 202,
                    "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
        });
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build();
        try {
            DaemonSessionClient session = daemon.createSession();
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            assertTrue(admissionStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            CompletableFuture<Void> continuation = call.acceptanceFuture()
                    .handle((ignored, failure) -> {
                        try {
                            call.completionFuture().join();
                        } catch (CompletionException expected) {
                            assertTrue(expected.getCause() != null);
                        }
                        return null;
                    });
            CompletableFuture<Void> closing =
                    CompletableFuture.runAsync(daemon::close);
            releaseAdmission.countDown();
            closing.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            continuation.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
            assertTrue(call.completionFuture().isDone());
        } finally {
            releaseAdmission.countDown();
            daemon.close();
        }
    }

    // 【補足】DaemonClient.close() はセッションを 1 つずつ detach していく（sweep）。1 つ目の detach を止めている間に、
    // まだ detach されていない（未 sweep の）もう一方のセッションを使おうとした場合を検証する:
    //   - startPrompt は受付・完了とも失敗し、プロンプト要求は送られない
    //   - cancel / heartbeat / 権限応答は IllegalStateException で、要求は送られない（mutationRequests=0）
    // close が始まった時点でクライアント全体が「閉鎖中」になり、新しい操作を受け付けないことが狙い。
    @Test
    void clientCloseRejectsPromptFromSessionNotYetSwept() throws Exception {
        AtomicInteger created = new AtomicInteger();
        AtomicInteger promptRequests = new AtomicInteger();
        AtomicInteger mutationRequests = new AtomicInteger();
        AtomicReference<String> detachingSession = new AtomicReference<>();
        CountDownLatch detachStarted = new CountDownLatch(1);
        CountDownLatch releaseDetach = new CountDownLatch(1);
        server.removeContext("/session");
        server.createContext("/session", exchange -> {
            int session = created.incrementAndGet();
            sendJson(exchange, 200, sessionJson("session-" + session,
                    "client-" + session));
        });
        for (int session = 1; session <= 2; session++) {
            String sessionId = "session-" + session;
            String clientId = "client-" + session;
            server.createContext("/session/" + sessionId + "/prompt", exchange -> {
                promptRequests.incrementAndGet();
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}");
            });
            server.createContext("/session/" + sessionId + "/events", exchange ->
                    sendSse(exchange, terminalEventForSession(1, sessionId)));
            server.createContext("/session/" + sessionId + "/cancel", exchange -> {
                mutationRequests.incrementAndGet();
                sendNoContent(exchange, 204);
            });
            server.createContext("/session/" + sessionId + "/heartbeat", exchange -> {
                mutationRequests.incrementAndGet();
                sendJson(exchange, 200, "{\"sessionId\":\"" + sessionId
                        + "\",\"clientId\":\"" + clientId
                        + "\",\"lastSeenAt\":1}");
            });
            server.createContext("/session/" + sessionId
                    + "/permission/request-1", exchange -> {
                        mutationRequests.incrementAndGet();
                        sendJson(exchange, 200, "{\"accepted\":true}");
                    });
            server.createContext("/session/" + sessionId + "/detach", exchange -> {
                detachingSession.compareAndSet(null, sessionId);
                detachStarted.countDown();
                await(releaseDetach);
                sendNoContent(exchange, 204);
            });
        }

        DaemonClient daemon = newClient();
        try {
            DaemonSessionClient first = daemon.createSession();
            DaemonSessionClient second = daemon.createSession();
            CompletableFuture<Void> closing =
                    CompletableFuture.runAsync(daemon::close);
            assertTrue(detachStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            DaemonSessionClient unswept = "session-1".equals(
                    detachingSession.get()) ? second : first;
            PromptCall rejected = unswept.startPrompt(
                    PromptRequest.text("too-late"), PromptObserver.NOOP);
            assertThrows(CompletionException.class,
                    () -> rejected.acceptanceFuture().join());
            assertThrows(CompletionException.class,
                    () -> rejected.completionFuture().join());
            assertEquals(0, promptRequests.get());
            assertThrows(IllegalStateException.class, unswept::cancelActivePrompt);
            assertThrows(IllegalStateException.class, unswept::heartbeat);
            assertThrows(IllegalStateException.class,
                    () -> unswept.respondToPermission("request-1",
                            PermissionResponse.cancelled()));
            assertEquals(0, mutationRequests.get());
            releaseDetach.countDown();
            closing.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS);
        } finally {
            releaseDetach.countDown();
            daemon.close();
        }
    }

    // 【補足】observer（onText）の実行中に session.close() でプロンプトが止められても、completionFuture は
    // observer が戻るまで完了しないことを検証する。完了後に observer がまだ動いていると、利用者は
    // 「終わったはずなのにコールバックが呼ばれる」状況に遭遇してしまう。最終結果は結果不明。
    @Test
    void stoppedPromptCompletesOnlyAfterObserverExits() throws Exception {
        CountDownLatch observerEntered = new CountDownLatch(1);
        CountDownLatch releaseObserver = new CountDownLatch(1);
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, textEvent(1, "partial") + terminalEvent(2)));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient()) {
            DaemonSessionClient session = daemon.createSession();
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    new PromptObserver() {
                        @Override
                        public void onText(String text, DaemonEvent event) {
                            observerEntered.countDown();
                            awaitUninterruptibly(releaseObserver);
                        }
                    });
            assertTrue(observerEntered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            session.close();
            assertTrue(!call.completionFuture().isDone());
            releaseObserver.countDown();
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.completionFuture().join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
        }
    }

    // 【補足】ハートビート（クライアントが生きていることをデーモンに定期通知する仕組み。途絶えると切断扱い）は、
    // デーモンが client_heartbeat 機能を広告している場合だけ自動送信する。非対応なら 20ms 間隔設定でも 0 回であることを検証する。
    @Test
    void automaticHeartbeatRequiresAdvertisedCapability() throws Exception {
        AtomicInteger heartbeats = new AtomicInteger();
        server.removeContext("/capabilities");
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\",\"features\":["
                        + "\"session_scope_override\"],"
                        + "\"transports\":[\"rest\"]}"));
        server.createContext("/session/session-1/heartbeat", exchange -> {
            heartbeats.incrementAndGet();
            sendJson(exchange, 200,
                    "{\"sessionId\":\"session-1\",\"lastSeenAt\":1}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .heartbeatInterval(Duration.ofMillis(20)).build();
                DaemonSessionClient session = daemon.createSession()) {
            Thread.sleep(100);
            assertEquals(0, heartbeats.get());
        }
    }

    // 【補足】自動ハートビートが実際に送られ、手動の heartbeat() も結果を返し、session.close() 後は
    // 自動送信が止まる（100ms 待っても回数が増えない）ことを検証する。止まらないとタイマーが漏れ続ける。
    @Test
    void automaticHeartbeatStopsWithSession() throws Exception {
        AtomicInteger heartbeats = new AtomicInteger();
        server.createContext("/session/session-1/heartbeat", exchange -> {
            int count = heartbeats.incrementAndGet();
            sendJson(exchange, 200, "{\"sessionId\":\"session-1\","
                    + "\"clientId\":\"client-1\",\"lastSeenAt\":" + count + "}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .heartbeatInterval(Duration.ofMillis(30)).build()) {
            DaemonSessionClient session = daemon.createSession();
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(ASYNC_WAIT_SECONDS);
            while (heartbeats.get() == 0 && System.nanoTime() < deadline) {
                Thread.sleep(10);
            }
            assertTrue(heartbeats.get() > 0);
            HeartbeatResult result = session.heartbeat();
            assertEquals("session-1", result.getSessionId());
            session.close();
            int afterClose = heartbeats.get();
            Thread.sleep(100);
            assertEquals(afterClose, heartbeats.get());
        }
    }

    // 【補足】ハートビート応答の clientId が自分と違う（別クライアントの生存を更新した可能性）なら、変更結果不明にする。
    @Test
    void heartbeatRejectsMismatchedClientIdentity() {
        server.createContext("/session/session-1/heartbeat", exchange ->
                sendJson(exchange, 200, "{\"sessionId\":\"session-1\","
                        + "\"clientId\":\"another-client\",\"lastSeenAt\":1}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            MutationOutcomeUnknownException failure = assertThrows(
                    MutationOutcomeUnknownException.class, session::heartbeat);
            assertInstanceOf(DaemonProtocolException.class, failure.getCause());
        }
    }

    // 【補足】6 セッションの自動ハートビートのうち最初の 4 件をサーバー側で止めた状態（送信スレッドが埋まる）で:
    //   - 待ち行列にいる 5 番目のセッションの close() が、ハートビートの詰まりに引きずられず即座に終わる
    //   - 解放後、待っていた残りのセッションのハートビートも送られる（特定セッションだけが飢餓状態にならない = 公平）
    // ことを検証する。
    @Test
    void queuedHeartbeatsAreFairAndDoNotDelayClose() throws Exception {
        server.removeContext("/session");
        AtomicInteger created = new AtomicInteger();
        server.createContext("/session", exchange -> {
            int number = created.incrementAndGet();
            sendJson(exchange, 200, sessionJson("session-" + number,
                    "client-" + number));
        });
        CountDownLatch fourRunning = new CountDownLatch(4);
        CountDownLatch releaseHeartbeats = new CountDownLatch(1);
        AtomicInteger heartbeats = new AtomicInteger();
        for (int number = 1; number <= 6; number++) {
            String sessionId = "session-" + number;
            String clientId = "client-" + number;
            server.createContext("/session/" + sessionId + "/heartbeat",
                    exchange -> {
                        int count = heartbeats.incrementAndGet();
                        if (count <= 4) {
                            fourRunning.countDown();
                            await(releaseHeartbeats);
                        }
                        sendJson(exchange, 200, "{\"sessionId\":\""
                                + sessionId + "\",\"clientId\":\""
                                + clientId + "\",\"lastSeenAt\":1}");
                    });
            server.createContext("/session/" + sessionId + "/detach",
                    noContent());
        }

        try (DaemonClient daemon = clientBuilder()
                .heartbeatInterval(Duration.ofMillis(20)).build()) {
            List<DaemonSessionClient> sessions = new ArrayList<>();
            try {
                for (int number = 0; number < 6; number++) {
                    sessions.add(daemon.createSession());
                }
                assertTrue(fourRunning.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                long started = System.nanoTime();
                sessions.get(4).close();
                assertTrue(Duration.ofNanos(System.nanoTime() - started)
                        .toMillis() < NON_BLOCKING_UPPER_BOUND_MILLIS);
                releaseHeartbeats.countDown();
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(ASYNC_WAIT_SECONDS);
                while (heartbeats.get() < 5 && System.nanoTime() < deadline) {
                    Thread.sleep(10);
                }
                assertTrue(heartbeats.get() >= 5);
            } finally {
                releaseHeartbeats.countDown();
                for (DaemonSessionClient session : sessions) {
                    session.close();
                }
            }
        }
    }

    // 【補足】session-1 のハートビートがサーバー側で止まっていても、session-2 のプロンプトの観測タイムアウト（200ms）が
    // 予定どおり発火して結果不明で完了することを検証する。ハートビートとタイムアウト判定が同じスケジューラーを
    // 共有していても、片方の詰まりがもう片方を遅らせてはいけない。
    @Test
    void blockedHeartbeatDoesNotDelayPromptObservationTimeout() throws Exception {
        server.removeContext("/session");
        AtomicInteger created = new AtomicInteger();
        server.createContext("/session", exchange -> {
            int number = created.incrementAndGet();
            sendJson(exchange, 200, sessionJson("session-" + number,
                    "client-" + number));
        });
        CountDownLatch heartbeatEntered = new CountDownLatch(1);
        CountDownLatch releaseHeartbeat = new CountDownLatch(1);
        CountDownLatch streamOpened = new CountDownLatch(1);
        CountDownLatch releaseStream = new CountDownLatch(1);
        server.createContext("/session/session-1/heartbeat", exchange -> {
            heartbeatEntered.countDown();
            await(releaseHeartbeat);
            sendJson(exchange, 200, "{\"sessionId\":\"session-1\","
                    + "\"clientId\":\"client-1\",\"lastSeenAt\":1}");
        });
        server.createContext("/session/session-2/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-2/events", exchange -> {
            exchange.getResponseHeaders().set("Content-Type",
                    "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            exchange.getResponseBody().write(": heartbeat\n\n"
                    .getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
            streamOpened.countDown();
            await(releaseStream);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());
        server.createContext("/session/session-2/detach", noContent());

        try (DaemonClient daemon = clientBuilder()
                .heartbeatInterval(Duration.ofMillis(50))
                .maximumReconnectAttempts(0)
                .build()) {
            DaemonSessionClient first = daemon.createSession();
            DaemonSessionClient second = daemon.createSession();
            CompletableFuture<Void> manualHeartbeat = CompletableFuture.runAsync(
                    first::heartbeat);
            try {
                assertTrue(heartbeatEntered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                Thread.sleep(100);
                PromptCall call = second.startPrompt(PromptRequest.builder()
                        .addText("go")
                        .observationTimeout(Duration.ofMillis(200))
                        .build(), PromptObserver.NOOP);
                assertTrue(streamOpened.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                CountDownLatch completed = new CountDownLatch(1);
                call.completionFuture().whenComplete((outcome, failure) ->
                        completed.countDown());
                assertTrue(completed.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                CompletionException failure = assertThrows(
                        CompletionException.class,
                        () -> call.completionFuture().join());
                assertInstanceOf(PromptOutcomeIndeterminateException.class,
                        failure.getCause());
            } finally {
                releaseHeartbeat.countDown();
                releaseStream.countDown();
                manualHeartbeat.join();
            }
        }
    }

    // 【補足】ストリームの close はブロックし得る（ネットワーク状態次第）ので、closeStreamAsync() で別ワーカーに逃がす。
    // 1 つ目の close が止まっていても、スケジューラー上のタスクは進み、2 つ目のストリームも閉じられることを検証する。
    // daemon.scheduler() / closeStreamAsync() はパッケージ内からのみ見えるテスト用の入口。
    @Test
    void streamCloseDoesNotBlockScheduler() throws Exception {
        CountDownLatch firstCloseEntered = new CountDownLatch(1);
        CountDownLatch releaseFirstClose = new CountDownLatch(1);
        CountDownLatch timerDispatchedSecondClose = new CountDownLatch(1);
        CountDownLatch secondStreamClosed = new CountDownLatch(1);
        InputStream first = new ByteArrayInputStream(new byte[0]) {
            @Override
            public void close() {
                firstCloseEntered.countDown();
                awaitUninterruptibly(releaseFirstClose);
            }
        };
        InputStream second = new ByteArrayInputStream(new byte[0]) {
            @Override
            public void close() throws IOException {
                secondStreamClosed.countDown();
                super.close();
            }
        };

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(2)
                .build()) {
            try {
                daemon.scheduler().execute(() -> daemon.closeStreamAsync(first));
                assertTrue(firstCloseEntered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                daemon.scheduler().execute(() -> {
                    daemon.closeStreamAsync(second);
                    timerDispatchedSecondClose.countDown();
                });
                assertTrue(timerDispatchedSecondClose.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
                assertTrue(secondStreamClosed.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            } finally {
                releaseFirstClose.countDown();
            }
        }
    }

    // 【補足】非同期 close で発生した IOException を握りつぶさず、返り値の Future の失敗として報告することを検証する。
    @Test
    void streamCloseFailureIsReported() {
        InputStream stream = new ByteArrayInputStream(new byte[0]) {
            @Override
            public void close() throws IOException {
                throw new IOException("close failed");
            }
        };

        try (DaemonClient daemon = newClient()) {
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> daemon.closeStreamAsync(stream).join());
            assertInstanceOf(IOException.class, failure.getCause());
        }
    }

    // 【補足】以下 3 テストは assertStoppedPromptSettlesWithBlockedClose() のパラメーター違い:
    //   - SSE 正常応答中に観測タイムアウトで止める
    //   - SSE がエラー応答（503）の本文途中で止まった状態で観測タイムアウト
    //   - SSE 正常応答中に session.close() で止める
    @Test
    void observationTimeoutSettlesWhileStreamCloseWorkerIsBlocked()
            throws Exception {
        assertStoppedPromptSettlesWithBlockedClose(200, false);
    }

    @Test
    void observationTimeoutSettlesWhileErrorBodyCloseWorkerIsBlocked()
            throws Exception {
        assertStoppedPromptSettlesWithBlockedClose(503, false);
    }

    @Test
    void sessionCloseSettlesWhileStreamCloseWorkerIsBlocked()
            throws Exception {
        assertStoppedPromptSettlesWithBlockedClose(200, true);
    }

    // 【補足】共通手順:
    //   1. 先に blocker ストリームの非同期 close を走らせ、close 用ワーカーを塞ぐ
    //   2. プロンプトを開始し、SSE（またはエラー本文）が途中まで届いた状態で止める
    //   3. 観測タイムアウト or session.close() でプロンプトを停止させる
    //   4. ストリームを閉じる処理が詰まっていても、completionFuture は結果不明で完了する（close 完了を待たない）
    //   5. タイムアウトの場合は、サーバー側でまだ動いている可能性があるので同セッションの再利用は拒否される
    private void assertStoppedPromptSettlesWithBlockedClose(int status,
            boolean closeSession) throws Exception {
        CountDownLatch blockerCloseEntered = new CountDownLatch(1);
        CountDownLatch releaseBlockerClose = new CountDownLatch(1);
        CountDownLatch streamOpened = new CountDownLatch(1);
        CountDownLatch releaseStream = new CountDownLatch(1);
        InputStream blocker = new ByteArrayInputStream(new byte[0]) {
            @Override
            public void close() {
                blockerCloseEntered.countDown();
                awaitUninterruptibly(releaseBlockerClose);
            }
        };
        server.createContext("/session/session-1/prompt", exchange ->
                sendJson(exchange, 202,
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange -> {
            String contentType = status == 200
                    ? "text/event-stream" : "application/json";
            String partialBody = status == 200
                    ? ": keep-alive\n\n" : "{\"error\":\"partial";
            exchange.getResponseHeaders().set("Content-Type", contentType);
            exchange.sendResponseHeaders(status, 0);
            exchange.getResponseBody().write(
                    partialBody.getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
            streamOpened.countDown();
            await(releaseStream);
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build();
        try {
            daemon.closeStreamAsync(blocker);
            assertTrue(blockerCloseEntered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            DaemonSessionClient session = daemon.createSession();
            PromptCall call = session.startPrompt(PromptRequest.builder()
                    .addText("go")
                    .observationTimeout(closeSession
                            ? Duration.ofSeconds(30) : Duration.ofMillis(200))
                    .build(), PromptObserver.NOOP);
            assertTrue(streamOpened.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            if (closeSession) {
                session.close();
            }
            CompletionException failure = assertThrows(
                    CompletionException.class,
                    () -> call.completionFuture().orTimeout(
                            ASYNC_WAIT_SECONDS, TimeUnit.SECONDS).join());
            assertInstanceOf(PromptOutcomeIndeterminateException.class,
                    failure.getCause());
            if (!closeSession) {
                assertThrows(PromptAlreadyActiveException.class,
                        () -> session.startPrompt(
                                PromptRequest.text("unsafe-reuse"),
                                PromptObserver.NOOP));
            }
        } finally {
            releaseBlockerClose.countDown();
            releaseStream.countDown();
            daemon.close();
        }
    }

    // 【補足】以下 2 つは DaemonClient の内部メソッド submit(task, afterCompletion, afterCapacityRelease, streamCleanup)
    // を直接呼ぶテスト。streamCleanup はストリーム後片付けの完了を表す Future。
    // ここでは、前のタスクの後片付けが未完了（pendingCleanup が完了しない）でもプロンプト枠は解放され、
    // 同時実行上限 1 でも次のタスクを開始できることを検証する。後片付けの遅れで次の実行を止めないため。
    @Test
    void pendingStreamCleanupDoesNotBlockNextPromptAdmission()
            throws Exception {
        CompletableFuture<Void> pendingCleanup = new CompletableFuture<>();
        CountDownLatch released = new CountDownLatch(1);
        CountDownLatch nextStarted = new CountDownLatch(1);

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build()) {
            daemon.submit(() -> { }, () -> { }, released::countDown,
                    () -> pendingCleanup);
            assertTrue(released.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));

            daemon.submit(nextStarted::countDown, () -> { }, () -> { },
                    () -> CompletableFuture.completedFuture(null));
            assertTrue(nextStarted.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
        } finally {
            pendingCleanup.complete(null);
        }
    }

    // 【補足】ただし未完了の後片付けが無制限に溜まるのは困る。2 件溜まった状態で 3 件目を submit すると、
    // タスクを実行せず（rejectedTaskRuns=0）DaemonClientCapacityException で拒否する（背圧）。
    // 1 件目の後片付けが完了すれば、再び submit できるようになる。
    @Test
    void stalledStreamCleanupAppliesBackpressureBeforePromptExecution()
            throws Exception {
        CompletableFuture<Void> firstCleanup = new CompletableFuture<>();
        CompletableFuture<Void> secondCleanup = new CompletableFuture<>();
        CountDownLatch firstReleased = new CountDownLatch(1);
        CountDownLatch secondReleased = new CountDownLatch(1);
        AtomicInteger rejectedTaskRuns = new AtomicInteger();

        try (DaemonClient daemon = clientBuilder()
                .maximumConcurrentPrompts(1)
                .build()) {
            daemon.submit(() -> { }, () -> { }, firstReleased::countDown,
                    () -> firstCleanup);
            assertTrue(firstReleased.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
            daemon.submit(() -> { }, () -> { }, secondReleased::countDown,
                    () -> secondCleanup);
            assertTrue(secondReleased.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));

            assertThrows(DaemonClientCapacityException.class,
                    () -> daemon.submit(rejectedTaskRuns::incrementAndGet,
                            () -> { }, () -> { },
                            () -> CompletableFuture.completedFuture(null)));
            assertEquals(0, rejectedTaskRuns.get());

            firstCleanup.complete(null);
            CountDownLatch recovered = new CountDownLatch(1);
            daemon.submit(() -> { }, () -> { }, recovered::countDown,
                    () -> CompletableFuture.completedFuture(null));
            assertTrue(recovered.await(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS));
        } finally {
            firstCleanup.complete(null);
            secondCleanup.complete(null);
        }
    }

    // 【補足】プロンプト要求は届いたが応答が返らず接続が切れた場合（応答喪失）、受付不明にして再送しない（prompts=1）。
    // HTTP クライアントの自動リトライで同じプロンプトが 2 回実行されるのを防ぐための重要な検証。
    @Test
    void doesNotRetryPromptWhenAdmissionResponseIsLost() {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            prompts.incrementAndGet();
            exchange.close();
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            assertInstanceOf(PromptAdmissionUnknownException.class,
                    failure.getCause());
        }
        assertEquals(1, prompts.get());
    }

    // 【補足】一般には再試行可能とされる 502 でも、プロンプトはプロキシの向こうで受付済みかもしれないので
    // 受付不明（原因に HTTP 502）とし、再送せず、セッションの再利用も禁止することを検証する。
    @Test
    void retryableHttpPromptFailureIsAdmissionUnknownAndNotRetried() {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            prompts.incrementAndGet();
            sendJson(exchange, 502, "{\"error\":\"bad gateway\"}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            PromptAdmissionUnknownException admissionFailure = assertInstanceOf(
                    PromptAdmissionUnknownException.class, failure.getCause());
            DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                    admissionFailure.getCause());
            assertEquals(502, cause.getStatusCode());
            assertThrows(PromptAlreadyActiveException.class,
                    () -> session.startPrompt(
                            PromptRequest.text("unsafe-reuse"),
                            PromptObserver.NOOP));
        }
        assertEquals(1, prompts.get());
    }

    // 【補足】上と同じ 502 で本文が gzip 圧縮されていても、圧縮エラーではなく同じ「受付不明（HTTP 502）」として扱うことを検証する。
    @Test
    void compressedRetryableHttpPromptFailureIsAdmissionUnknownAndNotRetried() {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            prompts.incrementAndGet();
            sendEncodedJson(exchange, 502, "gzip",
                    "{\"error\":\"bad gateway\"}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            PromptAdmissionUnknownException admissionFailure = assertInstanceOf(
                    PromptAdmissionUnknownException.class, failure.getCause());
            DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                    admissionFailure.getCause());
            assertEquals(502, cause.getStatusCode());
            assertThrows(PromptAlreadyActiveException.class,
                    () -> session.startPrompt(
                            PromptRequest.text("unsafe-reuse"),
                            PromptObserver.NOOP));
        }
        assertEquals(1, prompts.get());
    }

    // 【補足】受付成功（202）の応答が gzip 圧縮で読めない場合、受理された可能性が高いが内容を確認できないので受付不明にする。
    @Test
    void compressedPromptAdmissionIsOutcomeUnknown() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendEncodedJson(exchange, 202, "gzip",
                        "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            PromptAdmissionUnknownException admissionFailure = assertInstanceOf(
                    PromptAdmissionUnknownException.class, failure.getCause());
            assertInstanceOf(DaemonProtocolException.class,
                    admissionFailure.getCause());
        }
    }

    // 【補足】確定的な拒否（409 Conflict）は圧縮本文で読めなくても「拒否された」ことは確かなので、DaemonHttpException（409）のまま。
    // 本文の代わりに "unsupported Content-Encoding" という説明が入る。
    @Test
    void compressedDefinitivePromptRejectionRemainsHttpError() {
        server.createContext("/session/session-1/prompt", exchange ->
                sendEncodedJson(exchange, 409, "gzip",
                        "{\"error\":\"conflict\"}"));
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                    failure.getCause());
            assertEquals(409, cause.getStatusCode());
            assertTrue(cause.getResponseBody().contains(
                    "unsupported Content-Encoding"));
        }
    }

    // 【補足】429（キュー満杯）は「受け付けなかった」と確定できる拒否なので、受付・完了の両 Future が DaemonHttpException で失敗し、
    // プロンプト枠は解放される。そのため利用者が改めて startPrompt（再試行）することはできる（prompts=2）。
    @Test
    void definitivePromptRejectionRemainsHttpError() {
        AtomicInteger prompts = new AtomicInteger();
        server.createContext("/session/session-1/prompt", exchange -> {
            prompts.incrementAndGet();
            sendJson(exchange, 429, "{\"error\":\"queue full\"}");
        });
        server.createContext("/session/session-1/detach", noContent());

        try (DaemonClient daemon = newClient();
                DaemonSessionClient session = daemon.createSession()) {
            PromptCall call = session.startPrompt(PromptRequest.text("go"),
                    PromptObserver.NOOP);
            CompletionException failure = assertThrows(CompletionException.class,
                    () -> call.acceptanceFuture().join());
            DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                    failure.getCause());
            assertEquals(429, cause.getStatusCode());
            assertThrows(CompletionException.class,
                    () -> call.completionFuture().join());

            PromptCall retry = session.startPrompt(PromptRequest.text("retry"),
                    PromptObserver.NOOP);
            CompletionException retryFailure = assertThrows(
                    CompletionException.class,
                    () -> retry.acceptanceFuture().join());
            assertEquals(429, assertInstanceOf(DaemonHttpException.class,
                    retryFailure.getCause()).getStatusCode());
        }
        assertEquals(2, prompts.get());
    }

    // 【補足】ハートビート間隔や無通信タイムアウトに極端に大きな Duration を渡しても、ナノ秒・ミリ秒変換で
    // オーバーフロー例外にならず上限値に丸め（saturate）て、通常どおり動作することを検証する。
    @Test
    void saturatesOversizedHeartbeatAndIdleDurations() {
        server.createContext("/session/session-1/prompt", exchange -> sendJson(exchange,
                202, "{\"promptId\":\"prompt-1\",\"lastEventId\":0}"));
        server.createContext("/session/session-1/events", exchange ->
                sendSse(exchange, terminalEvent(1)));
        server.createContext("/session/session-1/detach", noContent());

        Duration oversized = Duration.ofSeconds(Long.MAX_VALUE);
        try (DaemonClient daemon = clientBuilder()
                .heartbeatInterval(oversized)
                .sseIdleTimeout(oversized)
                .build();
                DaemonSessionClient session = daemon.createSession()) {
            assertEquals(PromptTerminal.Kind.COMPLETE,
                    session.promptText("go").getTerminal().getKind());
        }
    }

    // 【補足】ここから下はテスト用ヘルパー。
    //   - newClient() / clientBuilder(): 偽デーモンに向けた、テスト用タイムアウト・ハートビート無効・再接続 2 回のクライアント
    //   - assertAmbiguousHttpMutation(): 操作が指定 HTTP ステータスを原因とする MutationOutcomeUnknownException になることを確認
    //   - sendXxx(): 偽デーモンの応答送信（本文なし / JSON / 圧縮 JSON / SSE）
    //   - sessionJson()・各種 xxxEvent(): 応答 JSON や SSE フレーム文字列の組み立て
    //   - sleep() / await() / awaitUninterruptibly(): 割り込み例外を内部で処理する待機ユーティリティ
    private DaemonClient newClient() {
        return clientBuilder().build();
    }

    private static void assertAmbiguousHttpMutation(Runnable mutation,
            int expectedStatus) {
        MutationOutcomeUnknownException failure = assertThrows(
                MutationOutcomeUnknownException.class, mutation::run);
        DaemonHttpException cause = assertInstanceOf(DaemonHttpException.class,
                failure.getCause());
        assertEquals(expectedStatus, cause.getStatusCode());
    }

    private DaemonClient.Builder clientBuilder() {
        return DaemonClient.builder()
                .baseUri(baseUri)
                .connectTimeout(CONNECT_TIMEOUT)
                .requestTimeout(REQUEST_TIMEOUT)
                .promptObservationTimeout(OBSERVATION_TIMEOUT)
                .sseIdleTimeout(IDLE_TIMEOUT)
                .heartbeatInterval(Duration.ZERO)
                .maximumReconnectAttempts(2);
    }

    private static HttpHandler noContent() {
        return exchange -> sendNoContent(exchange, 204);
    }

    /**
     * Sends a body-less response and ends the connection with it. On Java 11
     * the JDK's own HTTP server drops the connection after a response that
     * carries no body, while the Java 11 HttpClient keeps that same connection
     * in its pool; whichever request reuses it next reads EOF before any
     * response byte and fails with "HTTP/1.1 header parser received no bytes".
     * Marking these responses non-persistent keeps the client from pooling a
     * connection the fixture is about to drop. Newer JDKs do this in neither
     * role, and neither does the daemon the fixture stands in for.
     *
     * 本文のない応答を送って接続を終了する。Java 11 では、JDK の HTTP サーバーは本文の
     * ない応答を返すと接続を閉じるが、同じ JDK の HttpClient はその接続をプールに
     * 残す。その接続を次に再利用するリクエストは応答を 1 バイトも受け取る前に EOF に
     * 達し、「HTTP/1.1 header parser received no bytes」で失敗する。こうした
     * 応答では接続を継続しないと明示し、テストサーバーが閉じる接続をクライアントが
     * プールに戻さないようにする。新しい JDK ではサーバー側にもクライアント側に
     * もこの挙動はなく、このテストサーバーが模しているデーモンでも起きない。
     */
    private static void sendNoContent(HttpExchange exchange, int status)
            throws IOException {
        exchange.getResponseHeaders().set("Connection", "close");
        exchange.sendResponseHeaders(status, -1);
        exchange.close();
    }

    private static void sendJson(HttpExchange exchange, int status, String body)
            throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }

    private static void sendEncodedJson(HttpExchange exchange, int status,
            String contentEncoding, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Content-Encoding", contentEncoding);
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }

    private static void sendSse(HttpExchange exchange, String events)
            throws IOException {
        sendSseWithEpoch(exchange, events, null);
    }

    // 【補足】SSE 本文の先頭に "retry: 0" を付けるのは、接続が切れたときにクライアントが待たずに即再接続するようにして
    // テストを速くするため。epoch が null でなければ X-Qwen-Event-Epoch ヘッダーも付ける。
    private static void sendSseWithEpoch(HttpExchange exchange, String events,
            String epoch) throws IOException {
        byte[] bytes = ("retry: 0\n\n" + events).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
        exchange.getResponseHeaders().set("Connection", "close");
        if (epoch != null) {
            exchange.getResponseHeaders().set("X-Qwen-Event-Epoch", epoch);
        }
        exchange.sendResponseHeaders(200, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }

    private static String sessionJson() {
        return sessionJson("session-1", "client-1");
    }

    private static String sessionJson(String sessionId, String clientId) {
        return "{\"sessionId\":\"" + sessionId
                + "\",\"workspaceCwd\":\"/tmp/work\","
                + "\"attached\":false,\"clientId\":\"" + clientId + "\"}";
    }

    private static String textEvent(long id, String text) {
        return "id: " + id + "\nevent: session_update\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"session_update\","
                + "\"promptId\":\"prompt-1\",\"data\":{\"sessionId\":"
                + "\"session-1\",\"update\":{\"sessionUpdate\":"
                + "\"agent_message_chunk\",\"content\":{\"type\":\"text\","
                + "\"text\":\"" + text + "\"}}}}\n\n";
    }

    private static String terminalEvent(long id) {
        return terminalEventForPrompt(id, "prompt-1");
    }

    private static String terminalEventForPrompt(long id, String promptId) {
        return terminalEventForPromptAndSession(id, promptId, "session-1");
    }

    private static String terminalEventForSession(long id, String sessionId) {
        return terminalEventForPromptAndSession(id, "prompt-1", sessionId);
    }

    private static String terminalEventForPromptAndSession(long id,
            String promptId, String sessionId) {
        return terminalEvent(id, promptId, sessionId, "end_turn");
    }

    private static String terminalEvent(long id, String promptId,
            String stopReason) {
        return terminalEvent(id, promptId, "session-1", stopReason);
    }

    private static String terminalEvent(long id, String promptId,
            String sessionId, String stopReason) {
        return "id: " + id + "\nevent: turn_complete\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"turn_complete\","
                + "\"promptId\":\"" + promptId + "\",\"data\":{\"promptId\":"
                + "\"" + promptId + "\",\"sessionId\":\"" + sessionId
                + "\",\"stopReason\":\"" + stopReason + "\"}}\n\n";
    }

    private static String conflictingTerminalEvent(long id) {
        return "id: " + id + "\nevent: turn_complete\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"turn_complete\","
                + "\"promptId\":\"prompt-1\",\"data\":{\"promptId\":"
                + "\"prompt-2\",\"sessionId\":\"session-1\","
                + "\"stopReason\":\"end_turn\"}}\n\n";
    }

    private static String errorTerminalEvent(long id) {
        return errorTerminalEvent(id, "prompt-1", "model_error",
                "model failed");
    }

    private static String errorTerminalEvent(long id, String promptId,
            String code, String message) {
        return "id: " + id + "\nevent: turn_error\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"turn_error\","
                + "\"promptId\":\"" + promptId + "\",\"data\":{\"promptId\":"
                + "\"" + promptId + "\",\"sessionId\":\"session-1\","
                + "\"code\":\"" + code + "\","
                + "\"message\":\"" + message + "\"}}\n\n";
    }

    private static String sessionClosedEvent(long id) {
        return "id: " + id + "\nevent: session_closed\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"session_closed\","
                + "\"data\":{\"sessionId\":\"session-1\"}}\n\n";
    }

    private static String updateEvent(long id, String kind, String fields) {
        return "id: " + id + "\nevent: session_update\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"session_update\","
                + "\"promptId\":\"prompt-1\",\"data\":{\"sessionId\":"
                + "\"session-1\",\"update\":{\"sessionUpdate\":\"" + kind
                + "\"," + fields + "}}}\n\n";
    }

    private static String permissionEvent(long id) {
        return "id: " + id + "\nevent: permission_request\ndata: {\"id\":" + id
                + ",\"v\":1,\"type\":\"permission_request\","
                + "\"promptId\":\"prompt-1\",\"data\":{\"requestId\":"
                + "\"request-1\",\"sessionId\":\"session-1\","
                + "\"toolCall\":{\"toolCallId\":\"tool-1\"},"
                + "\"options\":[{\"optionId\":"
                + "\"allow_once\",\"name\":\"Allow once\","
                + "\"kind\":\"allow_once\"}]}}\n\n";
    }

    // 【補足】id 行を持たない合成イベント（replay_complete などの制御フレーム）を作る。
    private static String syntheticEvent(String type) {
        return "event: " + type + "\ndata: {\"v\":1,\"type\":\"" + type
                + "\",\"data\":{}}\n\n";
    }

    private static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static void await(CountDownLatch latch) {
        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    // 【補足】割り込まれても待ち続け、ラッチ解放後に割り込みフラグを復元する。close() 等がワーカーへ割り込みをかけても、
    // テストが意図したタイミング（ラッチ解放）までブロックを保つために使う。
    private static void awaitUninterruptibly(CountDownLatch latch) {
        boolean interrupted = false;
        while (true) {
            try {
                latch.await();
                break;
            } catch (InterruptedException e) {
                interrupted = true;
            }
        }
        if (interrupted) {
            Thread.currentThread().interrupt();
        }
    }
}
