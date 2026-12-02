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
            sleepUnchecked(2000);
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
        }
        assertTrue(probeFinished && probeProgress.get() >= 200,
                "virtual threads starved within 30 s of " + streamCount
                        + " blocked stream readers on " + carriers
                        + " carriers (progress=" + probeProgress.get()
                        + ") — a reader pinned its carrier");
    }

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
