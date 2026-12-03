package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalHttpRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.io.IOException;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: 外部（EXTERNAL）ワークスペース用プロビジョナーでの「ドレイン（drain）」の処理順序を検証するテスト。
// ドレイン = Harness（エージェントの実行単位）のセッションを閉じる際に、ランタイムを安全に止めて資源を手放す一連の手順:
//   detach（セッション切り離し）→ ack（完了済みツール実行結果の受領確認 acknowledgeV2）→ stop（ワーカー停止。
//   受領書 RuntimeDrainReceipt を得て DB にコミット）→ cleanup（releaseRetired: ストレージ保持者の物理的な後片付け）
// 重要な不変条件:
//   - ack が失敗したら stop しない（結果を受け取ったとランタイムに伝える前に止めると結果が失われる）
//   - 受領書を DB にコミットしてから cleanup する。再起動後は受領書があれば stop をやり直さず cleanup だけ再試行する
//   - 操作権（claim）やライフサイクル権限（lifecycle authority）が失効・変更されたら stop/cleanup に進まない
// Fixture（末尾）は H2 + 偽の時計 + イベント記録付きのプロビジョナー/トランスポートのスタブで、各段階の失敗を注入できる。
// verifySessionDrainResumesOriginal / verifyStorageRetirementResumesOriginal は MySQL 版の
// RuntimeExternalWorkspaceDrainMySqlIT からも呼ばれる（package-private な static メソッド）。
/** Broker sequencing witnesses; physical SQL ownership and native provider proof need separate integration tests.
 * Broker の処理順序を確認するテスト。SQL 上の物理的な所有権とネイティブプロバイダーの証拠には
 * 別の統合テストが必要である。
 */
class RuntimeExternalWorkspaceDrainTest {
    // 【補足】ack（受領確認）の応答が失われるとドレインは失敗し、stop は呼ばれず受領書も無い。
    // ack を直して再ドレインすると ack → stop → cleanup の順に進み、RELEASED になる。
    @Test
    void lostMandatoryAckNeverStopsAndRetryCommitsReceiptBeforeRetiredCleanup() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.events.clear();
            fixture.failAck = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, () -> fixture.drain());
            assertFalse(fixture.events.contains("stop"));
            assertNull(fixture.binding().getDrainReceipt());
            fixture.events.clear();
            fixture.failAck = false;
            fixture.drain();
            assertEquals(List.of("ack", "stop", "cleanup"), fixture.events);
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    // 【補足】ワーカーがセッション切り離し（detach）を拒否した場合、ack の後で初めて stop に格上げ（escalate）する。
    // 停止済みセッションの解放より前に受領書が保存され、セッションは RELEASED になる。
    @Test
    void refusedDetachEscalatesOnlyAfterAckAndPersistsBeforeStoppedSessionRelease() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.refuseDetach = true;
            fixture.events.clear();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();
            assertEquals(List.of("detach", "ack", "stop", "cleanup"), fixture.events);
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertNotNull(fixture.binding().getDrainReceipt());
        }
    }

    // 【補足】cleanup が失敗して受領書だけコミット済みの状態で Broker を再起動すると、
    // 次のドレインはワーカーへの呼び出し（detach/ack/stop）を一切せず cleanup だけを再試行し、受領書も元のまま。
    @Test
    void restartWithCommittedReceiptMakesNoWorkerCallsAndRetriesOnlyCleanup() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.failCleanup = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, () -> fixture.drain());
            var receipt = fixture.binding().getDrainReceipt();
            assertNotNull(receipt);
            fixture.service.close();
            fixture.service = fixture.newService();
            fixture.events.clear();
            fixture.failCleanup = false;
            fixture.drain();
            assertEquals(List.of("cleanup"), fixture.events);
            assertEquals(receipt, fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    // 【補足】stop の応答が遅れている間に時計を 120 秒進めて操作権を失効させ、その後 stop を完了させる。
    // 遅れて来た受領書は保存されず、cleanup も行われない（失効した操作権での書き込みを防ぐフェンシング）。
    @Test
    void lateNativeStopCannotPersistReceiptOrClearAfterItsClaimExpires() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.pendingStop = new CompletableFuture<>();
            fixture.events.clear();
            fixture.service.requestHarnessDrain("tenant", "harness");
            var draining = fixture.service.drainHarnessSession("tenant", "harness");
            var original = fixture.binding();
            assertTrue(fixture.events.contains("stop"));
            fixture.clock.now = fixture.clock.now.plusSeconds(120);
            fixture.pendingStop.complete(fixture.receipt(original));
            assertThrows(CompletionException.class, () -> draining.toCompletableFuture().join());
            assertNull(fixture.binding().getDrainReceipt());
            assertFalse(fixture.events.contains("cleanup"));
        }
    }

    // 【補足】ack の応答待ちの間にライフサイクル操作権（コントロールプレーンのクローズ操作の権限）が変わった場合、
    // runtime_admission_closed で拒否し、stop にも cleanup にも進まない。
    @Test
    void lifecycleClaimChangedWhileAckWaitsCannotReachNativeStop() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.service.release("harness", "runtime").toCompletableFuture().join();
            fixture.service.close();
            fixture.installLifecycleGate();
            fixture.service = fixture.newService();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.events.clear();
            fixture.pendingAck = new CompletableFuture<>();
            var drain = fixture.service.drainHarnessResources("tenant", "harness", fixture.authority, false);
            assertTrue(fixture.events.contains("ack"));
            fixture.lifecycleCurrent = false;
            fixture.pendingAck.complete(null);
            var failure = assertThrows(CompletionException.class, () -> drain.toCompletableFuture().join());
            var denied = org.junit.jupiter.api.Assertions.assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals("runtime_admission_closed", denied.getCode());
            assertFalse(fixture.events.contains("stop"));
            assertFalse(fixture.events.contains("cleanup"));
            assertNull(fixture.binding().getDrainReceipt());
        }
    }

    // 【補足】DB から読み直したバインディングには要求単位の権限が含まれない（installLifecycleGate が null にする）が、
    // cleanup にはドレイン要求時に明示的に渡した権限がそのまま届くことを確認する。
    // cleanup 直前に権限が失効すると拒否され、受領書は残り DRAINING のまま（次回の再試行に備える）。
    @Test
    void retiredCleanupKeepsExplicitAuthorityAfterRepositoryDropsTransientScope() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.failCleanup = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.claimLifecycle();
            assertThrows(CompletionException.class, fixture::drain);
            assertNotNull(fixture.binding().getDrainReceipt());
            fixture.service.close();
            fixture.installLifecycleGate();
            fixture.service = fixture.newService();
            fixture.events.clear();
            fixture.failCleanup = false;
            fixture.expireAtCleanup = true;
            var drain = fixture.service.drainHarnessResources("tenant", "harness", fixture.authority, false);
            var failure = assertThrows(CompletionException.class, () -> drain.toCompletableFuture().join());
            assertEquals(fixture.authority, fixture.cleanupAuthority);
            var denied = org.junit.jupiter.api.Assertions.assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals("runtime_admission_closed", denied.getCode());
            assertEquals(List.of("cleanup-check"), fixture.events, "Saved receipt retries only the guarded cleanup boundary");
            assertNotNull(fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.DRAINING, fixture.binding().getState());
        }
    }

    // 【補足】外部プロバイダーの最初の応答が一時的なエラー（408/429/5xx）なら再試行可能エラーとして返し、
    // バインディングは PROVISIONING・seed とハンドルを保持したまま。Broker 再起動後の再取得では
    // 同じ seed・ハンドル・世代で ensure → provision をやり直す（reconcile ＝既存の照合ではなく作り直し）。
    @ParameterizedTest
    @ValueSource(ints = {408, 429, 502, 503, 504})
    void initialRetryableProviderResponseKeepsSeedAndHandleAndRetryReprovisionsOriginal(int status) throws IOException {
        try (var fixture = new Fixture()) {
            fixture.providerResponds(status);
            var error = assertThrows(CompletionException.class,
                    () -> fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals(status, failure.getStatusCode());
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertTrue(failure.isRetryable());
            var original = fixture.bindings.findActive(fixture.request());
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, original.getState());
            assertNotNull(original.getResourceHandle());
            assertNull(original.getOperationOwner());
            fixture.service.close();
            fixture.service = fixture.newService();
            fixture.events.clear();
            fixture.providerClient = null;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            var ready = fixture.binding();
            assertEquals(original.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(original.getResourceHandle(), ready.getResourceHandle());
            assertEquals(original.getGeneration(), ready.getGeneration());
            assertTrue(fixture.events.contains("provision"));
            assertTrue(fixture.events.contains("ensure"));
            assertFalse(fixture.events.contains("reconcile"));
        }
    }

    // 【補足】JSON でない 200 応答（不正な成功＝502 扱い）や 403（権限なし）は再試行不可とし、
    // バインディングを RECOVERY_BLOCKED にする（何が起きたか分からないので自動では続けない）。
    @ParameterizedTest
    @ValueSource(ints = {200, 403})
    void malformedSuccessAndForbiddenProviderResponsesRemainBlocked(int status) throws IOException {
        try (var fixture = new Fixture()) {
            fixture.providerResponds(status);
            var error = assertThrows(CompletionException.class,
                    () -> fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals(status == 200 ? 502 : 403, failure.getStatusCode());
            assertFalse(failure.isRetryable());
            assertEquals("runtime_external_provider_failed", failure.getCode());
            var blocked = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, blocked.getState());
            assertNotNull(blocked.getResourceHandle());
            assertNull(blocked.getOperationOwner());
        }
    }

    // 【補足】H2 上で verifySessionDrainResumesOriginal を実行する。
    @Test
    void sessionDrainAttestsAndStopsTheOriginalUnleasedBinding() throws Exception {
        verifySessionDrainResumesOriginal(newDataSource());
    }

    // 【補足】まだリース（起動済みランタイム）を持たないバインディングのセッションドレイン。
    //   1. 別 Broker が操作権を持っている間は runtime_close_claim_pending で待たされ、何も呼ばれない
    //   2. 解放後のドレインは、元の seed でランタイムを起動して実体検証し、それから停止する
    //      （ensure → provision → attest → stop）。勝手に新しい ID のランタイムを作らない
    //   3. RELEASED・受領書あり、verifyHarnessStopped（停止確認）も通る
    //   4. その後、別セッションは新しいバインディングで取得できる
    static void verifySessionDrainResumesOriginal(DataSource source) throws Exception {
        try (var fixture = new Fixture(source, "session")) {
            var original = fixture.bindings.findOrCreate(fixture.request());
            assertNotNull(original.getProvisionSeed());
            assertNull(original.getLease());
            fixture.service.requestHarnessDrain("tenant", "harness");

            var warm = fixture.bindings.claimOperation(original.getBindingId(), "other-broker", Duration.ofMinutes(1));
            assertNotNull(warm);
            var pending = assertThrows(CompletionException.class, fixture::drain);
            assertEquals("runtime_close_claim_pending", ((RuntimeBrokerException) pending.getCause()).getCode());
            assertTrue(fixture.events.isEmpty());
            fixture.bindings.releaseOperation(original.getBindingId(), "other-broker", warm.getOperationGeneration());
            fixture.drain();

            var released = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertEquals(original.getProvisionSeed(), released.getProvisionSeed());
            assertEquals(List.of(original.getProvisionSeed()), fixture.provisionedSeeds);
            assertEquals(List.of("ensure", "provision", "attest", "stop"), fixture.events);
            assertEquals(fixture.lease(original.getProvisionSeed()).getLeaseId(), fixture.stopped.getLease().getLeaseId());
            assertNotNull(released.getDrainReceipt());
            assertTrue(released.getDrainReceipt().matches(released));
            try (var connection = fixture.source.getConnection()) {
                connection.setAutoCommit(false);
                fixture.bindings.verifyHarnessStopped(connection, "tenant", "harness");
                connection.rollback();
            }
            fixture.insertSession("other-session");
            var other = fixture.service.acquire("other-session", "other-runtime", "bootstrap").toCompletableFuture().join();
            assertEquals(RuntimeSessionRecord.State.READY, other.getState());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    // 【補足】H2 上で verifyStorageRetirementResumesOriginal を実行する。
    @Test
    void storageRetirementRetriesTheOriginalWhenAttestationFails() throws IOException {
        verifyStorageRetirementResumesOriginal(newDataSource());
    }

    // 【補足】ワークスペース共有（isolation=workspace）のワーカーをストレージ退役（retireStorageBinding）で止めるシナリオ。
    //   1. 起動が 503 で失敗し、ハンドルだけある PROVISIONING のバインディングを作る
    //   2. セッション単位のドレインやストレージのフェンスをしても、共有ワーカーは止めない（イベントなし）
    //   3. 退役: プロバイダー利用不可 → 再試行可能エラー / 実体検証失敗 → workspace_close_identity_unverified。
    //      どちらも元の seed で再試行され、状態・ハンドルは保たれ、stop は呼ばれない
    //   4. 検証が通れば RELEASED になり、3 回とも同じ seed が使われている
    static void verifyStorageRetirementResumesOriginal(DataSource source) throws IOException {
        try (var fixture = new Fixture(source, "workspace")) {
            fixture.providerResponds(503);
            assertThrows(CompletionException.class, () ->
                    fixture.service.warm("harness").toCompletableFuture().join());
            var original = fixture.binding();
            assertNotNull(original.getResourceHandle());
            assertTrue(HarnessOwnership.sharesRuntimeSessions(original.getRequest()));
            fixture.events.clear();
            fixture.provisionedSeeds.clear();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.bindings.requestStorageFence("tenant", "workspace", "retire");
            fixture.drain();
            fixture.service.prepareHarnessResources("tenant", "harness", null).toCompletableFuture().join();
            fixture.service.drainHarnessResources("tenant", "harness", null, false).toCompletableFuture().join();
            assertTrue(fixture.events.isEmpty(), "Session cleanup cannot resume or stop a shared worker even with storage fenced");

            var unavailable = assertThrows(CompletionException.class, () -> fixture.retire(original));
            var providerFailure = (RuntimeBrokerException) unavailable.getCause();
            assertEquals("runtime_external_provider_failed", providerFailure.getCode());
            assertTrue(providerFailure.isRetryable());
            assertNull(fixture.binding().getDrainReceipt());
            fixture.providerClient = null;
            fixture.failAttestation = true;

            var error = assertThrows(CompletionException.class, () -> fixture.retire(original));
            assertEquals("workspace_close_identity_unverified", ((RuntimeBrokerException) error.getCause()).getCode());
            var pending = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
            assertEquals(original.getResourceHandle(), pending.getResourceHandle());
            assertEquals(List.of(original.getProvisionSeed(), original.getProvisionSeed()), fixture.provisionedSeeds);
            assertNull(pending.getLease());
            assertNull(pending.getOperationOwner());
            assertNull(pending.getDrainReceipt());
            assertNull(fixture.stopped);

            fixture.failAttestation = false;
            fixture.retire(original);
            var released = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertEquals(original.getResourceHandle(), released.getResourceHandle());
            assertEquals(List.of(original.getProvisionSeed(), original.getProvisionSeed(), original.getProvisionSeed()),
                    fixture.provisionedSeeds);
            assertTrue(released.getDrainReceipt().matches(released));
        }
    }

    // 【補足】ホスト型ワークスペースでは許可されていない（ファイル系でない）ツールの実行は、ワーカーへ送る前に
    // 400 runtime_payload_invalid で拒否され、実行記録は not_started / workspace_tool_unsupported で完了扱いになる。
    // 完了扱いなので、その後のセッション解放とドレインは通常どおり進む。
    @Test
    void actualHostedDeferredProducerRejectsNonFileBeforeDispatch() {
        try (var fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"web_fetch\",\"input\":{\"url\":\"https://example.test\"}}"; // 【補足】ファイル操作ではないツール（web_fetch）の実行要求
            var prepared = fixture.prepare(payload);
            fixture.events.clear();
            var error = assertThrows(CompletionException.class, () -> fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload).toCompletableFuture().join());
            var refusal = (RuntimeBrokerException) error.getCause();
            assertEquals(400, refusal.getStatusCode());
            assertEquals("runtime_payload_invalid", refusal.getCode());
            assertFalse(fixture.events.contains("execute"));
            assertFalse(fixture.events.contains("ack"));
            var settled = fixture.executions.findByExecutionCallId(prepared.getExecutionCallId());
            assertTrue(settled.isSettled());
            assertEquals("not_started", settled.getExecutionStatus());
            assertEquals("workspace_tool_unsupported", ((Map<?, ?>) settled.getResult().get("error")).get("type"));
            assertTrue(fixture.service.release("harness", "runtime").toCompletableFuture().join());
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(List.of("detach", "ack", "stop", "cleanup"), fixture.events);
        }
    }

    // 【補足】許可されたツールでも PREPARED（準備済み・未実行）の実行記録があれば、セッション解放は runtime_session_busy、
    // ドレインも失敗し、ワーカーには何も呼ばれない（未処理の実行を置き去りにしない）。
    @Test
    void anAllowedPreparedExecutionStillBlocksReleaseAndDrain() {
        try (var fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            var prepared = fixture.prepare("{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"note.txt\"}}");
            fixture.events.clear();
            var error = assertThrows(CompletionException.class,
                    () -> fixture.service.release("harness", "runtime").toCompletableFuture().join());
            assertEquals("runtime_session_busy", ((RuntimeBrokerException) error.getCause()).getCode());
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, fixture::drain);
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executions.findByExecutionCallId(prepared.getExecutionCallId()).getState());
            assertTrue(fixture.events.isEmpty());
        }
    }

    // 【補足】受領書コミット済みのバインディングが再起動で LOST にされても、ドレインは受領書を使って cleanup だけ行い RELEASED にする。
    @Test
    void restartLostWithCommittedReceiptDrainsPastTheStaleSessionAndReleases() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.failCleanup = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, fixture::drain);
            var receipt = fixture.binding().getDrainReceipt();
            assertNotNull(receipt);
            fixture.service.close();
            // The broker restart fences the drained binding LOST (invalidateBinding)
            // while its committed stop receipt survives; the close must admit that
            // receipt instead of permanently refusing and fencing the storage holder.
            // Broker 再起動時にドレイン済みのバインディングが invalidateBinding で LOST にフェンスされて
            // も、コミット済みの停止受領記録は残る。クローズはその記録を受け入れ、恒久的に拒否して
            // ストレージ保持者をフェンスしたままにしてはならない。
            var lost = fixture.bindings.findById("binding");
            assertEquals(RuntimeBindingRecord.State.DRAINING, lost.getState());
            fixture.clock.now = fixture.clock.now.plusSeconds(120);
            // invalidateBinding claims the operation before fencing READY to LOST,
            // and the fence CAS requires that live operation.
            // invalidateBinding は READY を LOST にする前に操作権を取る。フェンスの CAS にはその有効な操作
            // 権が必要である。
            var claim = fixture.bindings.claimOperation("binding", "broker", Duration.ofMinutes(1));
            assertNotNull(claim);
            var fenced = fixture.bindings.compareAndSet(claim, claim.withState(
                    RuntimeBindingRecord.State.LOST, claim.getLease(), fixture.clock.instant()));
            assertNotNull(fenced);
            fixture.service = fixture.newService();
            fixture.events.clear();
            fixture.failCleanup = false;
            // R2-1: the close of a receipt-backed LOST binding must NOT be
            // refused with the permanent workspace_close_execution_unsettled.
            // R2-1。受領記録のある LOST バインディングのクローズを、恒久的な
            // workspace_close_execution_unsettled で拒否してはならない。
            assertDoesNotThrow(fixture::drain);
            // No new worker stop: the saved receipt is reused for the retired cleanup.
            // ワーカーは再度停止せず、退役済みの後始末には保存済みの受領記録を再利用する。
            assertEquals(List.of("cleanup"), fixture.events);
            assertEquals(receipt, fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    // 【補足】受領書なしで LOST にされた（ワーカーはまだ生きている）場合、ドレインはワーカーを stop して受領書を得てから
    // cleanup し、バインディングとセッションを RELEASED にする。
    @Test
    void restartLostLiveWorkerWithoutReceiptStopsForReceiptAndReleases() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.service.close();
            // The restart clears the broker's placements and fences the
            // still-READY binding LOST (invalidateBinding) with no committed
            // stop receipt; the worker is alive and its Session row is active.
            // 再起動により Broker の配置情報が消え、まだ READY だったバインディングが invalidateBinding
            // で LOST にフェンスされる。コミット済み停止受領記録はなく、ワーカーは生存し、そのセッション行
            // はアクティブである。
            var ready = fixture.bindings.findById("binding");
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertNull(ready.getDrainReceipt());
            // invalidateBinding claims the operation before fencing READY to LOST.
            // invalidateBinding は READY を LOST にフェンスする前に操作権を取得する。
            var claim = fixture.bindings.claimOperation("binding", "broker", Duration.ofMinutes(1));
            assertNotNull(claim);
            var fenced = fixture.bindings.compareAndSet(claim, claim.withState(
                    RuntimeBindingRecord.State.LOST, claim.getLease(), fixture.clock.instant()));
            assertNotNull(fenced);
            fixture.bindings.releaseOperation(fenced.getBindingId(), "broker", fenced.getOperationGeneration());
            assertTrue(fixture.sessions.countActiveByBinding("binding", fenced.getGeneration()) > 0);
            fixture.service = fixture.newService();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.events.clear();
            // R2-1: the close must stop the live worker for a receipt instead of
            // refusing before the drain claim and fencing the storage holder.
            // R2-1。クローズは稼働中のワーカーを停止して受領記録を得る必要がある。ドレインの操作権を取る前
            // に拒否して、ストレージ保持者をフェンスしたままにしてはならない。
            fixture.drain();
            assertTrue(fixture.events.contains("stop"), "The live worker is stopped for the receipt");
            assertTrue(fixture.events.contains("cleanup"), "The retired holder is released after the receipt");
            assertNotNull(fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessions.findById(fixture.scope, "runtime").getState());
        }
    }

    /** One UUID-named database per H2 fixture, kept alive for the JVM.
     * H2 フィクスチャごとに UUID 名のデータベースを一つ用意し、JVM の存続中は維持する。
     */
    private static JdbcDataSource newDataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-drain-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    /**
     * Serves the repository's database clock from the fake clock: JDBC lease
     * stamping reads databaseNowPrecise's UNIX_TIMESTAMP() query, so rewriting
     * exactly that statement to literal fake-clock readings lets renewal loops
     * and claim-expiry steps drive lease ends from the MutableClock. The match
     * is exact because SQL_NOW inlines UNIX_TIMESTAMP() into INSERTs, which
     * must pass through unchanged (their row timestamps stay real time).
     *
     * テスト用の時計をリポジトリのデータベース時計として返す。JDBC がリースの時刻を付けるときは
     * databaseNowPrecise の UNIX_TIMESTAMP() クエリを読む。このステートメントだけをテスト時計の値の
     * リテラルに書き換えれば、更新ループと失効手順が MutableClock でリース終了を制御できる。SQL_NOW
     * が INSERT に直接埋め込む UNIX_TIMESTAMP() は変更せず、行の時刻は実時間に保つため、完全一致で
     * 判定する。
     */
    private static DataSource fakeClockDataSource(DataSource delegate, Clock clock) {
        return (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[] {DataSource.class}, (proxy, method, args) -> {
            try {
                if (!method.getName().startsWith("getConnection")) {
                    return method.invoke(delegate, args);
                }
                Connection connection = (Connection) method.invoke(delegate, args);
                return Proxy.newProxyInstance(Connection.class.getClassLoader(),
                        new Class<?>[] {Connection.class}, (cp, cm, ca) -> {
                    try {
                        if (cm.getName().equals("prepareStatement")
                                && ca[0] instanceof String sql
                                && sql.equals("SELECT UNIX_TIMESTAMP(),"
                                        + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))")) {
                            Instant now = clock.instant();
                            Object[] rewritten = ca.clone();
                            rewritten[0] = "SELECT " + now.getEpochSecond()
                                    + ", " + now.getNano() / 1000;
                            return cm.invoke(connection, rewritten);
                        }
                        return cm.invoke(connection, ca);
                    } catch (java.lang.reflect.InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
            } catch (java.lang.reflect.InvocationTargetException error) {
                throw error.getCause();
            }
        });
    }

    // 【補足】テストから現在時刻（now）を自由に進められる時計。リース失効を待たずに再現するために使う。
    private static final class MutableClock extends Clock {
        private Instant now = Instant.parse("2026-10-26T00:00:00Z");
        public ZoneId getZone() { return ZoneOffset.UTC; }
        public Clock withZone(ZoneId zone) { return this; }
        public Instant instant() { return now; }
    }

    // 【補足】テスト環境一式。主なフィールド:
    //   - events: スタブが呼ばれた順に "ensure"/"provision"/"attest"/"detach"/"ack"/"stop"/"cleanup" 等を記録する
    //   - failAck / failCleanup / refuseDetach / failAttestation / pendingAck / pendingStop: 各段階の失敗・遅延の注入スイッチ
    //   - lifecycleCurrent / expireAtCleanup / authority: ライフサイクル権限の検査を再現する
    //   - bindings（本物の JDBC リポジトリ）と repository（サービスに渡す方。installLifecycleGate でプロキシに差し替え可能）
    // 最初に作られるバインディングの ID は固定で "binding"（binding() で参照）。
    private static final class Fixture implements AutoCloseable {
        private final MutableClock clock = new MutableClock();
        private final RuntimeScope scope;
        private final DataSource source;
        private int bindingCount;
        private final JdbcRuntimeBindingRepository bindings;
        private RuntimeBindingRepository repository;
        private final RuntimeLifecycleAuthority authority = new RuntimeLifecycleAuthority("close-operation", 1);
        private boolean lifecycleCurrent = true;
        private boolean expireAtCleanup;
        private RuntimeLifecycleAuthority cleanupAuthority;
        private CompletableFuture<Void> pendingAck;
        private boolean failAttestation;
        private final List<RuntimeProvisionSeed> provisionedSeeds = new ArrayList<>();
        private RuntimeBindingRecord stopped;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final ManagedSchemaJdbcTemplate jdbc;
        private final JdbcWorkspaceExecutionStore ownership;
        private final ContextBinding context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        // The stopped-release ownership guard verifies the boot identity the real
        // provisioner derives from the registration, so the ensure step uses it.
        // 停止後解放の所有権検査は、本番プロビジョナーが登録から導く起動時の識別情報を確認するため、
        // ensure の段階でその情報を使う。
        private final ExternalWorkspaceProvisioner bootIdentity;
        private final List<String> events = new ArrayList<>();
        private boolean failAck;
        private boolean failCleanup;
        private boolean refuseDetach;
        private HttpServer providerServer;
        private ExternalHttpRuntimeClient providerClient;
        private CompletableFuture<RuntimeDrainReceipt> pendingStop;
        // 【補足】外部ワークスペース用プロビジョナーのスタブ。受付・ensure・停止可否の判定は本物（bootIdentity）に委ね、
        // provision / reconcile / stopDrained はイベントを記録して偽のリース・受領書を返す。
        // stopDrained では「実行記録があるなら ack 済みであること」を検査し、ack 前の停止を検出する。
        private final RuntimeProvisioner provider = new RuntimeProvisioner() {
            public String kind() { return ExternalWorkspaceProvisioner.KIND; }
            public RuntimeProvisionRequest createRequest(RuntimeScope selected, String isolation) {
                return new RuntimeProvisionRequest(selected, isolation, kind(), "workspace");
            }
            public boolean supportsDrainedStop() { return true; }
            public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
                return bootIdentity.supportsDrainedStop(binding);
            }
            public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
                return bootIdentity.drainProvisioner(binding) == null ? null : this;
            }
            public void reserveResource(RuntimeBindingRecord binding) {
                bootIdentity.reserveResource(binding);
            }
            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) { return handle != null; }
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) { throw new AssertionError("Seed required"); }
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                events.add("ensure");
                return bootIdentity.ensureResource(request, seed, handle);
            }
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                events.add("provision");
                provisionedSeeds.add(seed);
                return providerClient == null ? CompletableFuture.completedFuture(lease(seed))
                        : providerClient.provision(Map.of("protocolVersion", 1,
                                "provisionRequestId", seed.getProvisionRequestId())).thenApply(ignored -> lease(seed));
            }
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                    RuntimeResourceHandle handle, RuntimeLease previous) {
                events.add("reconcile");
                var lease = lease(seed);
                return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                        lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
            }
            public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
                events.add("stop");
                stopped = binding;
                assertTrue(executions.findByIdempotencyKey("key") == null || events.contains("ack"));
                return pendingStop == null ? CompletableFuture.completedFuture(receipt(binding)) : pendingStop;
            }
        };
        // 【補足】ランタイム通信のスタブ。release=detach、releaseRetired=cleanup、acknowledgeV2=ack に対応する。
        // cleanup では「受領書がコミット済みで、現在のバインディングと一致し、操作権が有効」であることを検査する。
        private final RuntimeTransport transport = new RuntimeTransport() {
            public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                events.add("attest");
                if (failAttestation) {
                    return CompletableFuture.failedFuture(new RuntimeBrokerException(422,
                            "runtime_broker_attestation_conflict", "Original worker was not attested", false));
                }
                return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                        lease.getLeaseId(), lease.getEpoch(), request.getScope(), seed.getProvisionRequestId(), request.getStorageId()));
            }
            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) { return CompletableFuture.completedFuture(null); }
            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                events.add("detach");
                return refuseDetach ? CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "managed_runtime_owner_hold_pending", "Original worker still holds resources", true))
                        : CompletableFuture.completedFuture(true);
            }
            public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
                cleanupAuthority = session.getScope().getLifecycleAuthority();
                var current = binding();
                assertNotNull(current.getDrainReceipt(), "Receipt must commit before physical cleanup");
                assertTrue(current.getDrainReceipt().matches(current));
                assertTrue(current.hasLiveOperationAt(clock.instant()));
                if (repository != bindings) {
                    if (expireAtCleanup) {
                        events.add("cleanup-check");
                        lifecycleCurrent = false;
                    }
                    requireLifecycle(session.getScope().getLifecycleAuthority());
                }
                events.add("cleanup");
                return failCleanup ? CompletableFuture.failedFuture(new IllegalStateException("Crash boundary after receipt"))
                        : CompletableFuture.completedFuture(true);
            }
            public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
                throw new AssertionError("No controls expected");
            }
            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                throw new AssertionError("Use real deferred payload route");
            }
            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference, Map<String, Object> payload) {
                events.add("execute");
                return CompletableFuture.completedFuture(Map.of("executionStatus", "success", "responseParts", List.of()));
            }
            public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                throw new AssertionError("No cancellation expected");
            }
            public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                var saved = executions.findByIdempotencyKey("key");
                assertTrue(saved.isSettled());
                assertEquals(saved.getReference(), reference);
                assertFalse(reference.containsKey("toolName"), "Hosted producer does not persist toolName in its reference");
                assertTrue(binding().hasSameLease(lease));
                if (repository != bindings) {
                    requireLifecycle(session.getScope().getLifecycleAuthority());
                }
                events.add("ack");
                if (pendingAck != null) {
                    return pendingAck;
                }
                return failAck ? CompletableFuture.failedFuture(new IllegalStateException("Lost ACK"))
                        : CompletableFuture.completedFuture(null);
            }
        };
        private RuntimeBrokerService service;

        Fixture() {
            this(newDataSource(), "session");
        }

        // 【補足】初期化手順: スキーマ作成 → 偽時計付き DataSource → 各リポジトリ → 本物の外部プロビジョナー（通信はすべて失敗するスタブ）
        // → EXTERNAL ストレージ登録・ワークスペース実体化・Harness セッション行の挿入 → サービス生成。
        Fixture(DataSource source, String isolation) {
            ManagedSchema.initialize(source);
            this.source = fakeClockDataSource(source, clock);
            scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, isolation);
            bindings = new JdbcRuntimeBindingRepository(this.source, new AesGcmSecretProtector("test", new byte[32]),
                    () -> bindingCount++ == 0 ? "binding" : UUID.randomUUID().toString());
            repository = bindings;
            sessions = new JdbcRuntimeSessionRepository(this.source);
            executions = new JdbcToolExecutionRepository(this.source);
            jdbc = new ManagedSchemaJdbcTemplate(this.source);
            var manager = new DataSourceTransactionManager(this.source);
            ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
            var registrations = new ExternalStorageRegistrationStore(jdbc, manager);
            bootIdentity = new ExternalWorkspaceProvisioner(new ExternalRuntimeClient() {
                public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                    return CompletableFuture.failedFuture(new AssertionError("No allocation in drain fixture"));
                }
                public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                    return CompletableFuture.failedFuture(new AssertionError("No observation in drain fixture"));
                }
                public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                    return CompletableFuture.failedFuture(new AssertionError("No reattach in drain fixture"));
                }
            }, registrations, "provider", Duration.ofSeconds(5));

            // The control plane registers the EXTERNAL storage, materializes the
            // Workspace and pins the Session root before the broker may drain it;
            // the stopped-release ownership guards read exactly those rows.
            // Broker がドレインできるようになる前に、コントロールプレーンは EXTERNAL ストレージを登録し、
            // Workspace を実体化してセッションルートを固定する。停止後解放の所有権検査は、まさにそれらの行
            // を読む。
            registrations.registerExternalStorage("tenant", "register",
                    new ExternalStorageRegistration(
                            new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                            new ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/workspace")));
            new ExternalWorkspaceMaterializationStore(jdbc, manager)
                    .materialize("tenant", "workspace", "Name", "actor", "materialize");
            insertSession("harness");
            service = newService();
        }

        // 【補足】コントロールプレーン側の Harness セッション行（ma_session）を直接挿入する。
        void insertSession(String harnessSessionId) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                    + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                    + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                    + " VALUES ('tenant', ?, 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, 'actor')",
                    harnessSessionId, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1");
        }

        // 【補足】サービスを（再）生成する。close → newService で Broker の再起動を表現する。
        RuntimeBrokerService newService() {
            return RuntimeBrokerTestAccess.service(
                    ignored -> CompletableFuture.completedFuture(scope),
                    provider, transport, repository, sessions, executions, "broker",
                    Duration.ofMinutes(1), Duration.ofMinutes(1), clock,
                    () -> UUID.randomUUID().toString());
        }
        // Lifecycle authorization is an external repository boundary here; MySQL tests
        // separately prove its real row locks and that rejected cleanup retains H.
        // ここでのライフサイクル認可は外部リポジトリとの境界である。実際の行ロックと、後始末が拒否された
        // ときに H を保持することは別の MySQL テストで確認する。
        void installLifecycleGate() {
            repository = (RuntimeBindingRepository) java.lang.reflect.Proxy.newProxyInstance(
                    RuntimeBindingRepository.class.getClassLoader(), new Class<?>[] {RuntimeBindingRepository.class},
                    (proxy, method, args) -> {
                        if (method.getName().equals("requireHarnessCleanup")) {
                            requireLifecycle((RuntimeLifecycleAuthority) args[args.length - 1]);
                            return null;
                        }
                        try {
                            Object result = method.invoke(bindings, args);
                            // JDBC reloading never returns request-scoped authority, including
                            // the binding returned by receipt CAS and periodic renewal.
                            // JDBC の再読み込みは、要求に限定した権限を返さない。受領記録の CAS や定期更新が返す
                            // バインディングも同じである。
                            return result instanceof RuntimeBindingRecord binding ? binding.withLifecycleAuthority(null) : result;
                        } catch (java.lang.reflect.InvocationTargetException failure) {
                            throw failure.getCause();
                        }
                    });
        }
        void requireLifecycle(RuntimeLifecycleAuthority supplied) {
            assertEquals(authority, supplied, "Explicit lifecycle authority must survive repository reloads");
            if (!lifecycleCurrent) {
                throw new RuntimeBrokerException(409, "runtime_admission_closed", "Lifecycle claim changed", false);
            }
        }
        // 【補足】常に指定ステータスで "not-json" を返す偽の外部プロバイダーを立て、provision をそこへ向ける。
        void providerResponds(int status) throws IOException {
            providerServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            providerServer.createContext("/provision", exchange -> {
                exchange.getRequestBody().readAllBytes();
                byte[] body = "not-json".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
                exchange.close();
            });
            providerServer.start();
            providerClient = new ExternalHttpRuntimeClient(URI.create("http://127.0.0.1:" + providerServer.getAddress().getPort()), // 【補足】偽プロバイダーへ接続するクライアント
                    "test-provider-token-1234", Duration.ofSeconds(5));
        }
        RuntimeProvisionRequest request() {
            return provider.createRequest(scope, "session".equals(scope.getIsolationClass()) ? "harness" : null);
        }
        RuntimeBindingRecord binding() { return bindings.findById("binding"); }
        RuntimeLease lease(RuntimeProvisionSeed seed) {
            return new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        }
        RuntimeDrainReceipt receipt(RuntimeBindingRecord binding) {
            return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), clock.instant());
        }
        ToolExecutionRecord prepare(String payload) {
            return service.prepareExecution("harness", "runtime", "key", Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", "sha256:" + DigestUtils.sha256Hex(payload)), null).toCompletableFuture().join();
        }
        // 【補足】セッション取得 → ストレージ所有権の取得 → write_file ツールを準備・実行し、完了と ack まで済ませる共通準備。
        void acquireAndExecute() {
            service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            // The control plane claims storage ownership for the admitted Session
            // before any tool runs; the drain's stopped release verifies that holder.
            // ツールの実行前に、コントロールプレーンは受付済みセッションのストレージ所有権を取得する。
            // ドレインの停止後解放ではその保持者を検証する。
            ownership.claim(context, sessions.findById(scope, "runtime"), bindings.findById("binding"), bindings);
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"note.txt\",\"content\":\"saved\"}}";
            var prepared = prepare(payload);
            service.startExecution("harness", "runtime", prepared.getExecutionCallId(), payload).toCompletableFuture().join();
            assertTrue(executions.findByExecutionCallId(prepared.getExecutionCallId()).isSettled());
            assertTrue(events.contains("ack"));
        }
        // 【補足】Harness セッションのドレインを同期的に実行する（失敗時は CompletionException）。retire はストレージ退役。
        void drain() { service.drainHarnessSession("tenant", "harness").toCompletableFuture().join(); }
        void retire(RuntimeBindingRecord binding) {
            service.retireStorageBinding("tenant", "workspace", "retire",
                    binding.getBindingId(), binding.getGeneration()).toCompletableFuture().join();
        }
        /**
         * The control plane's close operation holds a live lifecycle claim on the
         * harness head (AgentLifecycleOperations stamps operation id, generation
         * and lease); the broker drain must present the matching authority. The
         * broker-side requestHarnessDrain alone leaves the claim columns empty.
         *
         * コントロールプレーンのクローズ操作は、Harness のヘッドに有効なライフサイクル操作権を持つ。
         * AgentLifecycleOperations が操作 ID、世代、リースを記録し、Broker のドレインはそれと一致する
         * 権限を提示する必要がある。Broker 側で requestHarnessDrain を呼ぶだけでは操作権の各列は空のま
         * まである。
         */
        void claimLifecycle() {
            jdbc.update("UPDATE ma_session_head SET operation_id = ?, claim_generation = ?, claim_lease_until = ?"
                    + " WHERE tenant_id = ? AND harness_session_id = ?",
                    authority.operationId(), authority.claimGeneration(),
                    clock.instant().plus(Duration.ofDays(1)).toEpochMilli(),
                    "tenant", "harness");
        }
        public void close() {
            service.close();
            bootIdentity.close();
            if (providerServer != null) {
                providerServer.stop(0);
            }
        }
    }
}
