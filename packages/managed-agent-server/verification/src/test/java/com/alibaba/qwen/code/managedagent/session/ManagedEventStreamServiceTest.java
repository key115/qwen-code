package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedEventStreamService（Session のイベントを SSE = Server-Sent Events で
// クライアントへ流し続けるサービス）の単体テスト。publicStream()（公開 API 向け）と webShellStream()（Web Shell 向け）の
// 2 つの入口があり、どちらも次の流れで動く:
//   1. 受付時に Session の読み取り権限（Workspace の read grant）を確認
//   2. DB から after 以降のイベントを読み出して送る（reconcile = 取りこぼし分の照合読み出し）
//   3. 以降は SessionEventHub で新しいイベントを待って送る。終端イベント（Session 削除など）で完了
// 検証の中心は「読み取り権限の再確認（recheck）」の頻度と、権限が取り消されたときにいつ止まるか。
// 再確認間隔（readGrantRecheckInterval）内は確認済みの権限を再利用し、毎イベント DB を引かないことで負荷を抑える。
// SseEmitter（Spring の SSE 送信オブジェクト）は匿名サブクラスで send/complete を差し替え、送信回数や終了を記録する。
// 【補足】@CsvSource の (webShell, reconcile) は、2 つの入口 × 「イベントが初回 DB 読み出しで来るか（true）／
// Hub への公開で来るか（false）」の 4 通りを総当たりするための指定。
class ManagedEventStreamServiceTest {
    private static final SessionRecord SESSION = new SessionRecord("tenant",
            "session", "qwen-code", null, "ACTIVE", null, null, 0,
            2, 1, 1, null, 1);

    // 【補足】負のカーソル（after=-1）は 400 invalid_event_cursor で拒否し、ストアを一切読まない。
    @Test
    void rejectsNegativeReconciliationCursorBeforeReadingEvents() {
        AgentStateStore store = mock(AgentStateStore.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, mock(JdbcManagedWorkspaceRegistry.class), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThatThrownBy(() -> agentService.streamEvents(SESSION, -1))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_event_cursor");
                });
        verifyNoInteractions(store);
    }

    // A zero recheck window re-verifies the grant before every event.
    // 再確認の時間枠をゼロにすると、イベントごとに配送前に許可を再確認する。
    // 【補足】再確認間隔 0 で、1 件目を送った瞬間（send の中）に権限を取り消す。2 件目の前に再確認で取り消しを検出し、
    // エラーではなく通常完了（complete）でストリームを閉じる → 送信は 1 件だけ。
    @ParameterizedTest
    @CsvSource({"true,true", "true,false", "false,true", "false,false"})
    void revocationStopsBeforeNextEvent(boolean webShell, boolean reconcile)
            throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        JdbcManagedWorkspaceRegistry registry = mock(JdbcManagedWorkspaceRegistry.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 2, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1), "yolo",
                        "hosted-workspace-files/1");
        when(store.requireSession("tenant", "session")).thenReturn(session);
        AtomicBoolean revoked = new AtomicBoolean();
        when(registry.canRead("tenant", "actor", "ws-a"))
                .thenAnswer(ignored -> !revoked.get());
        List<EventRecord> records = List.of(event(1, false), event(2, true));
        CountDownLatch initialRead = new CountDownLatch(1);
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100))
                .thenAnswer(ignored -> {
                    initialRead.countDown();
                    return reconcile ? records : List.of();
                });
        AtomicInteger sent = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                sent.incrementAndGet();
                revoked.set(true);
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = streamService(agentService, hub,
                executor, emitter, Duration.ZERO);
        try {
            if (webShell) {
                service.webShellStream("tenant", "actor", "session", 0);
            } else {
                service.publicStream("tenant", "actor", "session", 0);
            }
            assertThat(initialRead.await(2, TimeUnit.SECONDS)).isTrue();
            if (!reconcile) {
                hub.publish(records);
            }
            assertThat(stopped.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(sent.get()).isEqualTo(1);
            assertThat(failed).isFalse();
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS)).isTrue();
        }
    }

    // Within the recheck window the stream reuses the verified grant, so a
    // revocation lands at the window's end instead of before the next event.
    // 再確認の時間枠内では確認済みの許可を再利用するため、取り消しが反映されるのは次のイベントの直前で
    // なく時間枠の終了時である。
    // 【補足】再確認間隔 60 秒では、1 件目の直後に取り消しても 2 件目（終端）まで届く。権限確認は受付時と
    // ループ内初回の計 2 回だけ（間隔内は再利用）であることを回数で確認する。
    @ParameterizedTest
    @CsvSource({"true,true", "true,false", "false,true", "false,false"})
    void readGrantIsRecheckedOnAWindow(boolean webShell, boolean reconcile)
            throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        JdbcManagedWorkspaceRegistry registry = mock(JdbcManagedWorkspaceRegistry.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 2, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1), "yolo", null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        AtomicBoolean revoked = new AtomicBoolean();
        AtomicInteger grantChecks = new AtomicInteger();
        when(registry.canRead("tenant", "actor", "ws-a"))
                .thenAnswer(ignored -> {
                    grantChecks.incrementAndGet();
                    return !revoked.get();
                });
        List<EventRecord> records = List.of(event(1, false), event(2, true));
        CountDownLatch initialRead = new CountDownLatch(1);
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100))
                .thenAnswer(ignored -> {
                    initialRead.countDown();
                    return reconcile ? records : List.of();
                });
        AtomicInteger sent = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                sent.incrementAndGet();
                revoked.set(true);
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = streamService(agentService, hub,
                executor, emitter, Duration.ofSeconds(60));
        try {
            if (webShell) {
                service.webShellStream("tenant", "actor", "session", 0);
            } else {
                service.publicStream("tenant", "actor", "session", 0);
            }
            assertThat(initialRead.await(2, TimeUnit.SECONDS)).isTrue();
            if (!reconcile) {
                hub.publish(records);
            }
            assertThat(stopped.await(2, TimeUnit.SECONDS)).isTrue();
            // Both events arrive: the window defers the revocation, and the
            // terminal event still ends the stream.
            // 両方のイベントが届く。時間枠が取り消しの反映を遅らせ、終端イベントで通常どおりストリームが
            // 終わる。
            assertThat(sent.get()).isEqualTo(2);
            assertThat(failed).isFalse();
            // Admission plus the first in-loop check; the window covers the rest.
            // 受付とループ内の初回検査のみを行い、残りはその時間枠に収まる。
            assertThat(grantChecks.get()).isEqualTo(2);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS)).isTrue();
        }
    }

    // A revocation lands once the recheck window expires: the event after
    // the window is no longer delivered and the stream completes.
    // 再確認の時間枠が終わると取り消しが反映され、その後のイベントは配送されずストリームが完了する。
    // 【補足】再確認間隔 500ms。1 件目を送った後に取り消し、1 秒待ってから 2 件目を公開すると、
    // 間隔切れによる再確認で取り消しを検出して 2 件目は送らずに完了する。権限確認は 3 回ちょうど。
    @ParameterizedTest
    @CsvSource({"true", "false"})
    void revocationTakesEffectWhenTheWindowExpires(boolean webShell)
            throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        JdbcManagedWorkspaceRegistry registry = mock(JdbcManagedWorkspaceRegistry.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 2, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1), "yolo", null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        AtomicBoolean revoked = new AtomicBoolean();
        AtomicInteger grantChecks = new AtomicInteger();
        when(registry.canRead("tenant", "actor", "ws-a"))
                .thenAnswer(ignored -> {
                    grantChecks.incrementAndGet();
                    return !revoked.get();
                });
        CountDownLatch initialRead = new CountDownLatch(1);
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100))
                .thenAnswer(ignored -> {
                    initialRead.countDown();
                    return List.of(event(1, false));
                });
        AtomicInteger sent = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch delivered = new CountDownLatch(1);
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                sent.incrementAndGet();
                delivered.countDown();
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = streamService(agentService, hub,
                executor, emitter, Duration.ofMillis(500));
        try {
            if (webShell) {
                service.webShellStream("tenant", "actor", "session", 0);
            } else {
                service.publicStream("tenant", "actor", "session", 0);
            }
            assertThat(delivered.await(2, TimeUnit.SECONDS)).isTrue();
            revoked.set(true);
            // Let the window lapse, then publish: the recheck must observe
            // the revocation instead of delivering the event.
            // 時間枠が終わってから公開する。再確認で取り消しを検出し、イベントを配送しないことを確認する。
            Thread.sleep(1000);
            hub.publish(List.of(event(2, false)));
            assertThat(stopped.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(sent.get()).isEqualTo(1);
            assertThat(failed).isFalse();
            // Admission, the first in-loop check, and the recheck. The exact
            // count is what distinguishes the window from per-event checks;
            // it assumes no >500ms stall inside one event's microsecond-scale
            // processing gap.
            // 受付、ループ内の初回検査、再確認の3回。この正確な回数によりイベントごとの検査と区別する。
            // 通常はマイクロ秒単位である1イベント内の処理間隔で、500ms超の停止が起きないことを前提とする。
            assertThat(grantChecks.get()).isEqualTo(3);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS)).isTrue();
        }
    }

    // An idle stream's revocation is observed by the loop-head recheck:
    // nothing is published, and the stream completes at its first wake past
    // the window — closure within the interval plus one poll interval, as
    // the ReadGrant javadoc states.
    // アイドル中の取り消しはループ先頭の再確認で検出する。イベントを一切公開しなくても、時間枠を過ぎて
    // 最初に起きた時にストリームは完了する。ReadGrant の JavaDoc どおり、閉じるまでの上限は再確認間隔
    // とポーリング1周期の和である。
    // 【補足】イベントが一切来ないアイドル状態でも、ポーリング周期（1 秒）ごとにループ先頭で起きて再確認し、
    // 取り消しから「再確認間隔 + ポーリング 1 周期」以内にストリームを閉じることを確認する。
    // Awaitility は「条件が成り立つまで最大 N 秒待つ」ためのテスト用ライブラリ。
    // ここでは ManagedEventStreamService を匿名サブクラス化し、emitter() を差し替えてテスト用 emitter を返させている。
    @ParameterizedTest
    @CsvSource({"true", "false"})
    void idleStreamClosesAfterRevocationAtTheNextWake(boolean webShell)
            throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        JdbcManagedWorkspaceRegistry registry = mock(JdbcManagedWorkspaceRegistry.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 2, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1), "yolo", null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        AtomicBoolean revoked = new AtomicBoolean();
        AtomicInteger grantChecks = new AtomicInteger();
        when(registry.canRead("tenant", "actor", "ws-a"))
                .thenAnswer(ignored -> {
                    grantChecks.incrementAndGet();
                    return !revoked.get();
                });
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100))
                .thenReturn(List.of());
        AtomicInteger sent = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                sent.incrementAndGet();
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getEvents().setReadGrantRecheckInterval(
                Duration.ofMillis(500));
        properties.getEvents().setPollInterval(Duration.ofSeconds(1));
        properties.getEvents().setHeartbeatInterval(Duration.ofSeconds(30));
        ManagedEventStreamService service = new ManagedEventStreamService(
                agentService, hub, executor, properties) {
            @Override
            SseEmitter emitter() {
                return emitter;
            }
        };
        try {
            if (webShell) {
                service.webShellStream("tenant", "actor", "session", 0);
            } else {
                service.publicStream("tenant", "actor", "session", 0);
            }
            // Admission plus the first in-loop check arm the window; revoke
            // only after both, so closure must come from a LATER recheck.
            // 受付とループ内の初回検査で時間枠が有効になる。両方の後で取り消し、終了が後の再確認によって起
            // きたことを確認する。
            org.awaitility.Awaitility.await().atMost(Duration.ofSeconds(2))
                    .until(() -> grantChecks.get() == 2);
            revoked.set(true);
            assertThat(stopped.await(4, TimeUnit.SECONDS)).isTrue();
            assertThat(sent.get()).isZero();
            assertThat(failed).isFalse();
            assertThat(grantChecks.get()).isGreaterThanOrEqualTo(3);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS))
                    .isTrue();
        }
    }

    // A successful recheck re-anchors the window: the steady-state grant
    // check rate stays bounded for the stream's whole life.
    // 再確認に成功するとその時点から時間枠を取り直す。これによりストリームの存続中、定常時の許可検査の
    // 頻度に上限を保てる。
    // 【補足】間隔 500ms。最初の間隔が切れた後に 3 件まとめて公開すると、最初のイベントの前で 1 回だけ再確認し、
    // その成功時点から間隔を取り直すので残り 2 件は再確認なしで送られる（権限確認は計 3 回、送信は計 4 件）。
    @Test
    void readGrantRecheckReanchorsAfterEachSuccess() throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        JdbcManagedWorkspaceRegistry registry = mock(JdbcManagedWorkspaceRegistry.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 2, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1), "yolo", null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        AtomicInteger grantChecks = new AtomicInteger();
        when(registry.canRead("tenant", "actor", "ws-a"))
                .thenAnswer(ignored -> {
                    grantChecks.incrementAndGet();
                    return true;
                });
        CountDownLatch initialRead = new CountDownLatch(1);
        CountDownLatch delivered = new CountDownLatch(1);
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100))
                .thenAnswer(ignored -> {
                    initialRead.countDown();
                    return List.of(event(1, false));
                });
        AtomicInteger sent = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                sent.incrementAndGet();
                delivered.countDown();
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = streamService(agentService, hub,
                executor, emitter, Duration.ofMillis(500));
        try {
            service.publicStream("tenant", "actor", "session", 0);
            assertThat(delivered.await(2, TimeUnit.SECONDS)).isTrue();
            // Let the first window lapse; the next event's recheck must
            // re-anchor the window over the remaining events. The sleep
            // stays below the 5s poll interval cap on Subscription.await.
            // 最初の時間枠を過ぎてから、次のイベントの再確認で残りのイベントを覆う時間枠が更新されることを
            // 確認する。待機は Subscription.await のポーリング間隔の最大5秒より短くする。
            Thread.sleep(1000);
            hub.publish(List.of(event(2, false), event(3, false),
                    event(4, true)));
            assertThat(stopped.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(sent.get()).isEqualTo(4);
            assertThat(failed).isFalse();
            // Admission, the first in-loop check, and the one re-anchoring
            // recheck; an anchor-once window would check before each event.
            // 受付、ループ内の初回検査、時間枠を更新する再確認1回。最初の一度しか基準時点を設定しなけれ
            // ば、以降はイベントごとに検査してしまう。
            assertThat(grantChecks.get()).isEqualTo(3);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS)).isTrue();
        }
    }

    // The shipped 5-second default covers a quick second delivery: the
    // second event arrives under the first check's window. A zero default
    // would recheck per event; the value itself is pinned in
    // ManagedAgentPropertiesTest.
    // 配布時の既定値5秒なら、すぐに配送する2件目は初回検査の時間枠に収まる。既定値がゼロならイベント
    // ごとに再確認になる。値自体は ManagedAgentPropertiesTest で検証する。
    // 【補足】間隔を指定しない（既定値 5 秒）場合、続けて届いた 2 件目は初回確認の間隔内に収まり、確認は 2 回だけ。
    @Test
    void readGrantRechecksOnTheDefaultWindow() throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        JdbcManagedWorkspaceRegistry registry = mock(JdbcManagedWorkspaceRegistry.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        SessionRecord session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 2, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-a", 1, "storage-a", ".", "config-a", 1), "yolo", null);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        AtomicInteger grantChecks = new AtomicInteger();
        when(registry.canRead("tenant", "actor", "ws-a"))
                .thenAnswer(ignored -> {
                    grantChecks.incrementAndGet();
                    return true;
                });
        List<EventRecord> records = List.of(event(1, false), event(2, true));
        CountDownLatch initialRead = new CountDownLatch(1);
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100))
                .thenAnswer(ignored -> {
                    initialRead.countDown();
                    return List.of();
                });
        AtomicInteger sent = new AtomicInteger();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                sent.incrementAndGet();
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = streamService(agentService, hub,
                executor, emitter);
        try {
            service.publicStream("tenant", "actor", "session", 0);
            assertThat(initialRead.await(2, TimeUnit.SECONDS)).isTrue();
            hub.publish(records);
            assertThat(stopped.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(sent.get()).isEqualTo(2);
            assertThat(failed).isFalse();
            // Admission plus the first in-loop check; the default window
            // covers the second event.
            // 受付とループ内の初回検査を行い、2件目は既定の時間枠に収まる。
            assertThat(grantChecks.get()).isEqualTo(2);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS)).isTrue();
        }
    }

    // 【補足】session.created → turn.completed → session.deleted（終端）の 3 件を送り、削除イベントで閉じることを確認する。
    //   - SSE フレームのメタデータ部分（文字列）に "id:連番" と "event:種別" が入っていること
    //   - ペイロードの型が入口ごとに WebShellEvent / PublicEvent であること
    //   - createdAt の扱いの違い: Web Shell は記録の値（1234, 1, 1）、公開 API は Session 作成イベント以外を 0 にする
    // send の中で Session を DELETED に差し替え、削除後に追加の DB ポーリングをせずに閉じることも見ている。
    @ParameterizedTest
    @CsvSource({"true,true", "true,false", "false,true", "false,false"})
    void deliversDeletionAndClosesWithoutAnotherPoll(boolean webShell,
            boolean reconcile) throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        ManagedAgentService agentService = new ManagedAgentService(store,
                null, null, null, mock(JdbcManagedWorkspaceRegistry.class), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        when(store.requireSession("tenant", "session")).thenReturn(SESSION);
        List<EventRecord> records = List.of(
                new EventRecord("tenant", "session", 1, "event-1", null,
                        "session.created", java.util.Map.of(), false, "source-1", 1234),
                new EventRecord("tenant", "session", 2, "event-2", "turn",
                        "turn.completed", java.util.Map.of(), true, "source-2", 1),
                event(3, true));
        CountDownLatch initialRead = new CountDownLatch(1);
        when(store.findReplayWindow("tenant", "session"))
                .thenReturn(new ReplayWindow(0, 0));
        when(store.findEvents("tenant", "session", 0, 100)).thenAnswer(ignored -> {
            initialRead.countDown();
            return reconcile ? records : List.of();
        });
        List<Object> payloads = new CopyOnWriteArrayList<>();
        List<String> metadata = new CopyOnWriteArrayList<>();
        AtomicBoolean failed = new AtomicBoolean();
        CountDownLatch stopped = new CountDownLatch(1);
        SseEmitter emitter = new SseEmitter() {
            @Override
            public void send(SseEventBuilder builder) {
                var frame = builder.build();
                metadata.add(frame.stream().map(DataWithMediaType::getData)
                        .filter(String.class::isInstance).map(String.class::cast)
                        .collect(java.util.stream.Collectors.joining()));
                frame.stream().map(DataWithMediaType::getData)
                        .filter(data -> !(data instanceof String)).forEach(payloads::add);
                when(store.requireSession("tenant", "session")).thenReturn(
                        new SessionRecord("tenant", "session", "qwen-code",
                                null, "DELETED", null, null, 0,
                                2, 1, 1, 1L, 2));
            }

            @Override
            public void complete() {
                stopped.countDown();
            }

            @Override
            public void completeWithError(Throwable error) {
                failed.set(true);
                stopped.countDown();
            }
        };
        SessionEventHub hub = new SessionEventHub();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = streamService(agentService, hub,
                executor, emitter);
        try {
            if (webShell) {
                service.webShellStream("tenant", null, "session", 0);
            } else {
                service.publicStream("tenant", null, "session", 0);
            }
            assertThat(initialRead.await(2, TimeUnit.SECONDS)).isTrue();
            if (!reconcile) {
                hub.publish(records);
            }
            assertThat(stopped.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(payloads).hasSize(3);
            assertThat(metadata).hasSize(records.size());
            for (int index = 0; index < records.size(); index++) {
                assertThat(metadata.get(index)).contains(
                        "id:" + records.get(index).sequence() + "\n",
                        "event:" + records.get(index).type() + "\n");
            }
            if (webShell) {
                assertThat(payloads).allSatisfy(payload -> assertThat(payload).isInstanceOf(WebShellEvent.class));
                assertThat(payloads).extracting(payload -> ((WebShellEvent) payload).createdAt())
                        .containsExactly(1234L, 1L, 1L);
                assertThat(payloads).extracting(payload -> ((WebShellEvent) payload).sequence())
                        .containsExactly(1L, 2L, 3L);
            } else {
                assertThat(payloads).allSatisfy(payload -> assertThat(payload).isInstanceOf(PublicEvent.class));
                assertThat(payloads).extracting(payload -> ((PublicEvent) payload).createdAt())
                        .containsExactly(1L, 0L, 0L);
                assertThat(payloads).extracting(payload -> ((PublicEvent) payload).sequence())
                        .containsExactly(1L, 2L, 3L);
            }
            assertThat(failed).isFalse();
            executor.shutdown();
            assertThat(executor.awaitTermination(1, TimeUnit.SECONDS)).isTrue();
        } finally {
            executor.shutdownNow();
        }
    }

    // 【補足】テスト用ヘルパー: terminal=true なら終端イベント session.deleted、false なら session.created を作る。
    private static EventRecord event(long sequence, boolean terminal) {
        return new EventRecord("tenant", "session", sequence,
                "event-" + sequence, null,
                terminal ? "session.deleted" : "session.created",
                java.util.Map.of("sessionId", "session"), terminal,
                "source-" + sequence, 1);
    }

    // 【補足】テスト用ヘルパー: 指定の emitter を返すように emitter() を上書きしたサービスを作る。
    // readGrantRecheckInterval が null なら既定値（5 秒）のまま。
    private static ManagedEventStreamService streamService(
            ManagedAgentService agentService, SessionEventHub hub,
            ExecutorService executor, SseEmitter emitter) {
        return streamService(agentService, hub, executor, emitter, null);
    }

    private static ManagedEventStreamService streamService(
            ManagedAgentService agentService, SessionEventHub hub,
            ExecutorService executor, SseEmitter emitter,
            Duration readGrantRecheckInterval) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        if (readGrantRecheckInterval != null) {
            properties.getEvents().setReadGrantRecheckInterval(
                    readGrantRecheckInterval);
        }
        return new ManagedEventStreamService(agentService, hub, executor,
                properties) {
            @Override
            SseEmitter emitter() {
                return emitter;
            }
        };
    }

    // 【補足】Hub に公開されたコミット済みイベントは、次の DB ポーリング（5 秒）を待たずに即座に送信される。
    // DB 読み出し（streamEvents）は初回の 1 回だけであることを確認する。
    @Test
    void pushesCommittedEventsWithoutWaitingForReconciliation()
            throws Exception {
        ManagedAgentService agentService = mock(ManagedAgentService.class);
        when(agentService.requireReadableSession("tenant", null, "session"))
                .thenReturn(SESSION);
        CountDownLatch initialRead = new CountDownLatch(1);
        when(agentService.streamEvents(SESSION, 0))
                .thenAnswer(ignored -> {
                    initialRead.countDown();
                    return List.of();
                });
        EventRecord record = new EventRecord("tenant", "session", 1,
                "event-1", "turn-1", "item.output_text.delta",
                java.util.Map.of("text", "hello"), false, "source-1", 1);
        WebShellEvent webEvent = new WebShellEvent(1, 1, 1, "event-1",
                "session", "turn-1", null, null, "item.output_text.delta", 1,
                java.util.Map.of("text", "hello"), false);
        when(agentService.webShellEvent(record)).thenReturn(webEvent);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getEvents().setPollInterval(Duration.ofSeconds(5));
        properties.getEvents().setHeartbeatInterval(Duration.ofSeconds(30));
        SessionEventHub eventHub = new SessionEventHub();
        DisconnectingEmitter emitter = new DisconnectingEmitter();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = new ManagedEventStreamService(
                agentService, eventHub, executor, properties) {
            @Override
            SseEmitter emitter() {
                return emitter;
            }
        };

        service.webShellStream("tenant", null, "session", 0);
        assertThat(initialRead.await(1, TimeUnit.SECONDS)).isTrue();
        eventHub.publish(List.of(record));

        assertThat(emitter.sendAttempt.await(1, TimeUnit.SECONDS)).isTrue();
        verify(agentService, times(1)).streamEvents(SESSION, 0);
        executor.shutdown();
        assertThat(executor.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
    }

    // 【補足】クライアント切断（send が IOException）は異常ではなく通常の終了として扱い、completeWithError を呼ばない。
    // エラー扱いにすると、ブラウザのタブを閉じるたびにエラーログやエラー応答処理が走ってしまう。
    @Test
    void treatsClientDisconnectAsACompletedStream() throws Exception {
        ManagedAgentService agentService = mock(ManagedAgentService.class);
        when(agentService.requireReadableSession("tenant", null, "session"))
                .thenReturn(SESSION);
        when(agentService.streamEvents(SESSION, 0))
                .thenReturn(List.of());
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getEvents().setHeartbeatInterval(Duration.ZERO);
        DisconnectingEmitter emitter = new DisconnectingEmitter();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        ManagedEventStreamService service = new ManagedEventStreamService(
                agentService, new SessionEventHub(), executor, properties) {
            @Override
            SseEmitter emitter() {
                return emitter;
            }
        };

        service.webShellStream("tenant", null, "session", 0);

        assertThat(emitter.sendAttempt.await(5, TimeUnit.SECONDS)).isTrue();
        executor.shutdown();
        assertThat(executor.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        assertThat(emitter.completedWithError).isFalse();
    }

    // 【補足】テスト用の SseEmitter: send されると常に「クライアント切断」の IOException を投げる。
    private static final class DisconnectingEmitter extends SseEmitter {
        private final CountDownLatch sendAttempt = new CountDownLatch(1);
        private final AtomicBoolean completedWithError = new AtomicBoolean();

        @Override
        public void send(SseEventBuilder builder) throws IOException {
            sendAttempt.countDown();
            throw new IOException("client disconnected");
        }

        @Override
        public void completeWithError(Throwable error) {
            completedWithError.set(true);
        }
    }
}
