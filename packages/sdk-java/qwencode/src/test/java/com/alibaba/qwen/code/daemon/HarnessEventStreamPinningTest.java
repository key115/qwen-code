package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

// Regression witness for the hosted-Harness wedge at
// https://github.com/QwenLM/qwen-code/issues/13333 : each Turn's SSE
// reader runs on a virtual thread (the managed-agent server's
// newVirtualThreadPerTaskExecutor). If HarnessEventStream.next() holds a
// monitor across the blocking socket read, every reader pins its carrier
// (JDK 21), and once open streams reach the carrier count no other
// virtual thread in the process ever runs again. The witness opens
// carriers+2 streams whose bodies never arrive, lets the readers reach
// the blocking read, and then proves an unrelated virtual-thread probe
// still gets scheduled. On JDK 24+ (JEP 491) monitors no longer pin, so
// the behavior-level assertion holds there regardless of the locking
// shape; the discriminative power lives on JDK 21.
//
// 日本語
// Hosted Harness が固まる不具合（issue #13333）の回帰検証（regression witness）。
// 各ターンの SSE 読み取りは仮想スレッド（virtual thread。managed-agent サーバーの
// newVirtualThreadPerTaskExecutor）上で動く。HarnessEventStream.next() がブロッキングなソケット読み取りの間
// モニター（synchronized のロック）を握っていると、JDK 21 では各読み取りスレッドがキャリアスレッドを
// ピン留め（pin）してしまう。開いているストリーム数がキャリア数に達すると、プロセス内の他の仮想スレッドは
// 二度と実行されなくなる。
// この検証では、本文が永遠に届かないストリームを「キャリア数 + 2」本開き、読み取りスレッドが
// ブロッキング読み取りに入るのを待ってから、無関係な仮想スレッド（probe）がまだスケジュールされることを示す。
// JDK 24 以降（JEP 491）はモニターがピン留めしなくなるので、ロックの実装に関係なくこの振る舞いの検証は通る。
// 不具合を判別できるのは JDK 21 上で実行したときである。
//
// 【補足】このファイルの役割: 上記の仮想スレッド枯渇（starvation）が再発しないことを確認するテスト。
// 偽サーバーは HeldStreamHarness。carrierCount() は HarnessEventStreamCarrierCountTest からも使われる。
// 【補足】ピン留めとは: 仮想スレッドがブロックすると通常はキャリア（OS スレッド）を手放して他の仮想スレッドに
// 譲るが、JDK 21 では synchronized ブロック内でブロックするとキャリアを手放せない。全キャリアが
// 占有されると、新しい仮想スレッドは一切動けなくなる。
class HarnessEventStreamPinningTest {
    private HeldStreamHarness harness;

    @BeforeEach
    void setUp() throws IOException {
        harness = HeldStreamHarness.start();
    }

    @AfterEach
    void tearDown() {
        if (harness != null) {
            harness.stop();
        }
    }

    @Test
    @Timeout(120)
    void blockingStreamReadersMustNotStarveOtherVirtualThreads()
            throws Exception {
        assumeTrue(virtualThreadsAvailable(),
                "virtual threads unavailable on this JDK");
        int carriers = carrierCount();
        int streamCount = carriers + 2;
        List<HarnessEventStream> streams = new ArrayList<>();
        List<Thread> readers = new ArrayList<>();
        AtomicInteger probeProgress = new AtomicInteger();
        boolean probeFinished = false;
        marker("streams-about-to-open carriers=" + carriers);
        // No try-with-resources: on a pinning runtime, blocked readers keep
        // their stream monitors, so client.close() would wedge this thread
        // on one of them before the assertion can fire.
        // try-with-resources は使わない。ピン留めが起きる実行環境では、ブロックした読み取り側が
        // ストリームのモニターを握ったままなので、自動で client.close() が呼ばれるとこのスレッドが
        // そこで固まり、アサーションに到達できなくなる。
        HostedHarnessClient client = harness.client();
        try {
            HarnessSessionRef session = client.createSession(
                    CreateHarnessSession.builder()
                            .harnessSessionId(HeldStreamHarness.SESSION_ID)
                            .build());
            for (int index = 0; index < streamCount; index++) {
                streams.add(client.streamEvents(
                        StreamHarnessEvents.builder()
                                .session(session)
                                .lastEventId(0)
                                .eventEpoch(HeldStreamHarness.EVENT_EPOCH)
                                .build()));
            }
            marker("streams-opened " + streams.size());
            for (HarnessEventStream stream : streams) {
                readers.add(startVirtualThread(() -> {
                    try {
                        stream.next();
                    } catch (RuntimeException expectedOnClose) {
                        // The test closes the streams from the main thread.
                        // ストリームはテストのメインスレッドから閉じる。
                    }
                }));
            }
            marker("readers-started");
            // Let every reader reach the blocking socket read inside
            // next(); on a pinning runtime that is when each carrier is
            // captured.
            // すべての読み取り側が next() 内のブロッキングなソケット読み取りに到達するまで待つ。
            // ピン留めが起きる環境では、この時点で各キャリアが占有される。
            sleepUnchecked(2000);
            // 【補足】probe = 無関係な仮想スレッド。10ms スリープを 200 回繰り返す（約 2 秒）。
            // 30 秒以内に 200 回進めば「他の仮想スレッドも普通にスケジュールされている」と判断できる。
            Thread probe = startVirtualThread(() -> {
                for (int tick = 0; tick < 200; tick++) {
                    probeProgress.incrementAndGet();
                    sleepUnchecked(10);
                }
            });
            probeFinished = probeJoinUnchecked(probe, 30000);
            marker("probe-joined finished=" + probeFinished + " progress="
                    + probeProgress.get());
        } finally {
            harness.releaseBodies();
            for (Thread reader : readers) {
                probeJoinUnchecked(reader, 3000);
            }
            if (probeFinished && probeProgress.get() >= 200) {
                for (HarnessEventStream stream : streams) {
                    stream.close();
                }
                client.close();
                marker("streams-closed");
            }
            // A starved probe means readers are still parked on their
            // monitors: any close() here would block uninterruptibly, so
            // leave the daemon virtual threads for the fork's teardown.
            // probe が進めなかった場合、読み取り側はまだモニター上で待機している。ここで close() を
            // 呼ぶと割り込み不能なまま固まるので、仮想スレッド（デーモン扱い）はテストプロセス（fork）
            // 終了時の後片付けに任せる。
        }
        assertTrue(probeFinished && probeProgress.get() >= 200,
                "virtual threads starved within 30 s of " + streamCount
                        + " blocked stream readers on " + carriers
                        + " carriers (progress=" + probeProgress.get()
                        + ") — a reader pinned its carrier");
    }

    // 【補足】Thread.ofVirtual() が存在するか（＝Java 21 以降で実行中か）をリフレクションで判定する。
    // 無ければ assumeTrue によりテストは失敗ではなく「スキップ」になる。
    private static boolean virtualThreadsAvailable() {
        try {
            Thread.class.getMethod("ofVirtual");
            return true;
        } catch (NoSuchMethodException unavailable) {
            return false;
        }
    }

    // The JDK reads jdk.virtualThreadScheduler.parallelism base-10 while
    // Integer.getInteger resolves through Integer.decode, so "0100" would
    // read as 64 while the JVM builds 100 carriers and the witness would
    // under-size its stream fleet. runtime-broker's CarrierCount is the
    // same read; this module cannot see that test tree. Package-private
    // for HarnessEventStreamCarrierCountTest.
    // JDK は jdk.virtualThreadScheduler.parallelism を 10 進数で読むが、
    // Integer.getInteger は Integer.decode を経由する。「0100」は後者だと 64 になり、
    // JVM が 100 本のキャリアスレッドを用意しても検証に使うストリームが足りなくなる。
    // runtime-broker の CarrierCount も同じ方式で読むが、このモジュールからはそのテストを参照できない。
    // HarnessEventStreamCarrierCountTest のためパッケージ内から参照できるようにしている。
    static int carrierCount() {
        String configured =
                System.getProperty("jdk.virtualThreadScheduler.parallelism");
        if (configured == null) {
            return Runtime.getRuntime().availableProcessors();
        }
        // The JDK's own read of parallelism is a bare Integer.parseInt,
        // once, in VirtualThread.createDefaultScheduler: no trim, no
        // catch. A malformed value kills scheduler init there before any
        // witness can run, so leniency here would only mis-size fleets in
        // a JVM that cannot start a virtual thread at all. This models
        // parallelism alone: the JDK also clamps it down to
        // jdk.virtualThreadScheduler.maxPoolSize when that is set, so an
        // externally capped pool makes this read too high.
        // JDK が並列度を読むのは VirtualThread.createDefaultScheduler の中の 1 回だけ
        // で、空白の除去も例外の捕捉もせず Integer.parseInt に渡す。不正な値なら
        // 検証が走る前にスケジューラーの初期化に失敗する。ここだけ寛容に読んでも、
        // 仮想スレッドを開始できない JVM でストリーム数を誤るだけである。ここで扱うのは
        // 並列度だけで、JDK は jdk.virtualThreadScheduler.maxPoolSize が指定されるとその
        // 値を上限にするため、外部で上限を設けたプールに対しては実際より大きな値を返す。
        return Integer.parseInt(configured);
    }

    // 【補足】進捗を標準エラーに "PINNING-MARKER" 付きで出す。テストがタイムアウトした際、ログから
    // どの段階で止まったかを追えるようにするための目印。
    private static void marker(String message) {
        System.err.println("PINNING-MARKER " + message);
    }

    // The module compiles at release 11, where virtual threads do not
    // exist; create them reflectively so the witness compiles everywhere
    // and runs wherever they exist.
    // モジュールのコンパイル対象である Java 11 には仮想スレッドがない。どの環境でも
    // コンパイルでき、仮想スレッドのある環境で検証を実行できるよう、リフレクションで生成する。
    private static Thread startVirtualThread(Runnable task) {
        try {
            Object builder = Thread.class.getMethod("ofVirtual")
                    .invoke(null);
            return (Thread) Class.forName("java.lang.Thread$Builder$OfVirtual")
                    .getMethod("start", Runnable.class)
                    .invoke(builder, task);
        } catch (ReflectiveOperationException error) {
            throw new IllegalStateException(error);
        }
    }

    private static void sleepUnchecked(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private static boolean probeJoinUnchecked(Thread thread, long millis) {
        try {
            thread.join(millis);
            return !thread.isAlive();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        }
    }
}
