package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessCoordinator（control-plane/.../session/HarnessCoordinator.java）の
// 「ランタイム準備（provisioning / warm）」段階の単体テスト。
// ワークスペース付きセッションのターンは、Harness に接続（createOrLoad）してプロンプトを送る（submit）前に、
// RuntimeWarmer.warm() でランタイム（作業環境）の起動完了を待つ（HarnessCoordinator.prepareRuntime()）。
// ここで検証する主な性質:
//   1. 準備が終わるまで接続・送信・ターン再試行をしない（順序の保証）
//   2. 待機中の取り消し・リース喪失・タイムアウトで待ちを抜けても、共有の warm Future を cancel/変更しない
//      （同じランタイムを待つ他のターンやセッション作成時の warm に影響させないため）
//   3. 再試行可能なブローカー失敗は「ターン再試行」ではなく「準備の再試行」として扱う
// テストは本物の仮想スレッドでコーディネーターを動かし、Fixture のモックで DB（store）と Harness を模擬する。
class HarnessCoordinatorProvisioningTest {
    @Test
    // 【補足】正常系: warm 完了までは接続も送信もせず、完了後に warm → createOrLoad → submit の順で 1 回だけ送り、
    // ストリームの終端イベントで COMPLETED として記録されることを検証する。
    // awaitPreparation() でコーディネーターが warm Future を待ち始めたのを確認してから、warming.complete() で完了させる。
    void preparationCompletesBeforeTheOriginalTurnLoadsAndSubmitsOnce() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();

            assertThat(fixture.drive.get().isDone()).isFalse();
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.current.retryCount()).isZero();
            fixture.warming.complete(null);
            fixture.join();

            var order = inOrder(fixture.warmer, fixture.harness);
            order.verify(fixture.warmer).warm("session");
            order.verify(fixture.harness).createOrLoad("tenant", "session", false);
            order.verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString());
            verify(fixture.store).recordHarnessEvents(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq("epoch"), argThat(events -> events.stream().anyMatch(event -> event.projection().terminal()
                            && "COMPLETED".equals(event.projection().terminalStatus()))));
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    // 【補足】準備完了の公開イベント（environment.ready）の記録が終わる前に接続（load）しないことを検証する。
    // appendPublicEventIfAbsent を CountDownLatch で一時停止させ、その間に load/送信が起きないことを確かめる。
    // 利用者に「環境準備完了」が見える前にエージェントの出力が先行するのを防ぐ（イベント順序の保証）。
    void readinessPublicationCompletesBeforeLoad() throws Exception {
        CountDownLatch publishing = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            doAnswer(invocation -> {
                publishing.countDown();
                assertTrue(release.await(3, TimeUnit.SECONDS));
                return null;
            }).when(fixture.store).appendPublicEventIfAbsent(eq("tenant"), eq("session"), eq("turn"),
                    eq("environment.ready"), any(), eq(false), anyString());
            try {
                fixture.start();
                fixture.awaitPreparation();
                Future<?> completion = fixture.threads.submit(() -> fixture.warming.complete(null));
                assertTrue(publishing.await(1, TimeUnit.SECONDS));

                fixture.verifyNoLoadOrRetry();
                assertThat(fixture.drive.get().isDone()).isFalse();
                release.countDown();
                completion.get(3, TimeUnit.SECONDS);
                fixture.join();

                verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString());
                assertThat(fixture.failureCode).isNull();
            } finally {
                release.countDown();
            }
        }
    }

    @Test
    // 【補足】準備待ちの間にターンが CANCELLING になったら、送信前取り消し（cancelBeforeAdmission）で終わり、
    // 共有の warm Future は cancel しないこと、warm が後から完了しても接続しないことを検証する。
    void cancellationWhilePreparingDoesNotCancelSharedWarmOrLoadAfterLateCompletion() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();
            fixture.current = turn(0, false, "CANCELLING", null);
            fixture.join();

            verify(fixture.store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.warming.isCancelled()).isFalse();
        }
    }

    @Test
    // 【補足】再試行可能な失敗の後の待機（バックオフ: retryDelay=4 秒）中に取り消されたら、
    // 2 回目の warm を開始せずに終わることを検証する。findTurn の 2 回目の読み取りをバックオフ突入の合図にしている。
    void cancellationDuringRetryBackoffDoesNotStartAnotherWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false, Duration.ofSeconds(4))) {
            fixture.warming.completeExceptionally(new RuntimeBrokerException(503,
                    "any_retryable_broker_error", "Try again", true));
            AtomicInteger reads = new AtomicInteger();
            CountDownLatch backoffEntered = new CountDownLatch(1);
            when(fixture.store.findTurn("tenant", "session", "turn")).thenAnswer(invocation -> {
                if (reads.incrementAndGet() == 2) {
                    backoffEntered.countDown();
                }
                return Optional.ofNullable(fixture.row());
            });
            fixture.start();
            assertTrue(backoffEntered.await(1, TimeUnit.SECONDS));
            fixture.current = turn(0, false, "CANCELLING", null);
            fixture.join();

            verify(fixture.store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
            verify(fixture.warmer).warm("session");
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.warming.isCancelled()).isFalse();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"CANCELLED", "COMPLETED", "missing"})
    // 【補足】準備中に別の経路でターンが確定（CANCELLED / COMPLETED）または削除された場合、
    // warm 完了後も接続せず、失敗も記録しないことを検証する（@ValueSource で 3 パターンを繰り返す）。
    void aTurnSettledElsewhereDoesNotLoadAfterPreparation(String status) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();
            fixture.current = "missing".equals(status) ? null : turn(0, false, status, null);
            fixture.warming.complete(null);
            fixture.join();

            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    // 【補足】準備のタイムアウト（ここでは 30ms）で runtime_preparation_timeout として失敗するが、
    // 共有の warm Future は完了も cancel もさせないことを検証する。
    void preparationTimeoutDoesNotMutateTheSharedWarmFuture() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.warming.isCancelled()).isFalse();
        }
    }

    @Test
    // 【補足】ディスパッチのリース（処理権）更新に失敗したら接続・送信をせずに抜けることを検証する。
    // shortLease=true でリースを 100ms・更新間隔 20ms にし、leaseOwned=false で renewTurn を失敗させる。
    // 失敗も記録しない（処理権は別のサーバーに移っており、そちらが続きを担うため）。
    void aLostDispatchLeasePreventsLoadWithoutCancellingSharedWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), true)) {
            fixture.start();
            fixture.awaitPreparation();
            fixture.leaseOwned.set(false);
            assertTrue(fixture.leaseLossObserved.await(1, TimeUnit.SECONDS));
            fixture.join();

            verify(fixture.harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】DB 上のターン行でリース所有者が変わった、またはリース期限が切れた場合も、warm の完了を待たずに
    // 抜けることを検証する（prepareRuntime() のループが毎回ターン行を読み直して確認している）。
    void aChangedOrExpiredDispatchLeaseStopsTheWaitBeforeWarmCompletes(boolean expired) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();
            if (expired) {
                fixture.leaseUntil = 0L;
            } else {
                fixture.currentOwner = "another-owner";
            }
            fixture.join();

            assertThat(fixture.warming.isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】再試行不可能な準備失敗はターンを失敗で終えることを検証する。
    //   - ブローカーの失敗（CompletionException に包まれていても中身を取り出す）→ そのコード runtime_broker_provision_failed
    //   - それ以外の想定外の例外 → runtime_warm_failed
    void preparationFailureTerminatesBeforeLoad(boolean brokerFailure) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.warming.completeExceptionally(brokerFailure
                    ? new CompletionException(new RuntimeBrokerException(503, "runtime_broker_provision_failed",
                            "Provisioning failed", false))
                    : new IllegalStateException("Unexpected warm failure"));
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo(brokerFailure
                    ? "runtime_broker_provision_failed" : "runtime_warm_failed");
            fixture.verifyNoLoadOrRetry();
        }
    }

    @Test
    // 【補足】再試行可能なブローカー失敗（1 回目の warm が 503 retryable）なら warm だけやり直し、
    // ターンの再試行回数（retryCount）を増やさずに送信まで進むことを検証する。
    // ターン再試行には上限があるため、一時的な準備失敗でそれを消費しないようにしている。
    void retryableBrokerFailureRetriesPreparationThenSubmitsWithoutATurnRetry() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            when(fixture.warmer.warm("session")).thenReturn(CompletableFuture.failedFuture(
                    new RuntimeBrokerException(503, "any_retryable_broker_error", "Try again", true)), fixture.warming);
            fixture.start();
            fixture.awaitPreparation();

            verify(fixture.warmer, times(2)).warm("session");
            fixture.verifyNoLoadOrRetry();
            fixture.warming.complete(null);
            fixture.join();

            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString());
            assertThat(fixture.current.retryCount()).isZero();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    // 【補足】再試行可能な失敗が続いても、全体で 1 つの準備タイムアウトを共有し、時間切れで止まることを検証する。
    // 再試行ごとにタイムアウトをリセットすると、永遠に待ち続けてしまうため。
    void repeatedRetryableBrokerFailuresShareOnePreparationTimeout() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.warming.completeExceptionally(new RuntimeBrokerException(503,
                    "any_retryable_broker_error", "Still unavailable", true));
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.current.retryCount()).isZero();
        }
    }

    @Test
    // 【補足】RuntimeWarmer が無効なら warm を呼ばずに即座に接続・送信することを検証する。
    void disabledWarmerLoadsImmediately() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            when(fixture.warmer.isEnabled()).thenReturn(false);
            fixture.start();
            fixture.join();

            verify(fixture.warmer, never()).warm(anyString());
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    // 【補足】ワークスペースに紐づかないテキストのみのセッションは、warm を開始はするが完了を待たずに送信することを検証する。
    void unboundTextSessionsDoNotWaitForOptionalWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.session = new SessionRecord("tenant", "session", "qwen-code", null,
                    "ACTIVE", null, null, 0, 0, 1, 1, null, 1);
            when(fixture.harness.isWorkspaceFilesAvailable()).thenReturn(false);
            fixture.start();
            fixture.join();

            verify(fixture.warmer).warm("session");
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    // 【補足】すでに送信済み（submitted=true, epoch あり）のターンは、warm の完了を待たずに
    // recoverManagedRuntime() で復旧し、再送信（submit）はしないことを検証する。
    void submittedTurnsRecoverWithoutWaitingForOptionalWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, true, "RUNNING", "epoch");
            fixture.session = workspaceSession("boot");
            fixture.start();
            fixture.join();

            verify(fixture.warmer).warm("session");
            verify(fixture.harness).recoverManagedRuntime("tenant", "session", false);
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】準備完了後の接続（load）がワークスペース利用不可で拒否された場合、通常のターン再試行予算
    // （maxPreAdmissionRetries=2）を消費し、3 回目で失敗確定することを検証する。
    // legacy=true は旧形式の HTTP 409 拒否、false は新形式の HarnessSessionRefusedFailure（503）。
    // budgetExemptFailures（予算に数えない失敗）が 0 のままであること、つまり準備の特例扱いにならないことも確かめる。
    void aLoadRefusalAfterPreparationStillMeetsTheOriginalBudget(boolean legacy) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.warming.complete(null);
            fixture.refusal = legacy
                    ? new HarnessHttpFailure("Workspace unavailable", null, 409, "{}", Map.of("code", "workspace_unavailable"))
                    : new HarnessSessionRefusedFailure("Workspace unavailable", null, 503, "workspace_runtime_unavailable");
            for (int attempt = 0; attempt < 3; attempt++) {
                fixture.start();
                fixture.join();
            }

            assertThat(fixture.failureCode).isEqualTo(legacy ? "workspace_unavailable" : "workspace_runtime_unavailable");
            assertThat(fixture.current.retryCount()).isEqualTo(2);
            assertThat(fixture.current.budgetExemptFailures()).isZero();
            verify(fixture.store, times(2)).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(false));
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
        }
    }

    // 【補足】ワークスペース（ContextBinding）付きのセッションを作る。bootId を渡すと接続済み（epoch あり）の状態になる。
    private static SessionRecord workspaceSession(String bootId) {
        return new SessionRecord("tenant", "session", "qwen-code", null, null, "ACTIVE", bootId, bootId == null ? null : "epoch",
                0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1),
                "yolo", "hosted-workspace-files/1");
    }

    // 【補足】失敗回数・送信済みフラグ・状態・epoch を指定してターン行を作るヘルパー。
    private static TurnRecord turn(int failures, boolean submitted, String status, String epoch) {
        return new TurnRecord("tenant", "session", "turn", "prompt",
                List.of(Map.of("type", "text", "text", "hello")), "sha256:" + "a".repeat(64),
                status, submitted, epoch, 0L, null, Long.MAX_VALUE, failures, failures, 0,
                null, null, null, 1, 1, null, 1);
    }

    // 【補足】テスト用の組み立て一式。主なモックの意図:
    //   - executor.execute: 仮想スレッドで実行しつつ、最初のタスクを drive に保存して join() で完了を待てるようにする
    //   - store.claimTurn / findTurn / renewTurn: 可変フィールド current・currentOwner・leaseUntil・leaseOwned を返し、
    //     テスト途中で状態（取り消し・リース喪失など）を差し替えられるようにする
    //   - store.scheduleTurnRetry / failTurn: 再試行回数の加算と失敗コード（failureCode）の記録を模擬する
    //   - harness.createOrLoad / submit / stream: 接続（refusal が設定されていれば例外）、受付、終端イベント 1 件のストリーム
    // volatile は複数スレッド間で値の更新を即座に見せるための Java の修飾子。
    private static final class Fixture implements AutoCloseable {
        private final AgentStateStore store = mock(AgentStateStore.class);
        private final HarnessConnector harness = mock(HarnessConnector.class);
        private final RuntimeWarmer warmer = mock(RuntimeWarmer.class);
        private final WarmFuture<Void> warming = new WarmFuture<>();
        private final ExecutorService threads = Executors.newVirtualThreadPerTaskExecutor();
        private final AtomicReference<Future<?>> drive = new AtomicReference<>();
        private final AtomicBoolean leaseOwned = new AtomicBoolean(true);
        private final CountDownLatch leaseLossObserved = new CountDownLatch(1);
        private final HarnessCoordinator coordinator;
        private volatile TurnRecord current = turn(0, false, "RUNNING", null);
        private volatile SessionRecord session = workspaceSession(null);
        private volatile RuntimeException refusal;
        private volatile String failureCode;
        private volatile String currentOwner;
        private volatile Long leaseUntil = Long.MAX_VALUE;

        private Fixture(Duration timeout, boolean shortLease) {
            this(timeout, shortLease, Duration.ofMillis(5));
        }

        private Fixture(Duration timeout, boolean shortLease, Duration retryDelay) {
            ExecutorService executor = mock(ExecutorService.class);
            doAnswer(invocation -> {
                FutureTask<Void> task = new FutureTask<>((Runnable) invocation.getArgument(0), null);
                drive.compareAndSet(null, task);
                threads.execute(task);
                return null;
            }).when(executor).execute(any(Runnable.class));
            doAnswer(invocation -> threads.submit((Runnable) invocation.getArgument(0)))
                    .when(executor).submit(any(Runnable.class));
            when(warmer.isEnabled()).thenReturn(true);
            when(warmer.warm("session")).thenReturn(warming);
            when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
            when(store.requireSession("tenant", "session")).thenAnswer(invocation -> session);
            when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                    .thenAnswer(invocation -> {
                        currentOwner = invocation.getArgument(3);
                        return Optional.ofNullable(row());
                    });
            when(store.findTurn("tenant", "session", "turn")).thenAnswer(invocation -> Optional.ofNullable(row()));
            when(store.renewTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                    .thenAnswer(invocation -> {
                        if (!leaseOwned.get()) {
                            leaseLossObserved.countDown();
                        }
                        return leaseOwned.get();
                    });
            doAnswer(invocation -> {
                if (leaseOwned.get()) {
                    current = turn(current.retryCount() + 1, current.submissionAttempted(),
                            current.status(), current.harnessEventEpoch());
                }
                return null;
            }).when(store).scheduleTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong(), anyBoolean());
            doAnswer(invocation -> {
                failureCode = invocation.getArgument(4);
                return null;
            }).when(store).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
            when(harness.createOrLoad("tenant", "session", false)).thenAnswer(invocation -> load());
            when(harness.recoverManagedRuntime("tenant", "session", false)).thenAnswer(invocation -> load());
            when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot")))
                    .thenReturn(true);
            doAnswer(invocation -> {
                current = turn(current.retryCount(), true, current.status(), current.harnessEventEpoch());
                return null;
            }).when(store).markSubmissionAttempted(eq("tenant"), eq("session"), eq("turn"), anyString());
            when(harness.submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString()))
                    .thenReturn(new Admission(0, "epoch"));
            doAnswer(invocation -> {
                current = turn(0, true, current.status(), "epoch");
                return null;
            }).when(store).recordAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch"), eq(0L));
            when(harness.stream("tenant", "session", 0, "epoch")).thenAnswer(invocation -> terminalStream());
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setLoadTimeout(timeout);
            properties.getDispatch().setMaxPreAdmissionRetries(2);
            properties.getDispatch().setRetryInitialDelay(retryDelay);
            if (shortLease) {
                properties.getDispatch().setLeaseDuration(Duration.ofMillis(100));
                properties.getDispatch().setLeaseRenewInterval(Duration.ofMillis(20));
            }
            coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(), warmer,
                    executor, Clock.systemUTC(), properties);
        }

        private Attachment load() {
            if (refusal != null) {
                throw refusal;
            }
            return new Attachment("boot", null, 0L, "epoch");
        }

        private TurnRecord row() {
            TurnRecord value = current;
            return value == null ? null : new TurnRecord(value.tenantId(), value.sessionId(), value.turnId(),
                    value.promptId(), value.input(), value.payloadDigest(), value.status(), value.submissionAttempted(),
                    value.harnessEventEpoch(), value.harnessLastEventId(), currentOwner, leaseUntil,
                    value.retryCount(), value.consecutiveFailures(), value.budgetExemptFailures(), value.retryAfter(),
                    value.errorCode(), value.errorMessage(), value.createdAt(), value.updatedAt(), value.completedAt(), value.version());
        }

        private void start() {
            drive.set(null);
            coordinator.dispatch("tenant", "session", "turn");
        }

        private void awaitPreparation() throws InterruptedException {
            assertTrue(warming.awaited.await(1, TimeUnit.SECONDS));
        }

        private void join() throws Exception {
            drive.get().get(3, TimeUnit.SECONDS);
        }

        private void verifyNoLoadOrRetry() {
            verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
            verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString());
            verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
        }

        @Override
        public void close() throws InterruptedException {
            coordinator.close();
            threads.shutdownNow();
            assertTrue(threads.awaitTermination(3, TimeUnit.SECONDS));
        }
    }

    // 【補足】get(timeout) が呼ばれた（＝コーディネーターが準備の待機に入った）ことを awaited ラッチで知らせる CompletableFuture。
    // newIncompleteFuture() を上書きし、whenComplete() などで派生した Future も同じラッチを共有させている
    // （HarnessCoordinator.warmRuntime() は派生 Future を返すため、これが無いと待機開始を検知できない）。
    private static final class WarmFuture<T> extends CompletableFuture<T> {
        private final CountDownLatch awaited;

        private WarmFuture() {
            this(new CountDownLatch(1));
        }

        private WarmFuture(CountDownLatch awaited) {
            this.awaited = awaited;
        }

        @Override
        public <U> CompletableFuture<U> newIncompleteFuture() {
            return new WarmFuture<>(awaited);
        }

        @Override
        public T get(long timeout, TimeUnit unit) throws InterruptedException, ExecutionException, TimeoutException {
            awaited.countDown();
            return super.get(timeout, unit);
        }
    }

    // 【補足】turn_complete（stopReason=end_turn）を 1 件だけ返して終わる偽のイベントストリーム。
    private static SourceStream terminalStream() {
        return new SourceStream() {
            private boolean emitted;

            @Override
            public String eventEpoch() {
                return "epoch";
            }

            @Override
            public SourceEvent next() {
                if (emitted) {
                    return null;
                }
                emitted = true;
                return new SourceEvent(1L, "turn_complete", Map.of("stopReason", "end_turn"), "prompt", Map.of());
            }

            @Override
            public void close() {
            }
        };
    }
}
