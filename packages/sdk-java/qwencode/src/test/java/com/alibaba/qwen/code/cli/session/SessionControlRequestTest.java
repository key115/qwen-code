package com.alibaba.qwen.code.cli.session;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior.Operation;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlPermissionRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.event.consumers.AssistantContentSimpleConsumers;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.Timeout;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Session.sendPrompt() が CLI からの「制御要求（control_request）」を処理する部分の単体テスト。
// 制御要求とは、CLI がツール実行の許可（can_use_tool）や中断（interrupt）などを SDK 利用者に問い合わせるメッセージで、
// SDK は利用者のコールバック（SessionEventConsumers.onControlRequest）の戻り値を control_response として CLI へ返す。
// 検証の要点:
//   1. コールバックが例外・null・不正な応答・タイムアウトになっても、同じ request_id を持つ error 応答を必ず返すこと
//      （返さないと CLI 側が応答を待ち続けてターンが止まる）
//   2. 例外メッセージに含まれる秘密情報（トークン等）を応答に漏らさないこと
//   3. 正しい応答はそのまま転送し、その後の result メッセージまで処理を続けること（resultConsumed）
// 【補足】FixtureTransport は実際の CLI プロセスの代わりに、決め打ちの制御要求と result を流し込み、
// SDK が書き込んだ応答を written に記録するテスト用の偽トランスポート（モック）。
// 本体の実装は src/main/java/.../session/Session.java の sendPrompt() 内 "control_request" 分岐。
class SessionControlRequestTest {
    // 【補足】FixtureTransport が送る制御要求の request_id。応答側もこの ID を返す必要がある（相関 ID）。
    private static final String REQUEST_ID = "permission-request-1";

    // 【補足】コールバックが例外を投げたら、例外クラス名だけを含む error 応答を返し、
    // 例外メッセージ内の秘密（host-secret）は応答に含めないことを確認する（詳細は SDK のログにだけ出す）。
    @Test
    void sendsCorrelatedErrorWhenControlHandlerThrows() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        Session session = new Session(transport);

        session.sendPrompt("test", consumers(request -> {
            throw new IllegalStateException("Permission callback failed with token=host-secret");
        }));

        JSONObject response = assertErrorResponse(transport);
        assertEquals("Control request handler failed (IllegalStateException); see SDK logs for details",
                response.getString("error"));
        assertFalse(response.getString("error").contains("host-secret"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】利用者自身が投げた RuntimeException（原因つき）の場合、内側の原因ではなく RuntimeException という型名が
    // 報告されることを確認する。Session は並行処理ユーティリティが挟む RuntimeException を 1 段だけ剥がすが、
    // 利用者の例外まで剥がしてはいけない、という境界のテスト。
    @Test
    void preservesTheControlHandlerRuntimeExceptionType() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        new Session(transport).sendPrompt("test", consumers(request -> {
            throw new RuntimeException("outer", new IllegalStateException("inner"));
        }));

        assertEquals("Control request handler failed (RuntimeException); see SDK logs for details",
                assertErrorResponse(transport).getString("error"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】原因（cause）が循環している例外（first → second → first）でも無限ループせずに error 応答を返すことを確認する。
    // 別スレッドで実行し、2 秒以内に終わらなければ失敗とする（ハング検知）。デーモンスレッドなので JVM 終了を妨げない。
    @Test
    void sendsCorrelatedErrorWhenControlHandlerThrowsACyclicCause() {
        FixtureTransport transport = new FixtureTransport();
        RuntimeException first = new RuntimeException("first");
        RuntimeException second = new RuntimeException("second");
        first.initCause(second);
        second.initCause(first);
        FutureTask<Void> read = new FutureTask<>(() -> {
            new Session(transport).sendPrompt("test", consumers(request -> {
                throw first;
            }));
            return null;
        });
        Thread reader = new Thread(read, "cyclic-control-request");
        reader.setDaemon(true);
        try {
            reader.start();
            assertDoesNotThrow(() -> read.get(2, TimeUnit.SECONDS), "A cyclic cause must not wedge the session reader");

            assertEquals("Control request handler failed (RuntimeException); see SDK logs for details",
                    assertErrorResponse(transport).getString("error"));
            assertTrue(transport.resultConsumed);
        } finally {
            read.cancel(true);
        }
    }

    // 【補足】コールバックが null を返した場合も error 応答を返すこと。
    @Test
    void sendsCorrelatedErrorWhenControlHandlerReturnsNull() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        new Session(transport).sendPrompt("test", consumers(request -> null));

        assertErrorResponse(transport);
        assertTrue(transport.resultConsumed);
    }

    // 【補足】中身（response）が空の CLIControlResponse を返した場合も error 応答になること。
    @Test
    void sendsCorrelatedErrorWhenControlHandlerReturnsAnEmptyEnvelope() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        new Session(transport).sendPrompt("test", consumers(request -> new CLIControlResponse<>()));

        assertErrorResponse(transport);
    }

    // 【補足】応答の request_id が要求と違う（null・空文字・別 ID）場合、そのまま送らずに、
    // 正しい request_id を付けた error 応答に置き換えることを確認する（@NullSource と @ValueSource で 3 パターン）。
    @ParameterizedTest
    @NullSource
    @ValueSource(strings = {"", "another-request"})
    void sendsCorrelatedErrorWhenControlHandlerReturnsAnUnrelatedRequestId(String requestId) throws Exception {
        FixtureTransport transport = new FixtureTransport();
        new Session(transport).sendPrompt("test", consumers(request -> success(requestId)));

        assertEquals("Control request handler returned an uncorrelated response: expected request_id="
                + REQUEST_ID + ", got " + requestId, assertErrorResponse(transport).getString("error"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】応答の subtype が success / error 以外（null・空文字・"ok"）なら error 応答に置き換えること。
    @ParameterizedTest
    @NullSource
    @ValueSource(strings = {"", "ok"})
    void sendsCorrelatedErrorWhenControlHandlerReturnsAnUnknownSubtype(String subtype) throws Exception {
        FixtureTransport transport = new FixtureTransport();
        CLIControlResponse<ControlResponsePayload> response = success(REQUEST_ID);
        response.getResponse().setSubtype(subtype);
        new Session(transport).sendPrompt("test", consumers(request -> response));

        assertEquals("Control request handler returned an unknown response subtype; expected success or error",
                assertErrorResponse(transport).getString("error"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】success なのに中身のペイロードが無い応答は error 応答に置き換えること。
    @Test
    void sendsCorrelatedErrorWhenControlHandlerReturnsSuccessWithoutAPayload() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        CLIControlResponse<ControlResponsePayload> response = new CLIControlResponse<>();
        response.createResponse().setRequestId(REQUEST_ID);
        new Session(transport).sendPrompt("test", consumers(request -> response));

        assertErrorResponse(transport);
        assertTrue(transport.resultConsumed);
    }

    // 【補足】利用者が意図的に返した正しい error 応答（ペイロードなしで正常）は、加工せずそのまま転送されること。
    @Test
    void preservesAValidErrorResponseWithoutASuccessPayload() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        CLIControlResponse<ControlResponsePayload> response = new CLIControlResponse<>();
        response.createResponse().setRequestId(REQUEST_ID).setSubtype("error").setError("Callback denied the request");
        String expectedJson = response.toString();
        new Session(transport).sendPrompt("test", consumers(request -> response));

        assertEquals(expectedJson, transport.written.get(0));
        assertEquals("Callback denied the request", assertErrorResponse(transport).getString("error"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】コールバックがタイムアウト（onControlRequestTimeout で 20ms を指定）を超えて戻らない場合、
    // 「20 milliseconds でタイムアウト」という error 応答を返すこと。CountDownLatch でコールバックを意図的に待たせ、
    // finally で解放してスレッドを残さないようにしている。テスト全体も 2 秒で打ち切る（JUnit の @Timeout）。
    @Test
    @org.junit.jupiter.api.Timeout(value = 2, unit = TimeUnit.SECONDS)
    void sendsCorrelatedErrorWhenControlHandlerTimesOut() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        CountDownLatch release = new CountDownLatch(1);
        try {
            new Session(transport).sendPrompt("test", new SessionEventSimpleConsumers() {
                @Override
                public CLIControlResponse<? extends ControlResponsePayload> onControlRequest(
                        Session session, CLIControlRequest<?> request) {
                    try {
                        release.await();
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return success(request.getRequestId());
                }

                @Override
                public Timeout onControlRequestTimeout(Session session, CLIControlRequest<?> request) {
                    return new Timeout(20L, TimeUnit.MILLISECONDS);
                }
            });

            assertEquals("Control request handler timed out after 20 milliseconds",
                    assertErrorResponse(transport).getString("error"));
            assertTrue(transport.resultConsumed);
        } finally {
            release.countDown();
        }
    }

    // 【補足】正しい success 応答は 1 件だけ、そのままの JSON で送られ、その後の result まで処理が続くこと。
    @Test
    void preservesAValidControlResponseAndContinuesTheTurn() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        CLIControlResponse<ControlResponsePayload> expected = success(REQUEST_ID);
        String expectedJson = expected.toString();
        new Session(transport).sendPrompt("test", consumers(request -> expected));

        assertEquals(1, transport.written.size());
        assertEquals(expectedJson, transport.written.get(0));
        assertEquals("success", JSON.parseObject(transport.written.get(0)).getJSONObject("response").getString("subtype"));
        assertFalse(JSON.parseObject(transport.written.get(0)).getJSONObject("response").containsKey("error"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】受信した JSON から復元した要求の getRequestId() が正しく取れ、それを使った応答が相関すること
    // （JSON の request_id → Java オブジェクトへのマッピング確認）。
    @Test
    void echoesTheDeserializedControlRequestIdInASuccessResponse() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        new Session(transport).sendPrompt("test", consumers(request -> success(request.getRequestId())));

        assertEquals(1, transport.written.size());
        JSONObject response = JSON.parseObject(transport.written.get(0)).getJSONObject("response");
        assertEquals("success", response.getString("subtype"));
        assertEquals(REQUEST_ID, response.getString("request_id"));
        assertTrue(transport.resultConsumed);
    }

    // 【補足】利用者が onControlRequest を上書きしない既定実装の場合、許可要求（can_use_tool）には
    // 既定の許可設定（allow）に基づく応答が作られること。
    @Test
    void preservesTheDefaultPermissionProducerResponse() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        SessionEventSimpleConsumers consumers = new SessionEventSimpleConsumers().setAssistantContentConsumer(
                new AssistantContentSimpleConsumers().setDefaultPermissionOperation(Operation.allow));
        new Session(transport).sendPrompt("test", consumers);

        JSONObject payload = assertSuccessResponse(transport).getJSONObject("response");
        assertEquals("allow", payload.getString("behavior"));
        assertNotNull(payload.getJSONObject("updatedInput"));
    }

    // 【補足】許可要求以外（interrupt）の既定応答は、空のペイロードを持つ success になること。
    @Test
    void preservesTheDefaultOtherControlProducerResponse() throws Exception {
        FixtureTransport transport = new FixtureTransport("interrupt");
        new Session(transport).sendPrompt("test", new SessionEventSimpleConsumers());

        assertTrue(assertSuccessResponse(transport).getJSONObject("response").isEmpty());
    }

    // 【補足】タイムアウトは 2 段構え: 外側（SessionEventSimpleConsumers、ここでは 2 秒）と、
    // 内側（AssistantContentSimpleConsumers、ここでは 20ms）。内側が先に切れた場合は、内側の既定のフォールバック応答
    // （許可要求なら deny、それ以外なら空の success）が返り、error にはならないことを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"can_use_tool", "interrupt"})
    @org.junit.jupiter.api.Timeout(value = 3, unit = TimeUnit.SECONDS)
    void preservesTheDefaultInnerTimeoutFallback(String subtype) throws Exception {
        FixtureTransport transport = new FixtureTransport(subtype);
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try {
            SessionEventSimpleConsumers consumers = new SessionEventSimpleConsumers(
                    new Timeout(2L, TimeUnit.SECONDS),
                    blockingContentConsumers(entered, release, new Timeout(20L, TimeUnit.MILLISECONDS)));
            new Session(transport).sendPrompt("test", consumers);

            assertTrue(entered.await(1, TimeUnit.SECONDS));
            JSONObject payload = assertSuccessResponse(transport).getJSONObject("response");
            if ("can_use_tool".equals(subtype)) {
                assertEquals("deny", payload.getString("behavior"));
                assertEquals("Default Behavior Permission denied", payload.getString("message"));
            } else {
                assertTrue(payload.isEmpty());
            }
        } finally {
            release.countDown();
        }
    }

    // 【補足】逆に外側（100ms）が内側（3 秒）より先に切れた場合は、外側のタイムアウトとして error 応答が返ることを確認する。
    @Test
    @org.junit.jupiter.api.Timeout(value = 3, unit = TimeUnit.SECONDS)
    void reportsTheOuterTimeoutWhileTheDefaultPermissionConsumerIsWaiting() throws Exception {
        FixtureTransport transport = new FixtureTransport();
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try {
            SessionEventSimpleConsumers consumers = new SessionEventSimpleConsumers(
                    new Timeout(100L, TimeUnit.MILLISECONDS),
                    blockingContentConsumers(entered, release, new Timeout(3L, TimeUnit.SECONDS)));
            new Session(transport).sendPrompt("test", consumers);

            assertTrue(entered.await(1, TimeUnit.SECONDS));
            assertEquals("Control request handler timed out after 100 milliseconds",
                    assertErrorResponse(transport).getString("error"));
            assertTrue(transport.resultConsumed);
        } finally {
            release.countDown();
        }
    }

    // 【補足】呼ばれたら entered を通知し、release が解放されるまでブロックするコンシューマーを作る（タイムアウト試験用）。
    // 無名クラスで既定実装を上書きしている（Java のよくある書き方）。
    private static AssistantContentSimpleConsumers blockingContentConsumers(
            CountDownLatch entered, CountDownLatch release, Timeout timeout) {
        return new AssistantContentSimpleConsumers(Operation.allow, timeout) {
            @Override
            public Behavior onPermissionRequest(Session session, CLIControlPermissionRequest request) {
                awaitRelease(entered, release);
                return super.onPermissionRequest(session, request);
            }

            @Override
            public ControlResponsePayload onOtherControlRequest(Session session, ControlRequestPayload request) {
                awaitRelease(entered, release);
                return new ControlResponsePayload();
            }
        };
    }

    private static void awaitRelease(CountDownLatch entered, CountDownLatch release) {
        entered.countDown();
        try {
            release.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    // 【補足】onControlRequest だけをラムダ（handler）に差し替えたコンシューマーを作るヘルパー。
    private static SessionEventSimpleConsumers consumers(
            Function<CLIControlRequest<?>, CLIControlResponse<? extends ControlResponsePayload>> handler) {
        return new SessionEventSimpleConsumers() {
            @Override
            public CLIControlResponse<? extends ControlResponsePayload> onControlRequest(
                    Session session, CLIControlRequest<?> request) {
                return handler.apply(request);
            }
        };
    }

    private static CLIControlResponse<ControlResponsePayload> success(String requestId) {
        CLIControlResponse<ControlResponsePayload> response = new CLIControlResponse<>();
        response.createResponse().setRequestId(requestId).setResponse(new ControlResponsePayload());
        return response;
    }

    // 【補足】書き込まれた応答がちょうど 1 件で、type=control_response、request_id が要求と一致、
    // subtype=error、error メッセージが空でないことを確認し、response 部分を返す。
    private static JSONObject assertErrorResponse(FixtureTransport transport) {
        assertEquals(1, transport.written.size());
        JSONObject envelope = JSON.parseObject(transport.written.get(0));
        assertEquals("control_response", envelope.getString("type"));
        JSONObject response = envelope.getJSONObject("response");
        assertNotNull(response, "The CLI must be able to recognize a control response");
        assertEquals(REQUEST_ID, response.getString("request_id"));
        assertEquals("error", response.getString("subtype"));
        assertNotNull(response.getString("error"));
        assertFalse(response.getString("error").isBlank());
        return response;
    }

    // 【補足】success 応答版。ペイロードがあり error キーが無いこと、result まで処理されたことも確認する。
    private static JSONObject assertSuccessResponse(FixtureTransport transport) {
        assertEquals(1, transport.written.size());
        JSONObject envelope = JSON.parseObject(transport.written.get(0));
        assertEquals("control_response", envelope.getString("type"));
        JSONObject response = envelope.getJSONObject("response");
        assertNotNull(response);
        assertEquals(REQUEST_ID, response.getString("request_id"));
        assertEquals("success", response.getString("subtype"));
        assertNotNull(response.getJSONObject("response"));
        assertFalse(response.containsKey("error"));
        assertTrue(transport.resultConsumed);
        return response;
    }

    // 【補足】テスト用の偽トランスポート。CLI プロセスの標準入出力の代わり:
    //   inputWaitForOneLine: 初期化要求への応答（initialize 成功）を返す
    //   inputWaitForMultiLine: 制御要求 1 件を流し、コールバックが「終了」を返さなければ result を流して resultConsumed を記録
    //   inputNoWaitResponse: SDK から CLI への書き込み（制御応答）を written に記録
    private static class FixtureTransport implements Transport {
        private final List<String> written = new ArrayList<>();
        private final String requestSubtype;
        private boolean resultConsumed;

        private FixtureTransport() {
            this("can_use_tool");
        }

        private FixtureTransport(String requestSubtype) {
            this.requestSubtype = requestSubtype;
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
        public void start() {}

        @Override
        public void close() {}

        @Override
        public boolean isAvailable() {
            return true;
        }

        @Override
        public String inputWaitForOneLine(String message) {
            return "{\"type\":\"control_response\",\"response\":{\"request_id\":\"init\",\"subtype\":\"success\","
                    + "\"response\":{\"subtype\":\"initialize\",\"capabilities\":{}}}}";
        }

        @Override
        public void inputWaitForMultiLine(String message, Function<String, Boolean> consumer) {
            boolean stopped = consumer.apply("{\"type\":\"control_request\",\"request_id\":\"" + REQUEST_ID
                    + "\",\"request\":{\"subtype\":\"" + requestSubtype + "\",\"tool_name\":\"run_shell_command\",\"input\":{}}}");
            if (!stopped) {
                resultConsumed = consumer.apply("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}");
            }
        }

        @Override
        public void inputNoWaitResponse(String message) {
            written.add(message);
        }
    }
}
