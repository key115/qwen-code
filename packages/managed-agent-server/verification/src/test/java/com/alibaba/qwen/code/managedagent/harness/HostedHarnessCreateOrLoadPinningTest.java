package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.test.util.ReflectionTestUtils;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// Witness for the cold-burst wedge at
// https://github.com/QwenLM/qwen-code/issues/13333#user-content-creating:
// attachment creation of a Session runs a blocking Harness createSession
// call. If QwenHostedHarnessConnector did that inside
// attachments.computeIfAbsent, every such call holds the map's bin
// monitor while it blocks, so a cold burst of carriers+2 distinct
// Sessions pins every virtual-thread carrier on JDK 21 (measured on the
// packaged stack: 32 Turns failing with carriers pinned in
// ConcurrentHashMap and the thread holding the placement-domain row lock
// starved). With single-flight the same callers park on a per-key
// ReentrantLock instead — the fixture parks all createSession answers on
// one latch, then a probe must still complete, and when the latch opens
// every caller must settle.
//
// 日本語
// https://github.com/QwenLM/qwen-code/issues/13333#user-content-creating で報告された
// 「コールドバースト時の固着（wedge）」の再現テスト（witness）。
// セッションの接続（attachment）作成では、ブロッキングする Harness の createSession 呼び出しを行う。
// もし QwenHostedHarnessConnector がそれを attachments.computeIfAbsent の中で行うと、各呼び出しはブロック中ずっと
// マップのビン（bin）のモニターロックを保持する。そのため、キャリア数 + 2 個の異なるセッションが同時に初回接続すると、
// JDK 21 では仮想スレッドのキャリア（carrier）がすべてピン留め（pinning）される
// （パッケージ済み環境での実測: 32 ターンが ConcurrentHashMap でキャリアをピン留めされたまま失敗し、
// 配置ドメインの行ロックを持つスレッドが実行されず飢餓状態になった）。
// single-flight（同じキーの処理を 1 つにまとめる方式）にすると、同じ呼び出し元はキーごとの ReentrantLock で
// パーク（待機してキャリアを手放す）するようになる。このフィクスチャは createSession の応答をすべて 1 つのラッチで
// 止めたうえで、別の仮想スレッド（プローブ）が完了できること、ラッチを開けたら全呼び出し元が完了することを確かめる。
//
// 【補足】用語の背景（Java 21 の仮想スレッド）:
//   - 仮想スレッドは少数のプラットフォームスレッド（キャリア）の上で動く軽量スレッド。待機（park）するとキャリアから外れ、
//     キャリアは他の仮想スレッドを実行できる
//   - しかし synchronized ブロック（モニター）内でブロックすると、JDK 21 ではキャリアから外れられない（ピン留め）
//   - キャリア数以上の仮想スレッドがピン留めされると、他の仮想スレッドが一切動けなくなる
// このテストは「無関係な仮想スレッド（probe）が 400 回カウントアップを完了できるか」で、キャリアが枯渇していないかを測る。
class HostedHarnessCreateOrLoadPinningTest {
    private static final String BOOT_ID =
            "11111111-1111-4111-8111-111111111111";
    private static final String DIGEST = "sha256:"
            + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    // 【補足】ブロック中の呼び出しを一斉に解放するためのラッチ。テストが途中で失敗しても tearDown で必ず開ける。
    private CountDownLatch open;

    @AfterEach
    void tearDown() {
        if (open != null) {
            open.countDown();
        }
    }

    // 【補足】手順:
    //   1. createSession のモックは、到着を arrived に記録してから open ラッチで待機する
    //   2. キャリア数 + 2 個の仮想スレッドが、それぞれ別セッションで createOrLoad を呼ぶ
    //   3. 全員が createSession 内で待機したのを確認してから、プローブ用の仮想スレッドを起動
    //   4. プローブが 30 秒以内に完了すること＝キャリアがピン留めされていないこと
    //   5. ラッチを開け、全呼び出し元が成功して終了すること
    @Test
    @Timeout(120)
    void coldBurstAttachmentMustNotStarveOtherVirtualThreads()
            throws Exception {
        open = new CountDownLatch(1);
        CountDownLatch arrived = new CountDownLatch(carrierCount() + 2);
        HostedHarnessCapabilities capabilities = mock(
                HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.createSession(any())).thenAnswer(invocation -> {
            arrived.countDown();
            try {
                open.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            HarnessSessionRef ref = mock(HarnessSessionRef.class);
            when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
            return ref;
        });
        QwenHostedHarnessConnector connector = connector(client);
        AtomicBoolean allOk = new AtomicBoolean(true);
        AtomicInteger probeProgress = new AtomicInteger();
        List<Thread> callers = new ArrayList<>();
        List<String> sessionIds = new ArrayList<>();
        List<String> unsettled = new ArrayList<>();
        int callerCount = carrierCount() + 2;
        try {
            for (int index = 0; index < callerCount; index++) {
                String sessionId = java.util.UUID.randomUUID().toString();
                sessionIds.add(sessionId);
                callers.add(Thread.ofVirtual().start(() -> {
                    try {
                        connector.createOrLoad("tenant-burst", sessionId,
                                false);
                    } catch (RuntimeException error) {
                        System.err.println("PINNING-MARKER caller " + sessionId
                                + " failed: " + error);
                        allOk.set(false);
                    }
                }));
            }
            // Every caller must park inside its attachment creation
            // before the probe starts, exactly where an attachment
            // monitor would capture the carriers.
            // プローブを始める前に、すべての呼び出し元が接続作成の内部でパークしていなければならない。
            // そこはまさに、接続のモニターがキャリアを捕まえてしまう位置である。
            if (!arrived.await(60, TimeUnit.SECONDS)) {
                throw new IllegalStateException("callers never reached"
                        + " the latched createSession call");
            }
            Thread.sleep(1000);
            Thread probe = Thread.ofVirtual().start(() -> {
                for (int tick = 0; tick < 400; tick++) {
                    probeProgress.incrementAndGet();
                }
            });
            probe.join(30_000);
            assertTrue(!probe.isAlive() && probeProgress.get() >= 400,
                    "virtual-thread probe starved by " + callerCount
                            + " blocked attachment creations (progress="
                            + probeProgress.get()
                            + ") — a map bin monitor pinned its carrier");
        } finally {
            open.countDown();
            // One shared deadline for the whole loop: a per-caller 30 s
            // join budgets (carriers + 2) half-minutes against the
            // method's @Timeout(120), so a wedged caller would abort the
            // run with a bare timeout before the unsettled Session ids
            // are ever reported.
            // ループ全体で1つの期限を共有する。呼び出し元ごとに join で30秒待つと、合計は（キャリア数＋2）
            // ×30秒になり、メソッドの Timeout(120) を超えうる。待機したままの呼び出し元があると、
            // 未確定のセッション ID を示す前に理由の分からないタイムアウトになってしまう。
            long deadline = System.nanoTime()
                    + TimeUnit.SECONDS.toNanos(20);
            for (int index = 0; index < callers.size(); index++) {
                callers.get(index).join(Math.max(1L,
                        TimeUnit.NANOSECONDS.toMillis(
                                deadline - System.nanoTime())));
                if (callers.get(index).isAlive()) {
                    unsettled.add(sessionIds.get(index));
                }
            }
        }
        assertTrue(unsettled.isEmpty(),
                "callers never settled after the latch opened: " + unsettled);
        assertTrue(allOk.get(), "callers failed after the latch opened");
    }

    // 【補足】このテストは上のテストの兄弟版で、接続作成ではなく「初回の SDK クライアント生成」がキャリアを
    // ピン留めしないことを検証する。実際の HTTP サーバー（JDK 付属の HttpServer）で /capabilities の応答を
    // ラッチで止め、client() の初期化中に他の呼び出し元を待たせる。最後に /capabilities が 1 回しか呼ばれない
    // （クライアントを 1 つだけ作る）ことも確認する。
    //
    // Sibling witness for the connector's remaining monitor: the first
    // client() call builds HostedHarnessClient, whose constructor blocks
    // on the capabilities round trip. With synchronized (this) every
    // other cold caller waits on monitorenter and pins its carrier; with
    // the ReentrantLock the waiters park and unmount. A cold burst of
    // carriers+2 callers on distinct Sessions therefore starves an
    // unrelated virtual-thread probe only under the monitor.
    //
    // 日本語
    // コネクターに残っていたモニターに対する兄弟版の再現テスト。最初の client() 呼び出しは HostedHarnessClient を
    // 生成し、そのコンストラクターは capabilities の往復通信でブロックする。synchronized (this) だと、他の初回呼び出し元は
    // すべて monitorenter で待ってキャリアをピン留めする。ReentrantLock なら待機者はパークしてキャリアから外れる。
    // したがって、別々のセッションに対するキャリア数 + 2 個の初回呼び出しが無関係な仮想スレッドのプローブを
    // 飢餓状態にするのは、モニターを使っている場合だけである。
    @Test
    @Timeout(120)
    void coldClientInitMustNotStarveOtherVirtualThreads()
            throws Exception {
        open = new CountDownLatch(1);
        CountDownLatch capabilitiesRequested = new CountDownLatch(1);
        AtomicInteger capabilitiesHits = new AtomicInteger();
        HttpServer server = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        server.createContext("/capabilities", exchange -> {
            capabilitiesHits.incrementAndGet();
            capabilitiesRequested.countDown();
            try {
                open.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            byte[] bytes = ("{\"v\":1,\"mode\":\"http-bridge\","
                    + "\"features\":[\"hosted_harness_private_v1\","
                    + "\"managed_session_journal_delta_v1\"],"
                    + "\"transports\":[\"rest\"],\"hostedHarness\":{"
                    + "\"protocolVersions\":{\"current\":1,"
                    + "\"supported\":[1]},\"bootId\":\"" + BOOT_ID
                    + "\",\"capabilityDigest\":\"" + DIGEST
                    + "\"}}").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        ObjectMapper json = new ObjectMapper();
        server.createContext("/session", exchange -> {
            String requested = json.readTree(exchange.getRequestBody())
                    .get("sessionId").asText();
            byte[] bytes = ("{\"sessionId\":\"" + requested
                    + "\",\"workspaceCwd\":\"/control\","
                    + "\"attached\":true,\"clientId\":\"client-1\"}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.getResponseHeaders().set(
                    "X-Qwen-Harness-Boot-Id", BOOT_ID);
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getHarness().setBaseUrl("http://127.0.0.1:"
                + server.getAddress().getPort());
        properties.getHarness().setHeartbeatInterval(Duration.ZERO);
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession(any(String.class), any(String.class)))
                .thenAnswer(invocation -> new SessionRecord(
                        invocation.getArgument(0),
                        invocation.getArgument(1), "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        // No client injection: every caller funnels through the cold
        // client() initialisation, which is the frame under test.
        // クライアントを注入しない。すべての呼び出し元が検査対象の、初回の client() 初期化を通るように
        // する。
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties, sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        AtomicBoolean allOk = new AtomicBoolean(true);
        AtomicInteger probeProgress = new AtomicInteger();
        List<Thread> callers = new ArrayList<>();
        List<String> sessionIds = new ArrayList<>();
        List<String> unsettled = new ArrayList<>();
        int callerCount = carrierCount() + 2;
        try {
            for (int index = 0; index < callerCount; index++) {
                String sessionId = java.util.UUID.randomUUID().toString();
                sessionIds.add(sessionId);
                callers.add(Thread.ofVirtual().start(() -> {
                    try {
                        connector.createOrLoad("tenant-burst", sessionId,
                                false);
                    } catch (RuntimeException error) {
                        System.err.println("PINNING-MARKER caller "
                                + sessionId + " failed: " + error);
                        allOk.set(false);
                    }
                }));
            }
            // The first caller must be inside the blocking capabilities
            // round trip before the burst can pin anything.
            // バーストが何かをピン留めし得る状態にするため、まず最初の呼び出し元が
            // ブロッキングする capabilities の往復通信の内部にいなければならない。
            if (!capabilitiesRequested.await(30, TimeUnit.SECONDS)) {
                throw new IllegalStateException("the capabilities request"
                        + " never reached the stub");
            }
            // Wait until every caller is parked: a runnable caller would
            // occupy a carrier anyway, so a non-runnable burst is what
            // covers every carrier under a pinning client() frame.
            // すべての呼び出し元がパーク（RUNNABLE 以外）になるまで待つ。実行可能な呼び出し元はどのみちキャリアを
            // 使うので、実行可能でない呼び出し元の集団こそが、ピン留めする client() 内で全キャリアを覆う状況になる。
            long parkedDeadline = System.nanoTime()
                    + TimeUnit.SECONDS.toNanos(20);
            while (System.nanoTime() < parkedDeadline) {
                boolean allParked = true;
                for (Thread caller : callers) {
                    if (caller.getState() == Thread.State.RUNNABLE) {
                        allParked = false;
                        break;
                    }
                }
                if (allParked) {
                    break;
                }
                Thread.sleep(10);
            }
            Thread probe = Thread.ofVirtual().start(() -> {
                for (int tick = 0; tick < 400; tick++) {
                    probeProgress.incrementAndGet();
                }
            });
            probe.join(30_000);
            assertTrue(!probe.isAlive() && probeProgress.get() >= 400,
                    "virtual-thread probe starved by " + callerCount
                            + " callers parked on the cold client()"
                            + " initialisation (progress="
                            + probeProgress.get()
                            + ") — a monitor pinned its carrier");
        } finally {
            open.countDown();
            long deadline = System.nanoTime()
                    + TimeUnit.SECONDS.toNanos(20);
            for (int index = 0; index < callers.size(); index++) {
                callers.get(index).join(Math.max(1L,
                        TimeUnit.NANOSECONDS.toMillis(
                                deadline - System.nanoTime())));
                if (callers.get(index).isAlive()) {
                    unsettled.add(sessionIds.get(index));
                }
            }
            server.stop(0);
            serverExecutor.shutdownNow();
            connector.close();
        }
        assertTrue(unsettled.isEmpty(),
                "callers never settled after the latch opened: "
                        + unsettled);
        assertTrue(allOk.get(), "callers failed after the latch opened");
        // The count is sound only while the fixture keeps the heartbeat
        // interval at zero: a live heartbeat scheduler would fire its own
        // timer-driven /capabilities hits that read as extra builds.
        // この回数が正しいのは、フィクスチャのハートビート間隔がゼロの間だけである。ハートビートが有効だ
        // とタイマーも /capabilities を呼び、追加の構築として数えてしまう。
        assertTrue(capabilitiesHits.get() == 1,
                "cold burst built " + capabilitiesHits.get()
                        + " HostedHarnessClient instances for " + callerCount
                        + " callers");
    }

    // 【補足】仮想スレッドのキャリア数。システムプロパティ jdk.virtualThreadScheduler.parallelism があればその値、
    // なければ CPU コア数（JDK の既定と同じ）。
    private static int carrierCount() {
        return Integer.getInteger("jdk.virtualThreadScheduler.parallelism",
                Runtime.getRuntime().availableProcessors());
    }

    // 【補足】SDK クライアントのモックをリフレクションで private フィールド client に注入したコネクターを作る
    // （クライアント初期化をスキップし、接続作成だけを検証対象にするため）。
    private static QwenHostedHarnessConnector connector(
            HostedHarnessClient client) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession(any(String.class), any(String.class)))
                .thenAnswer(invocation -> new SessionRecord(
                        invocation.getArgument(0),
                        invocation.getArgument(1), "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties, sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }
}
