package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedCsiAcknowledgementProtocolTest;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiProtocol;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;

import java.math.BigDecimal;
import java.net.Authenticator;
import java.net.CookieHandler;
import java.net.InetSocketAddress;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static com.alibaba.qwen.code.runtimebroker.ManagedCsiAcknowledgementProtocolTest.fixtures;
import static com.alibaba.qwen.code.runtimebroker.ManagedCsiAcknowledgementProtocolTest.map;
import static com.alibaba.qwen.code.runtimebroker.ManagedCsiAcknowledgementProtocolTest.with;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: HttpRuntimeTransport.acknowledgeCsi()（Broker → Runtime Pod への
// 「managed-csi/1」ACK 要求 = POST /internal/managed-runtime/csi/v1/acknowledge）の HTTP 層を検証する単体テスト。
// - JDK 内蔵の com.sun.net.httpserver.HttpServer をローカルに立て、Runtime 側の偽エンドポイント（モック）にする。
// - 送信ヘッダー（Bearer トークン・リース ID/世代・no-store）、本文の厳密な一致、再試行時の不変性、
//   応答の厳格な検証（未知値・重複キー・不正 UTF-8・サイズ超過・gzip・エラー応答）、
//   全体期限（deadline）とキャンセルの挙動を確認する。
// - 本番の呼び出し元: persistence/.../WorkspaceCsiWorkerAckStore.java（ワーカー ACK の保存処理）。
// - フィクスチャ（boot/request/response 等）は ManagedCsiAcknowledgementProtocolTest.fixtures() の共有データ。
// - このディレクトリは Maven/CI に組み込まれていないアーカイブ（README.md 参照）なので、実行環境の復元が必要。
class ManagedCsiAcknowledgementHttpTransportTest {
    // 【補足】正常系の総合テスト。次を順に確認する:
    // 1. リクエストのパス・メソッド・Authorization/リースヘッダー・Cache-Control と本文がフィクスチャどおり。
    // 2. 同じ ACK を 2 回送っても同じ応答（再試行しても汎用 ACK の内容が変わらない＝冪等）。
    // 3. 3 回目は送信後に呼び出し側の Map を書き換えても、送られる本文・応答検証に影響しない
    //    （transport が呼び出し時点の値をコピーしていること）。CountDownLatch でサーバー側を待たせて競合を作る。
    // 4. 他リースの session、改ざんした reference、リダイレクト追従設定の HttpClient、
    //    protocolVersion を 1.0（BigDecimal）にした要求は送信前に IllegalArgumentException で拒否（通信回数は 3 のまま）。
    // 5. RuntimeTransport の既定実装（acknowledgeCsi 未実装）は 501 workspace_csi_acknowledgement_unavailable を返す。
    @Test
    void componentMockVerifiesOriginalHeadersExactWireAndRetryWithoutChangingGenericAck() throws Exception {
        var fixture = fixtures();
        var boot = map(fixture.get("boot"));
        var request = map(fixture.get("request"));
        var response = map(fixture.get("response"));
        var capture = map(response.get("captureIdentity"));
        // 【補足】サーバースレッド内の assert 失敗はテストスレッドに伝わらないため、errors に溜めて最後に空であることを確認する。
        var errors = new ConcurrentLinkedQueue<Throwable>();
        var calls = new AtomicInteger();
        var allowMutableReply = new CountDownLatch(1);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try {
                int call = calls.incrementAndGet();
                var context = map(boot.get("context"));
                assertEquals(ManagedCsiProtocol.ACKNOWLEDGE_PATH, exchange.getRequestURI().toString());
                assertEquals("POST", exchange.getRequestMethod());
                assertEquals("Bearer " + context.get("token"), exchange.getRequestHeaders().getFirst("Authorization"));
                assertEquals(context.get("leaseId"), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"));
                assertEquals(context.get("epoch").toString(), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"));
                assertEquals("no-store", exchange.getRequestHeaders().getFirst("Cache-Control"));
                assertEquals(request, ManagedCsiProtocol.parseAcknowledgement(exchange.getRequestBody().readAllBytes()));
                if (call == 3) {
                    assertTrue(allowMutableReply.await(2, TimeUnit.SECONDS));
                }
                byte[] bytes = JsonCodec.encode(response);
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) {
                errors.add(error);
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var lease = ManagedCsiAcknowledgementProtocolTest.lease(boot,
                    URI.create("http://127.0.0.1:" + server.getAddress().getPort()));
            var session = ManagedCsiAcknowledgementProtocolTest.session(fixture);
            var pod = map(fixture.get("expectedPod"));
            var transport = new HttpRuntimeTransport();
            for (int index = 0; index < 2; index++) {
                assertEquals(response, transport.acknowledgeCsi(lease, session, boot, pod, request, capture).toCompletableFuture().join());
            }
            var mutableRequest = new java.util.LinkedHashMap<>(request);
            var mutableCapture = new java.util.LinkedHashMap<>(capture);
            var pending = transport.acknowledgeCsi(lease, session, boot, pod, mutableRequest, mutableCapture);
            mutableRequest.put("retirementId", "other");
            mutableCapture.put("bindingGeneration", "other");
            allowMutableReply.countDown();
            assertEquals(response, pending.toCompletableFuture().join());
            var foreign = new RuntimeLease("other", lease.getEndpoint(), lease.getToken(), lease.getLeaseId(), lease.getEpoch());
            assertThrows(IllegalArgumentException.class, () -> transport.acknowledgeCsi(foreign, session, boot, pod, request, capture));
            assertThrows(IllegalArgumentException.class, () -> transport.acknowledgeCsi(lease, session, boot, pod,
                    with(request, "reference", with(map(request.get("reference")), "sessionId", "other")), capture));
            var redirects = new HttpRuntimeTransport(HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build());
            assertThrows(IllegalArgumentException.class, () -> redirects.acknowledgeCsi(lease, session, boot, pod, request, capture));
            assertThrows(IllegalArgumentException.class, () -> transport.acknowledgeCsi(lease, session, boot, pod,
                    with(request, "protocolVersion", new BigDecimal("1.0")), capture));
            assertEquals(3, calls.get());
            assertEquals(List.of(), List.copyOf(errors));
            var unsupported = failure(() -> new UnsupportedTransport().acknowledgeCsi(lease, session, boot, pod, request, capture));
            assertEquals(501, unsupported.getStatusCode());
            assertEquals("workspace_csi_acknowledgement_unavailable", unsupported.getCode());
        } finally {
            allowMutableReply.countDown();
            server.stop(0);
        }
    }

    // 【補足】異常応答の分類テスト。replies キューの応答を 1 件ずつ返し、statuses の期待ステータスと対応させる:
    //  0: state が想定外（settled）→ 409 / 1: captureIdentity の bindingGeneration 不一致 → 409
    //  2: JSON の後ろに余計なトークン → 409 / 3: 重複キー "state" → 409 / 4: 不正な UTF-8 バイト列 → 409
    //  5: 16 KiB + 1 バイトの本文（サイズ上限超過）→ 413 / 6: no-store・Content-Type ヘッダーなし → 400
    //  7: Content-Encoding: gzip（圧縮応答は不許可）→ 400 / 8〜10: サーバーのエラー応答 409/401/501 はそのまま伝える
    // 応答を寛容に受け入れると、改ざん・取り違えた ACK を正規の確認として保存してしまうため厳格に検証する。
    @Test
    void rejectsStrictBodyFailuresIdentityConflictsHeadersLimitsAndErrorBodies() throws Exception {
        var fixture = fixtures();
        var response = map(fixture.get("response"));
        var encoded = JsonCodec.encode(response);
        String json = new String(encoded, StandardCharsets.UTF_8);
        var replies = new ConcurrentLinkedQueue<>(List.of(
                new Reply(200, JsonCodec.encode(with(response, "state", "settled")), true, false),
                new Reply(200, JsonCodec.encode(with(response, "captureIdentity",
                        with(map(response.get("captureIdentity")), "bindingGeneration", "7"))), true, false),
                new Reply(200, (json + " {}").getBytes(StandardCharsets.UTF_8), true, false),
                new Reply(200, json.replace("\"state\":\"ACKNOWLEDGED\"", "\"state\":null,\"state\":\"ACKNOWLEDGED\"")
                        .getBytes(StandardCharsets.UTF_8), true, false),
                new Reply(200, new byte[] {(byte) 0xc3, 0x28}, true, false),
                new Reply(200, new byte[16 * 1024 + 1], true, false),
                new Reply(200, encoded, false, false),
                new Reply(200, encoded, true, true),
                new Reply(409, encoded, true, false),
                new Reply(401, encoded, true, false),
                new Reply(501, encoded, true, false)));
        int count = replies.size();
        int[] statuses = {409, 409, 409, 409, 409, 413, 400, 400, 409, 401, 501};
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try {
                exchange.getRequestBody().readAllBytes();
                Reply reply = replies.remove();
                if (reply.headers()) {
                    exchange.getResponseHeaders().set("Cache-Control", "no-store");
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                }
                if (reply.encoded()) {
                    exchange.getResponseHeaders().set("Content-Encoding", "gzip");
                }
                exchange.sendResponseHeaders(reply.status(), reply.body().length);
                exchange.getResponseBody().write(reply.body());
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var boot = map(fixture.get("boot"));
            var lease = ManagedCsiAcknowledgementProtocolTest.lease(boot,
                    URI.create("http://127.0.0.1:" + server.getAddress().getPort()));
            var transport = new HttpRuntimeTransport();
            for (int index = 0; index < count; index++) {
                RuntimeBrokerException refused = failure(() -> transport.acknowledgeCsi(lease,
                        ManagedCsiAcknowledgementProtocolTest.session(fixture), boot, map(fixture.get("expectedPod")),
                        map(fixture.get("request")), map(response.get("captureIdentity"))));
                assertEquals(statuses[index], refused.getStatusCode(), "response " + index);
            }
            assertTrue(replies.isEmpty());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】期限（500ms）は「ヘッダー受信まで」ではなく「本文を読み終えるまで」を含むことを検証する。
    // サーバーは 200 とヘッダー、本文の先頭 '{' だけを送って止まる。transport が期限切れで
    // managed_runtime_unavailable を返し、3 秒以内に戻れば OK。期限が本文読み取りを含まないと、
    // 応答の遅い Runtime によって呼び出し側が無期限にブロックされてしまう。
    @Test
    void totalDeadlineIncludesAResponseBodyThatNeverFinishes() throws Exception {
        var fixture = fixtures();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try {
                exchange.getRequestBody().readAllBytes();
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write('{');
                exchange.getResponseBody().flush();
                entered.countDown();
                release.await(5, TimeUnit.SECONDS);
            } catch (Exception ignored) {
                // Client cancellation can close the exchange while its body is deliberately blocked.
                // 本体の処理を意図的に待たせている間でも、
                // クライアントがキャンセルすると通信が閉じる場合がある。
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var boot = map(fixture.get("boot"));
            var lease = ManagedCsiAcknowledgementProtocolTest.lease(boot,
                    URI.create("http://127.0.0.1:" + server.getAddress().getPort()));
            var transport = new HttpRuntimeTransport(HttpClient.newHttpClient(), Duration.ofMillis(500));
            long start = System.nanoTime();
            var stage = transport.acknowledgeCsi(lease, ManagedCsiAcknowledgementProtocolTest.session(fixture),
                    boot, map(fixture.get("expectedPod")), map(fixture.get("request")),
                    map(map(fixture.get("response")).get("captureIdentity")));
            assertTrue(entered.await(2, TimeUnit.SECONDS));
            assertEquals("managed_runtime_unavailable", failure(() -> stage).getCode());
            assertTrue(Duration.ofNanos(System.nanoTime() - start).compareTo(Duration.ofSeconds(3)) < 0);
        } finally {
            release.countDown();
            server.stop(0);
        }
    }

    // 【補足】期限切れ時、transport は HTTP 通信のキャンセル（CompletableFuture.cancel）の完了を待たずに
    // 失敗を返すことを検証する。StalledExchangeClient の cancel 内で「呼び出し側が戻ったか」を最大 5 秒待ち、
    // 戻っていれば cancelSawCallerReturn=true。もし transport が cancel を同期的に待っていると、
    // 互いに待ち合うため false になる（＝キャンセル処理が遅い HTTP 実装で呼び出し側が巻き込まれる不具合）。
    @Test
    void deadlineFailureDoesNotWaitForTheExchangeCancel() throws Exception {
        var fixture = fixtures();
        var callerReturned = new CountDownLatch(1);
        var cancelFinished = new CountDownLatch(1);
        var cancelSawCallerReturn = new AtomicBoolean();
        var client = new StalledExchangeClient(() -> {
            try {
                cancelSawCallerReturn.set(callerReturned.await(5, TimeUnit.SECONDS));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } finally {
                cancelFinished.countDown();
            }
        });
        var boot = map(fixture.get("boot"));
        var transport = new HttpRuntimeTransport(client, Duration.ofMillis(200));
        // The endpoint is never contacted: the stalled client answers nothing until the deadline fires.
        // エンドポイントへの接続は発生しない。
        // 停止させたクライアントは期限に達するまで何も返さない。
        var stage = transport.acknowledgeCsi(
                ManagedCsiAcknowledgementProtocolTest.lease(boot, URI.create("http://127.0.0.1:9")),
                ManagedCsiAcknowledgementProtocolTest.session(fixture), boot, map(fixture.get("expectedPod")),
                map(fixture.get("request")), map(map(fixture.get("response")).get("captureIdentity")));
        assertEquals("managed_runtime_unavailable", failure(() -> stage).getCode());
        callerReturned.countDown();
        assertTrue(cancelFinished.await(5, TimeUnit.SECONDS));
        assertTrue(cancelSawCallerReturn.get(), "the deadline failure waited for the exchange cancel");
    }

    // 【補足】非同期呼び出し（CompletionStage）を join し、CompletionException に包まれた原因が
    // RuntimeBrokerException であることを確認して取り出すヘルパー。同期的に投げられる例外は対象外。
    private static RuntimeBrokerException failure(java.util.function.Supplier<CompletionStage<Map<String, Object>>> call) {
        return assertInstanceOf(RuntimeBrokerException.class,
                assertThrows(CompletionException.class, () -> call.get().toCompletableFuture().join()).getCause());
    }

    // 【補足】偽サーバーが返す 1 件分の応答定義。headers=true なら no-store/JSON ヘッダーを付け、
    // encoded=true なら Content-Encoding: gzip を付ける（本文は実際には圧縮しない）。
    private record Reply(int status, byte[] body, boolean headers, boolean encoded) {
    }

    /** Never answers a request; runs {@code onCancel} inside the exchange cancel, on the cancelling thread. （リクエストには一切応答しない。通信のキャンセル処理中に、キャンセルしたスレッド上で onCancel を実行する。） */
    // 【補足】java.net.http.HttpClient の最小限のスタブ。sendAsync は永遠に完了しない Future を返し、
    // cancel() が呼ばれたときだけ onCancel を実行する。ネットワークに一切触れずに期限切れの経路を再現できる。
    // それ以外の抽象メソッドは transport が使わないため、空値か UnsupportedOperationException で埋めている。
    private static final class StalledExchangeClient extends HttpClient {
        private final Runnable onCancel;

        StalledExchangeClient(Runnable onCancel) {
            this.onCancel = onCancel;
        }

        @Override
        public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request,
                HttpResponse.BodyHandler<T> handler) {
            return new CompletableFuture<>() {
                @Override
                public boolean cancel(boolean mayInterruptIfRunning) {
                    onCancel.run();
                    return super.cancel(mayInterruptIfRunning);
                }
            };
        }

        @Override
        public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request,
                HttpResponse.BodyHandler<T> handler, HttpResponse.PushPromiseHandler<T> pushPromiseHandler) {
            return sendAsync(request, handler);
        }

        @Override
        public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Redirect followRedirects() {
            return Redirect.NEVER;
        }

        @Override
        public Version version() {
            return Version.HTTP_1_1;
        }

        @Override
        public Optional<CookieHandler> cookieHandler() {
            return Optional.empty();
        }

        @Override
        public Optional<Duration> connectTimeout() {
            return Optional.empty();
        }

        @Override
        public Optional<ProxySelector> proxy() {
            return Optional.empty();
        }

        @Override
        public SSLContext sslContext() {
            throw new UnsupportedOperationException();
        }

        @Override
        public SSLParameters sslParameters() {
            throw new UnsupportedOperationException();
        }

        @Override
        public Optional<Authenticator> authenticator() {
            return Optional.empty();
        }

        @Override
        public Optional<Executor> executor() {
            return Optional.empty();
        }
    }

    // 【補足】acknowledgeCsi をオーバーライドしない RuntimeTransport 実装。インターフェースの default 実装が
    // 501（workspace_csi_acknowledgement_unavailable）を返すことを確かめるためだけに使う。
    // （現在の packages/managed-agent-server 側の RuntimeTransport からは acknowledgeCsi が削除済みで、
    //  このテストはアーカイブ前のインターフェースを前提にしている。）
    private static final class UnsupportedTransport implements RuntimeTransport {
        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            return CompletableFuture.completedFuture(false);
        }
    }
}
