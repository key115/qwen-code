package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: Runtime Broker の HTTP 処理用スレッドプールの過負荷時・停止時の振る舞いを検証する。
// RuntimeBrokerHttpProtocol は固定 32 スレッド＋待ち行列 64 件の ThreadPoolExecutor でリクエストを処理し、
// 溢れたら AbortPolicy で拒否して HTTP 503 "runtime_broker_overloaded" を返す。停止時は 503 "runtime_broker_unavailable"。
// テストでは RuntimeBrokerService をモックにし、authorizeLifecycle() の中で CountDownLatch（release）を待たせて
// ワーカースレッドを意図的に塞ぐ。HTTP は生のソケットで送るので、同時接続数を正確に制御できる。
class RuntimeBrokerHttpExecutorTest {
    // 【補足】テストで叩くエンドポイント（ライフサイクル操作の認可）と、その最小限のリクエスト JSON。
    private static final String PATH = "/internal/runtime-broker/v1/runtimes:authorize-lifecycle";
    private static final String BODY = "{\"protocolVersion\":1,\"requestId\":\"request\","
            + "\"harnessSessionId\":\"harness\",\"runtimeSessionId\":\"runtime\"}";

    // 【補足】飽和時の拒否と回復を確認する。
    // 1. 32 件の要求で全ワーカーを塞ぎ、さらに 64 件送って待ち行列を満杯にする（await で行列長 64 を待つ）
    // 2. 97 件目は即座に 503 "runtime_broker_overloaded" で拒否される（無制限に溜めてメモリを食い潰さない）
    // 3. スレッドは最大 32 本で、すべてデーモンスレッド（JVM 終了を妨げない）かつ "runtime-broker-http-" で始まる一意の名前
    // 4. release で塞ぎを解くと、受け付け済みの 96 件はすべて 200 で応答し、その後の新規要求も正常に処理される
    @Test
    void saturatedDispatchRejectsExcessRequestsAndRecovers() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.fillWorkers();
            for (int index = 0; index < 64; index++) {
                fixture.connect();
            }
            await().atMost(5, TimeUnit.SECONDS).until(() -> fixture.executor.getQueue().size() == 64);
            try (Socket rejected = fixture.open()) {
                String response = new String(rejected.getInputStream().readAllBytes(),
                        StandardCharsets.UTF_8);
                assertTrue(response.startsWith("HTTP/1.1 503"), response);
                assertTrue(response.contains("runtime_broker_overloaded"), response);
            }
            assertEquals(32, fixture.executor.getLargestPoolSize());
            assertEquals(32, fixture.threads.size());
            assertTrue(fixture.threads.stream().allMatch(thread -> thread.isDaemon()
                    && thread.getName().startsWith("runtime-broker-http-")));
            assertEquals(32, fixture.threads.stream().map(Thread::getName).distinct().count());
            fixture.release.countDown();
            for (Socket accepted : fixture.sockets) {
                assertResponse(accepted);
            }
            try (Socket next = fixture.open()) {
                assertResponse(next);
            }
        }
    }

    // 【補足】停止時の振る舞いを確認する。全ワーカーを塞ぎ、1 件を待ち行列に入れた状態でサーバーを close すると、
    // 実行中・待機中のすべての要求に 503 "runtime_broker_unavailable" が返り、
    // スレッドプールが 5 秒以内に終了し、サービスの close() も呼ばれる（資源リークや応答なしの接続が残らない）。
    @Test
    void closeRejectsRunningAndQueuedRequestsAndStopsWorkers() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.fillWorkers();
            fixture.connect();
            await().atMost(5, TimeUnit.SECONDS).until(() -> fixture.executor.getQueue().size() == 1);
            fixture.server.close();
            for (Socket socket : fixture.sockets) {
                String response = new String(socket.getInputStream().readAllBytes(),
                        StandardCharsets.UTF_8);
                assertTrue(response.startsWith("HTTP/1.1 503"), response);
                assertTrue(response.contains("runtime_broker_unavailable"), response);
            }
            assertTrue(fixture.executor.awaitTermination(5, TimeUnit.SECONDS));
            verify(fixture.service).close();
        }
    }

    private static void assertResponse(Socket socket) throws Exception {
        String response = new String(socket.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertTrue(response.startsWith("HTTP/1.1 200"), response);
        assertTrue(response.endsWith("\"authorized\":true}"), response);
    }

    // 【補足】テスト用の HTTP サーバーと観察用の道具一式。
    // - service: Mockito のモック。authorizeLifecycle() が呼ばれると、実行スレッドを記録し、entered を減らし、release が開くまで待つ
    // - entered: 32 本のワーカーすべてが処理中に入ったことを知るためのラッチ
    // - release: 塞いでいるワーカーを一斉に解放するためのラッチ
    // - sockets: 送信済みでまだ応答を読んでいない接続
    private static final class Fixture implements AutoCloseable {
        private final RuntimeBrokerService service = mock(RuntimeBrokerService.class);
        private final RuntimeBrokerHttpControllerTestFixture server;
        private final ThreadPoolExecutor executor;
        private final CountDownLatch entered = new CountDownLatch(32);
        private final CountDownLatch release = new CountDownLatch(1);
        private final Set<Thread> threads = ConcurrentHashMap.newKeySet();
        private final List<Socket> sockets = new ArrayList<>();

        private Fixture() throws Exception {
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            executor = server.executor();
            when(service.authorizeLifecycle("harness", null)).thenAnswer(invocation -> {
                threads.add(Thread.currentThread());
                entered.countDown();
                try {
                    release.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return CompletableFuture.completedFuture(null);
            });
            server.start();
        }

        private void fillWorkers() throws Exception {
            for (int index = 0; index < 32; index++) {
                connect();
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS));
        }

        private void connect() throws Exception {
            sockets.add(open());
        }

        // 【補足】ソケットを開き、HTTP/1.1 の POST リクエストを生のバイト列で書き込む（応答は読まない）。
        // Connection: close なので、応答後にサーバーが接続を閉じ、readAllBytes() が終わる。失敗時はソケットを閉じて再送出する。
        private Socket open() throws Exception {
            Socket socket = new Socket();
            try {
                connectSocket(socket);
                byte[] payload = BODY.getBytes(StandardCharsets.UTF_8);
                String request = "POST " + PATH + " HTTP/1.1\r\nHost: localhost\r\n"
                        + "Authorization: Bearer secret\r\n"
                        + "Content-Type: application/json\r\nCache-Control: no-store\r\n"
                        + "Content-Length: " + payload.length + "\r\nConnection: close\r\n\r\n";
                socket.getOutputStream().write(request.getBytes(StandardCharsets.UTF_8));
                socket.getOutputStream().write(payload);
                return socket;
            } catch (Exception failure) {
                socket.close();
                throw failure;
            }
        }

        private void connectSocket(Socket socket) throws Exception {
            socket.connect(new InetSocketAddress("127.0.0.1", server.getBaseUri().getPort()), 5000);
            socket.setSoTimeout(5000);
        }

        @Override
        public void close() throws Exception {
            release.countDown();
            server.close();
            for (Socket socket : sockets) {
                socket.close();
            }
            assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS));
        }
    }
}
