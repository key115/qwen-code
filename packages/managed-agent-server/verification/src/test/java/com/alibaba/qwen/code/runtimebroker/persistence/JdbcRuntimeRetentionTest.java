package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: JdbcRuntimeRetention（persistence/src/main/java/.../persistence/JdbcRuntimeRetention.java）の単体テスト。
// JdbcRuntimeRetention は、Runtime Broker が DB に残した古い履歴（終了済みの binding と、その子である
// runtime session・tool execution の行）を保持期間（retention、ここでは MAX_AGE = 30 日）経過後に削除する掃除役（sweeper）。
// sweep(最大経過時間, 1 回の予算, カーソル) を繰り返し呼び、カーソル（Cursor）で走査位置を引き継ぎながら少しずつ削除する。
// 主な検証観点:
//   - 「古い」の判定は DB 時計基準で、境界ちょうどの行は残す（厳密に古い行だけ削除）
//   - 稼働中・未完了・証跡不足・外部から参照されている行は消さない（保護）
//   - 子（execution → session）を先に消してから親（binding）を消す。世代番号や配置の証跡は残す
//   - 途中で失敗したら同一トランザクション内の削除をロールバックする。並行実行しても各行は 1 回だけ消える
// fixture.complete() の戻り値は [削除した execution 数, 削除した session 数, 削除した binding 数] のリスト。
// DB は H2（MySQL 互換モード）。verifyOnDatabase() は JdbcRuntimeRetentionMySqlIT から本物の MySQL でも呼ばれる。
class JdbcRuntimeRetentionTest {
    // 【補足】OLD は確実に保持期間を過ぎた時刻、FUTURE は確実に新しい（削除対象外の）時刻。
    // NO_REFERENCES は「どの binding / execution も外部から参照されていない」とみなす参照ガード。
    private static final Instant OLD = Instant.parse("2000-01-01T00:00:00Z");
    private static final Instant FUTURE = Instant.parse("2100-01-01T00:00:00Z");
    private static final Duration MAX_AGE = Duration.ofDays(30);
    private static final JdbcRuntimeRetention.ReferenceGuard NO_REFERENCES = guard(Set.of(), Set.of());

    // 【補足】DB 時計を 2001-06-01 に固定し（clockSource）、cutoff = DB 時刻 - 30 日 ちょうどの行は残り、
    // 1 ミリ秒でも古い行だけが削除されることを binding / execution / session それぞれで確認する。
    // アプリ側の時計ではなく DB 時計を使うのは、複数ブローカー間で判定基準をそろえるため。
    @Test
    void ageBoundaryUsesTheDatabaseClockAndRequiresStrictlyOlderRows() throws Exception {
        Instant databaseNow = Instant.parse("2001-06-01T00:00:00Z");
        Instant cutoff = databaseNow.minus(MAX_AGE);
        Fixture fixture = new Fixture(clockSource(Fixture.h2(), databaseNow));
        RuntimeBindingRecord boundary = fixture.binding("boundary", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET last_active_at = ? WHERE binding_id = ?",
                Timestamp.from(cutoff), boundary.getBindingId());
        RuntimeBindingRecord older = fixture.binding("older", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET last_active_at = ? WHERE binding_id = ?",
                Timestamp.from(cutoff.minusMillis(1)), older.getBindingId());
        RuntimeBindingRecord completion = fixture.binding("completion", "legacy", false, "RELEASED");
        fixture.session(completion, "session", "RELEASED", cutoff);
        fixture.execution(completion, "session", "at-boundary", "SETTLED", cutoff);
        fixture.execution(completion, "session", "before-boundary", "ABANDONED", cutoff.minusMillis(1));
        RuntimeBindingRecord sessionBoundary = fixture.binding("session-boundary", "legacy", false, "RELEASED");
        fixture.session(sessionBoundary, "boundary-session", "FAILED", cutoff);
        RuntimeBindingRecord sessionOlder = fixture.binding("session-older", "legacy", false, "RELEASED");
        fixture.session(sessionOlder, "older-session", "FAILED", cutoff.minusMillis(1));

        assertEquals(List.of(1, 1, 2), fixture.complete(100, NO_REFERENCES));
        assertNotNull(fixture.bindings.findById(boundary.getBindingId()));
        assertNull(fixture.bindings.findById(older.getBindingId()));
        assertNotNull(fixture.executions.findByExecutionCallId("at-boundary"));
        assertNull(fixture.executions.findByExecutionCallId("before-boundary"));
        assertNotNull(fixture.sessions.findById(completion.getRequest().getScope(), "session"));
        assertNotNull(fixture.sessions.findById(sessionBoundary.getRequest().getScope(), "boundary-session"));
        assertNull(fixture.sessions.findById(sessionOlder.getRequest().getScope(), "older-session"));
    }

    // 【補足】引数検証: 経過時間が 0 以下、1 回の予算（budget）が 1〜1000 の範囲外なら IllegalArgumentException。
    @Test
    void rejectsNonpositiveAgeAndOutOfRangeBudgets() {
        JdbcRuntimeRetention retention = new Fixture().retention(NO_REFERENCES);
        for (Duration age : List.of(Duration.ZERO, Duration.ofSeconds(-1))) {
            assertThrows(IllegalArgumentException.class, () -> retention.sweep(age, 100, null));
        }
        for (int budget : List.of(0, -1, 1001)) {
            assertThrows(IllegalArgumentException.class, () -> retention.sweep(MAX_AGE, budget, null));
        }
    }

    // 【補足】保持期間が非常に長く（100 年）、cutoff が 1970 年（epoch）より前になる場合は何も削除しないことを確認する。
    @Test
    void retentionCutoffBeforeEpochKeepsRecordsAcrossEveryCursorPhase() throws Exception {
        verifyPreEpochCutoff(new Fixture(clockSource(Fixture.h2(), Instant.parse("2001-06-01T00:00:00Z"))));
    }

    // 【補足】カーソル無し（初回）と、各フェーズ（Phase）の途中から再開するカーソルのすべてで、
    // 走査件数 0・削除 0・カーソル null（終了）となり、データが残ることを確認する。
    // epoch 前の時刻は setInstant() が拒否するため、SQL を投げずに早期終了する必要がある。
    private static void verifyPreEpochCutoff(Fixture fixture) throws Exception {
        RuntimeBindingRecord binding = fixture.binding("large-age", "legacy", false, "RELEASED");
        fixture.session(binding, "session", "RELEASED", OLD);
        fixture.execution(binding, "session", "settled", "SETTLED", OLD);
        List<JdbcRuntimeRetention.Cursor> cursors = new ArrayList<>();
        cursors.add(null);
        for (JdbcRuntimeRetention.Phase phase : JdbcRuntimeRetention.Phase.values()) {
            cursors.add(new JdbcRuntimeRetention.Cursor("RELEASED", OLD, binding.getBindingId(), phase, "", ""));
        }
        for (var cursor : cursors) {
            var result = fixture.retention(NO_REFERENCES).sweep(Duration.ofDays(36_500), 100, cursor);
            assertEquals(0, result.bindingsScanned());
            assertEquals(0, result.childrenScanned());
            assertEquals(0, result.bindingsDeleted());
            assertNull(result.cursor());
        }
        assertNotNull(fixture.bindings.findById(binding.getBindingId()));
        assertNotNull(fixture.sessions.findById(binding.getRequest().getScope(), "session"));
        assertNotNull(fixture.executions.findByExecutionCallId("settled"));
    }

    // 【補足】予算 1（1 回に 1 行）でも、子（execution 2 件 → session 1 件）を消してから binding を消すことを確認する。
    // 一方で ma_runtime_slot（世代番号を持つ枠）や ma_tenant_guard、無関係なテナントの ma_session_head / ma_storage は残す。
    // 最後に同じ要求で findOrCreate すると世代番号が +1 されることで、世代の記録が失われていない（古い runtime と取り違えない）ことを示す。
    @Test
    void deletesChildrenBeforeBindingAndPreservesGenerationAndPlacementEvidence() throws Exception {
        Fixture fixture = new Fixture();
        RuntimeBindingRecord binding = fixture.binding("old", "legacy", false, "RELEASED");
        fixture.session(binding, "session", "RELEASED", OLD);
        fixture.execution(binding, "session", "settled", "SETTLED", OLD);
        fixture.execution(binding, "session", "abandoned", "ABANDONED", OLD);
        fixture.execute("INSERT INTO ma_session_head"
                + " (tenant_id, session_id, harness_session_id, head_kind, gmt_create, gmt_modified)"
                + " VALUES (?, ?, ?, 'HARNESS', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                "other-tenant", "other-harness", "other-harness");
        fixture.execute("INSERT INTO ma_storage (tenant_id, storage_id, fence_operation_id)"
                + " VALUES (?, ?, ?)",
                "other-tenant", "other-storage", UUID.randomUUID().toString());

        var total = fixture.complete(1, NO_REFERENCES);

        assertEquals(List.of(2, 1, 1), total);
        assertNull(fixture.bindings.findById(binding.getBindingId()));
        assertNull(fixture.sessions.findById(binding.getRequest().getScope(), "session"));
        assertNull(fixture.executions.findByExecutionCallId("settled"));
        assertNull(fixture.executions.findByIdempotencyKey("settled-key"));
        assertNull(fixture.sessions.findHistorical("tenant-old", "harness", "session"));
        assertEquals(0, fixture.count("ma_tool_execution"));
        assertEquals(1, fixture.count("ma_runtime_slot"));
        assertEquals(1, fixture.count("ma_tenant_guard"));
        assertEquals(1, fixture.count("ma_session_head"));
        assertEquals(1, fixture.count("ma_storage"));
        RuntimeBindingRecord next = fixture.bindings.findOrCreate(binding.getRequest());
        assertEquals(binding.getGeneration() + 1, next.getGeneration());
    }

    // 【補足】履歴が掃除された後に問い合わせても、404（not found）を返すだけで、runtime を新たに起動したり
    // ツールを再実行（redispatch）したりしないことを確認する。
    @Test
    void expiredBrokerHistoryReturnsNotFoundWithoutProvisioningOrRedispatch() throws Exception {
        verifyMissingHistory(new Fixture());
    }

    // 【補足】provisioner と transport は呼ばれたら即失敗するモック。RuntimeTransport は java.lang.reflect.Proxy で
    // インターフェースの全メソッドを横取りする動的プロキシとして作っている（Mockito を使わない簡易モック）。
    // 手順: 掃除前は実行結果を取得・セッション解放できる → complete() で掃除 → 同じ問い合わせが
    // runtime_execution_not_found / runtime_session_not_found（404、リトライ不可）になる → provision・transport 呼び出しは 0 回。
    private static void verifyMissingHistory(Fixture fixture) throws Exception {
        RuntimeBindingRecord binding = fixture.binding("expired-history", "legacy", false, "RELEASED");
        fixture.session(binding, "expired-session", "RELEASED", OLD);
        fixture.execution(binding, "expired-session", "expired-execution", "SETTLED", OLD);
        AtomicInteger provisions = new AtomicInteger();
        AtomicInteger runtimeCalls = new AtomicInteger();
        RuntimeProvisioner provisioner = request -> {
            provisions.incrementAndGet();
            throw new AssertionError("Historical lookup must never provision a Runtime");
        };
        RuntimeTransport transport = (RuntimeTransport) Proxy.newProxyInstance(RuntimeTransport.class.getClassLoader(),
                new Class<?>[] {RuntimeTransport.class}, (proxy, method, arguments) -> {
                    runtimeCalls.incrementAndGet();
                    throw new AssertionError("Historical lookup called Runtime transport: " + method.getName());
                });
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                harness -> CompletableFuture.completedFuture(binding.getRequest().getScope()), provisioner, transport,
                fixture.bindings, fixture.sessions, fixture.executions, "history-reader",
                Duration.ofSeconds(30), Duration.ofSeconds(30))) {
            assertEquals("expired-execution", service.getExecution("harness", "expired-session", "expired-execution")
                    .toCompletableFuture().join().getExecutionCallId());
            assertTrue(service.release("harness", "expired-session").toCompletableFuture().join());

            assertEquals(List.of(1, 1, 1), fixture.complete(1, NO_REFERENCES));

            assertNotFound(service.getExecution("harness", "expired-session", "expired-execution"),
                    "runtime_execution_not_found");
            assertNotFound(service.reconcileExecution("harness", "expired-session", "expired-execution"),
                    "runtime_execution_not_found");
            assertNotFound(service.release("harness", "expired-session"), "runtime_session_not_found");
            assertEquals(0, provisions.get());
            assertEquals(0, runtimeCalls.get());
            assertNull(fixture.executions.findByIdempotencyKey("expired-execution-key"));
            assertNull(fixture.sessions.findById(binding.getRequest().getScope(), "expired-session"));
            assertNull(fixture.bindings.findById(binding.getBindingId()));
            assertEquals(0, fixture.count("ma_tool_execution"));
            assertEquals(0, fixture.count("ma_runtime_session"));
            assertEquals(0, fixture.count("ma_runtime_binding"));
        }
    }

    // 【補足】非同期の結果（CompletionStage）を join() で待ち、原因が 404・指定コード・リトライ不可の
    // RuntimeBrokerException であることを確認する。join() は失敗を CompletionException で包んで投げる。
    private static void assertNotFound(CompletionStage<?> lookup, String code) {
        CompletionException failure = assertThrows(CompletionException.class, () -> lookup.toCompletableFuture().join());
        RuntimeBrokerException missing = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
        assertEquals(404, missing.getStatusCode());
        assertEquals(code, missing.getCode());
        assertFalse(missing.isRetryable());
    }

    // 【補足】削除してはいけないケース: 稼働中の状態（PROVISIONING / READY / DRAINING / LOST / 復旧待ちなど）の binding、
    // 最終アクティブ時刻が新しい binding、新しい子（session / execution）を持つ binding。いずれも 1 件も消えない。
    @Test
    void retainsActiveStatesAndRecentBindingSessionOrCompletionTimes() throws Exception {
        Fixture fixture = new Fixture();
        for (String state : List.of("PROVISIONING", "READY", "DRAINING", "LOST",
                "RECOVERY_BLOCKED", "OPERATOR_RECOVERY")) {
            fixture.binding(state, "legacy", false, state);
        }
        RuntimeBindingRecord recent = fixture.binding("recent", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET last_active_at = " + ManagedSchemaTime.SQL_NOW + " WHERE binding_id = ?",
                recent.getBindingId());
        RuntimeBindingRecord future = fixture.binding("future", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET last_active_at = ? WHERE binding_id = ?",
                Timestamp.from(FUTURE), future.getBindingId());
        RuntimeBindingRecord child = fixture.binding("child", "static", false, "RELEASED");
        fixture.session(child, "new-session", "FAILED", FUTURE);
        fixture.execution(child, "new-session", "new-result", "SETTLED", FUTURE);
        fixture.execution(child, "new-session", "new-abandonment", "ABANDONED", FUTURE);
        RuntimeBindingRecord retainedSession = fixture.binding("recent-session", "legacy", false, "RELEASED");
        fixture.session(retainedSession, "recent-session", "RELEASED", FUTURE);

        assertEquals(List.of(0, 0, 0), fixture.complete(100, NO_REFERENCES));
        assertEquals(10, fixture.count("ma_runtime_binding"));
        assertEquals(2, fixture.count("ma_tool_execution"));
        assertEquals(2, fixture.count("ma_runtime_session"));
    }

    // 【補足】FAILED の binding を消せるのは、provisioner 種別が legacy / static で、かつ起動情報（seed）の 3 列
    // （provision_request_id / provision_seed_ciphertext / credential_key_id）がすべて空の場合だけ。
    // local-process（durable / managed）や、seed 列が 1 つでも残っているものは、実体のプロセスが残っている可能性があるので保持する。
    // 結果: legacy と static の 2 件だけ削除され、5 件が残る。
    @Test
    void failedBindingsRequireLegacyOrStaticAndAllThreeSeedColumnsAbsent() throws Exception {
        Fixture fixture = new Fixture();
        fixture.binding("legacy", "legacy", false, "FAILED");
        fixture.binding("static", "static", false, "FAILED");
        fixture.binding("durable", "local-process", false, "FAILED");
        fixture.binding("managed", "local-process", true, "FAILED");
        for (String column : List.of("provision_request_id", "provision_seed_ciphertext", "credential_key_id")) {
            RuntimeBindingRecord partial = fixture.binding(column, "legacy", false, "FAILED");
            fixture.execute("UPDATE ma_runtime_binding SET " + column + " = ? WHERE binding_id = ?",
                    "present", partial.getBindingId());
        }

        assertEquals(List.of(0, 0, 2), fixture.complete(100, NO_REFERENCES));
        assertEquals(5, fixture.count("ma_runtime_binding"));
    }

    // 【補足】壊れた証跡 JSON（"{"）を持つ行は削除せずにスキップし、掃除全体は止めずに次の健全な行へ進むことを確認する。
    @Test
    void corruptHistoricalEvidenceSkipsTheRowAndContinues() throws Exception {
        Fixture fixture = new Fixture();
        RuntimeBindingRecord corrupt = fixture.binding("corrupt", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET loss_evidence_json = ? WHERE binding_id = ?",
                "{", corrupt.getBindingId());
        fixture.binding("healthy", "legacy", false, "RELEASED");

        assertEquals(List.of(0, 0, 1), fixture.complete(100, NO_REFERENCES));
        assertEquals(1, fixture.count("ma_runtime_binding"));
    }

    // 【補足】操作権（operation）やディスパッチ権（dispatch）の主張（claim）について:
    // リース期限が過去（期限切れ）なら削除してよいが、所有者だけ書かれてリース期限が無い不完全な主張は、
    // 処理中かもしれないので証跡として残す。結果: expired 系の 1 binding（と子）だけ削除される。
    @Test
    void expiredClaimsAllowRetirementButIncompleteClaimsRetainEvidence() throws Exception {
        Fixture fixture = new Fixture();
        RuntimeBindingRecord expired = fixture.binding("expired", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET operation_owner = ?, operation_lease_until = ?, "
                        + "operation_generation = 1 WHERE binding_id = ?", "owner", Timestamp.from(OLD), expired.getBindingId());
        fixture.session(expired, "expired-session", "RELEASED", OLD);
        fixture.execution(expired, "expired-session", "expired-result", "SETTLED", OLD);
        fixture.execute("UPDATE ma_tool_execution SET dispatch_owner = ?, dispatch_lease_until = ?, "
                        + "dispatch_generation = 1 WHERE execution_call_id = ?", "owner", Timestamp.from(OLD), "expired-result");
        RuntimeBindingRecord incomplete = fixture.binding("incomplete-operation", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET operation_owner = ?, operation_generation = 1 "
                + "WHERE binding_id = ?", "owner", incomplete.getBindingId());
        RuntimeBindingRecord dispatch = fixture.binding("incomplete-dispatch", "legacy", false, "RELEASED");
        fixture.session(dispatch, "partial-session", "RELEASED", OLD);
        fixture.execution(dispatch, "partial-session", "partial-result", "SETTLED", OLD);
        fixture.execute("UPDATE ma_tool_execution SET dispatch_owner = ?, dispatch_generation = 1 "
                + "WHERE execution_call_id = ?", "owner", "partial-result");

        assertEquals(List.of(1, 1, 1), fixture.complete(100, NO_REFERENCES));
        assertEquals(2, fixture.count("ma_runtime_binding"));
        assertEquals(1, fixture.count("ma_tool_execution"));
    }

    // 【補足】managed（ストレージ付き local-process）の binding を削除するには、以下のどちらかの証明が必要:
    //   - 一致する drain 受領証（drain_receipt_json）がある
    //   - 喪失証跡（JOURNAL_LOST）に加えて、書き込み停止の証跡（WRITERS_STOPPED）もある
    // 証明なし（unproven）や喪失証跡だけ（loss-only）の binding は残す。まだ書き込んでいるプロセスがあるかもしれないため。
    @Test
    void managedRetirementRequiresMatchingDrainOrLossAndStoppedWriterProof() throws Exception {
        Fixture fixture = new Fixture();
        fixture.binding("unproven", "local-process", true, "RELEASED");
        RuntimeBindingRecord drained = fixture.binding("drained", "local-process", true, "RELEASED");
        RuntimeResourceHandle drainHandle = fixture.handle(drained);
        fixture.execute("UPDATE ma_runtime_binding SET is_drain_requested = TRUE, drain_receipt_json = ? "
                        + "WHERE binding_id = ?",
                new RuntimeDrainReceipt(drained.getBindingId(), drained.getGeneration(),
                        drained.getProvisionSeed().getProvisionRequestId(), drainHandle, OLD).toJson(),
                drained.getBindingId());
        RuntimeBindingRecord stopped = fixture.binding("stopped", "local-process", true, "RELEASED");
        RuntimeResourceHandle stoppedHandle = fixture.handle(stopped);
        RuntimeRecoveryEvidence loss = fixture.evidence(stopped, stoppedHandle,
                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        RuntimeRecoveryEvidence stop = fixture.evidence(stopped, stoppedHandle,
                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED);
        fixture.execute("UPDATE ma_runtime_binding SET loss_evidence_json = ?, stop_evidence_json = ? "
                        + "WHERE binding_id = ?", loss.toJson(), stop.toJson(), stopped.getBindingId());
        RuntimeBindingRecord onlyLoss = fixture.binding("loss-only", "local-process", true, "RELEASED");
        RuntimeResourceHandle lossHandle = fixture.handle(onlyLoss);
        fixture.execute("UPDATE ma_runtime_binding SET loss_evidence_json = ? WHERE binding_id = ?",
                fixture.evidence(onlyLoss, lossHandle, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST).toJson(),
                onlyLoss.getBindingId());

        assertEquals(List.of(0, 0, 2), fixture.complete(100, NO_REFERENCES));
        assertNotNull(fixture.bindings.findById("unproven"));
        assertNotNull(fixture.bindings.findById("loss-only"));
    }

    // 【補足】有効なリース付きの claim がある binding や、終了していない子（ACQUIRING 等の session、
    // PREPARED / DISPATCHING / EXECUTING 等の execution）を 1 つでも持つ binding は、その家族（子・兄弟の行）ごと保護される。
    // 兄弟の SETTLED 済み execution も消えないことを確認する。
    @Test
    void activeClaimsAndAnyNonterminalChildProtectTheirFamily() throws Exception {
        Fixture fixture = new Fixture();
        RuntimeBindingRecord operation = fixture.binding("operation", "legacy", false, "RELEASED");
        fixture.execute("UPDATE ma_runtime_binding SET operation_owner = ?, operation_lease_until = ?, "
                        + "operation_generation = 1 WHERE binding_id = ?",
                "owner", Timestamp.from(FUTURE), operation.getBindingId());
        RuntimeBindingRecord dispatch = fixture.binding("dispatch", "legacy", false, "RELEASED");
        fixture.session(dispatch, "leased-session", "RELEASED", OLD);
        fixture.execution(dispatch, "leased-session", "leased-result", "SETTLED", OLD);
        fixture.execute("UPDATE ma_tool_execution SET dispatch_owner = ?, dispatch_lease_until = ?, "
                        + "dispatch_generation = 1 WHERE execution_call_id = ?",
                "owner", Timestamp.from(FUTURE), "leased-result");
        for (String state : List.of("ACQUIRING", "READY", "RELEASING")) {
            RuntimeBindingRecord binding = fixture.binding("session-" + state, "legacy", false, "RELEASED");
            fixture.session(binding, state, state, OLD);
            fixture.execution(binding, state, "terminal-" + state, "SETTLED", OLD);
        }
        for (String state : List.of("PREPARED", "DISPATCHING", "EXECUTING", "CANCEL_REQUESTED", "UNKNOWN")) {
            RuntimeBindingRecord binding = fixture.binding("execution-" + state, "legacy", false, "RELEASED");
            fixture.session(binding, state, "RELEASED", OLD);
            fixture.execution(binding, state, state, state, OLD);
            fixture.execution(binding, state, "sibling-" + state, "SETTLED", OLD);
        }

        assertEquals(List.of(0, 0, 0), fixture.complete(100, NO_REFERENCES));
        assertEquals(10, fixture.count("ma_runtime_binding"));
        assertEquals(14, fixture.count("ma_tool_execution"));
    }

    // 【補足】運用者による復旧操作（WORKSPACE_OPERATOR_RECOVERY）の記録（ma_operation）が指す binding と、
    // 参照ガードが「参照あり」と答える binding（holder）は、子も含めて削除しないことを確認する。
    @Test
    void completedOperatorRecoveryAndEmbeddingBindingReferencesKeepAllChildren() throws Exception {
        Fixture fixture = new Fixture();
        RuntimeBindingRecord recovery = fixture.binding("recovery", "legacy", false, "RELEASED");
        RuntimeBindingRecord holder = fixture.binding("holder", "legacy", false, "RELEASED");
        for (RuntimeBindingRecord binding : List.of(recovery, holder)) {
            fixture.session(binding, binding.getBindingId(), "RELEASED", OLD);
            fixture.execution(binding, binding.getBindingId(), binding.getBindingId(), "SETTLED", OLD);
        }
        String operationId = UUID.randomUUID().toString();
        String tenant = recovery.getRequest().getScope().getTenantId();
        fixture.execute("INSERT INTO ma_operation (operation_ref, operation_id, scope_kind, scope_id, operation_kind, tenant_id,"
                + " target_kind, target_id, target_revision, state, phase, request_digest, request_json,"
                + " gmt_create, gmt_modified) VALUES (?, ?, 'TENANT', ?, 'WORKSPACE_OPERATOR_RECOVERY', ?, 'RUNTIME_BINDING',"
                + " ?, 1, 'COMPLETED', 'COMPLETED', ?, '{}', 1, 1)",
                ManagedIdentityRefs.tenantOperationRef("WORKSPACE_OPERATOR_RECOVERY", tenant, operationId), operationId, tenant,
                tenant, recovery.getBindingId(), "d".repeat(64));

        assertEquals(List.of(0, 0, 0), fixture.complete(100, guard(Set.of("holder"), Set.of())));
        assertEquals(2, fixture.count("ma_runtime_binding"));
        assertEquals(2, fixture.count("ma_tool_execution"));
    }

    // 【補足】保護された execution が先頭に 100 件並んでいても、カーソルが先へ進み 101 件目を削除できることを確認する
    // （保護行で走査が止まって永遠に進まない、という不具合の防止）。
    @Test
    void protectedFirstHundredExecutionsAdvanceToUnprotectedSibling() throws Exception {
        verifyProtectedProgress(new Fixture());
    }

    // 【補足】binding 版の同じ確認。保護された 100 件の後ろにある binding-100 が削除される。
    @Test
    void protectedFirstHundredBindingsAdvanceToNextEligibleBinding() throws Exception {
        Fixture fixture = new Fixture();
        Set<String> protectedBindings = new HashSet<>();
        for (int index = 0; index < 101; index++) {
            String id = "binding-" + String.format("%03d", index);
            fixture.binding(id, "legacy", false, "RELEASED");
            if (index < 100) {
                protectedBindings.add(id);
            }
        }
        assertEquals(List.of(0, 0, 1), fixture.complete(100, guard(protectedBindings, Set.of())));
        assertNull(fixture.bindings.findById("binding-100"));
        assertEquals(100, fixture.count("ma_runtime_binding"));
    }

    // 【補足】last_active_at が 1 秒未満の差しかない binding が並ぶ場合でも、予算 1 でカーソルが正しく前進することを確認する。
    @Test
    void protectedSubsecondBindingsAdvanceAcrossSingleRowBatches() throws Exception {
        verifySubsecondBindingProgress(new Fixture());
    }

    // 【補足】946684800250 は 2000-01-01T00:00:00.250Z の epoch ミリ秒。3 件中 2 件は同一時刻、最後だけ 0.5 秒後。
    // 先頭は保護、残りは削除可能。1 回の sweep ごとに 1 件走査し、カーソルの bindingId が順に進むこと、
    // 1 回目はスキップ（skipped=1）、2・3 回目は削除になることを確認する。
    // カーソルが (時刻, bindingId) の組で位置を表すため、同一時刻でも ID 順で取りこぼしなく進める。
    private static void verifySubsecondBindingProgress(Fixture fixture) throws Exception {
        List<String> ids = List.of("subsecond-01", "subsecond-02", "subsecond-03");
        for (String id : ids) {
            fixture.binding(id, "legacy", false, "RELEASED");
            fixture.execute("UPDATE ma_runtime_binding SET last_active_at = 946684800250 "
                    + "WHERE binding_id = ?", id);
        }
        fixture.execute("UPDATE ma_runtime_binding SET last_active_at = 946684800750 "
                + "WHERE binding_id = ?", ids.getLast());
        JdbcRuntimeRetention retention = fixture.retention(guard(Set.of(ids.getFirst()), Set.of()));
        JdbcRuntimeRetention.Cursor cursor = null;
        for (int index = 0; index < ids.size(); index++) {
            var result = retention.sweep(MAX_AGE, 1, cursor);
            assertEquals(1, result.bindingsScanned());
            assertEquals(0, result.childrenScanned());
            assertEquals(0, result.executionsDeleted());
            assertEquals(0, result.sessionsDeleted());
            assertEquals(index == 0 ? 1 : 0, result.skipped());
            assertEquals(index == 0 ? 0 : 1, result.bindingsDeleted());
            cursor = result.cursor();
            assertNotNull(cursor);
            assertEquals(ids.get(index), cursor.bindingId());
        }
        var end = retention.sweep(MAX_AGE, 1, cursor);
        assertNull(end.cursor());
        assertEquals(0, end.bindingsScanned());
        assertNotNull(fixture.bindings.findById(ids.getFirst()));
        assertNull(fixture.bindings.findById(ids.get(1)));
        assertNull(fixture.bindings.findById(ids.getLast()));
        assertEquals(List.of(0, 0, 1), fixture.complete(1, NO_REFERENCES));
    }

    // 【補足】ID を文字列順に並べ、先頭 100 件を保護、最後の 1 件だけ削除される。session と binding は
    // 保護された execution が残っているので削除されない（結果 [1, 0, 0]）。
    private static void verifyProtectedProgress(Fixture fixture) throws Exception {
        RuntimeBindingRecord binding = fixture.binding("large", "legacy", false, "RELEASED");
        fixture.session(binding, "session", "RELEASED", OLD);
        List<String> ids = new ArrayList<>();
        for (int index = 0; index < 101; index++) {
            String id = "execution-" + index;
            ids.add(id);
            fixture.execution(binding, "session", id, "SETTLED", OLD);
        }
        ids.sort(Comparator.naturalOrder());
        String deletable = ids.getLast();
        Set<String> protectedIds = new HashSet<>(ids.subList(0, 100));

        assertEquals(List.of(1, 0, 0), fixture.complete(100, guard(Set.of(), protectedIds)));
        assertNull(fixture.executions.findByExecutionCallId(deletable));
        for (String protectedId : protectedIds) {
            assertNotNull(fixture.executions.findByExecutionCallId(protectedId));
        }
        assertNotNull(fixture.sessions.findById(binding.getRequest().getScope(), "session"));
        assertNotNull(fixture.bindings.findById(binding.getBindingId()));
    }

    // 【補足】参照チェックが SQLException で失敗した場合のロールバック検証。
    @Test
    void failuresRollBackAlreadyDeletedSiblingsAndReferenceChecksShareTheTransaction() throws Exception {
        verifyRollback(new Fixture(), false);
    }

    // 【補足】Error 系（AssertionError など致命的な失敗）でもロールバックされることの検証。
    @Test
    void fatalReferenceErrorsAlsoRollBackTheCurrentBindingTransaction() throws Exception {
        verifyRollback(new Fixture(), true);
    }

    // 【補足】2 件目の execution の参照チェックで失敗を注入するガードを使う。
    //   - 参照チェックは削除と同じトランザクション（autoCommit=false の同一 Connection）で呼ばれることを assert で確認
    //   - 1 件目の execution は既に削除処理済みでも、失敗時はロールバックされ、全行が残る
    //   - SQLException は IllegalStateException に包まれて、Error はそのまま呼び出し元へ伝わる
    // 最後に通常のガードで掃除し直すと、全件（2, 1, 1）削除できる。
    private static void verifyRollback(Fixture fixture, boolean fatal) throws Exception {
        RuntimeBindingRecord binding = fixture.binding("rollback", "legacy", false, "RELEASED");
        fixture.session(binding, "session", "RELEASED", OLD);
        fixture.execution(binding, "session", "first", "SETTLED", OLD);
        fixture.execution(binding, "session", "second", "SETTLED", OLD);
        AtomicInteger calls = new AtomicInteger();
        JdbcRuntimeRetention.ReferenceGuard failing = new JdbcRuntimeRetention.ReferenceGuard() {
            private Connection bindingConnection;

            @Override
            public boolean bindingReferenced(Connection connection, RuntimeBindingRecord record) throws SQLException {
                assertFalse(connection.getAutoCommit());
                bindingConnection = connection;
                return false;
            }

            @Override
            public boolean executionReferenced(Connection connection, String executionCallId) throws SQLException {
                assertEquals(bindingConnection, connection);
                if (calls.incrementAndGet() == 2) {
                    if (fatal) {
                        throw new AssertionError("Injected fatal reference lookup failure");
                    }
                    throw new SQLException("Injected reference lookup failure");
                }
                return false;
            }
        };

        Class<? extends Throwable> expectedFailure = fatal ? AssertionError.class : IllegalStateException.class;
        assertThrows(expectedFailure,
                () -> fixture.retention(failing).sweep(MAX_AGE, 100, null));
        assertEquals(2, fixture.count("ma_tool_execution"));
        assertEquals(1, fixture.count("ma_runtime_session"));
        assertEquals(1, fixture.count("ma_runtime_binding"));
        assertEquals(List.of(2, 1, 1), fixture.complete(100, NO_REFERENCES));
    }

    // 【補足】2 つの掃除役を同時に走らせても、各行がちょうど 1 回だけ削除される（合計が [1, 1, 1]）ことを確認する。
    @Test
    void concurrentSweepersDeleteEachRecordOnce() throws Exception {
        verifyConcurrentSweepers(new Fixture());
    }

    // 【補足】CountDownLatch(1) をスタートの合図にして、2 スレッドの開始タイミングをそろえる。
    private static void verifyConcurrentSweepers(Fixture fixture) throws Exception {
        RuntimeBindingRecord binding = fixture.binding("concurrent", "legacy", false, "RELEASED");
        fixture.session(binding, "session", "RELEASED", OLD);
        fixture.execution(binding, "session", "execution", "SETTLED", OLD);
        CountDownLatch start = new CountDownLatch(1);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> {
                assertTrue(start.await(10, TimeUnit.SECONDS));
                return fixture.complete(1, NO_REFERENCES);
            });
            var second = executor.submit(() -> {
                assertTrue(start.await(10, TimeUnit.SECONDS));
                return fixture.complete(1, NO_REFERENCES);
            });
            start.countDown();
            List<Integer> left = first.get(20, TimeUnit.SECONDS);
            List<Integer> right = second.get(20, TimeUnit.SECONDS);
            assertEquals(List.of(1, 1, 1), List.of(left.get(0) + right.get(0),
                    left.get(1) + right.get(1), left.get(2) + right.get(2)));
        }
        assertEquals(0, fixture.count("ma_runtime_binding"));
    }

    // 【補足】与えられた DB（主に MySQL）で、上記の主要シナリオを 1 つの DB 上で順番に実行する入口。
    // JdbcRuntimeRetentionMySqlIT から呼ばれる。シナリオ間でデータが残るため、途中で complete() を呼んで
    // 前のシナリオの残りを片付けながら進めている。
    static void verifyOnDatabase(DataSource source) throws Exception {
        Fixture epoch = new Fixture(clockSource(source, Instant.parse("2001-06-01T00:00:00Z")));
        verifyPreEpochCutoff(epoch);
        assertEquals(List.of(1, 1, 1), epoch.complete(100, NO_REFERENCES));
        Fixture fixture = new Fixture(source);
        verifySubsecondBindingProgress(fixture);
        verifyProtectedProgress(fixture);
        assertEquals(List.of(100, 1, 1), fixture.complete(1, NO_REFERENCES));
        verifyRollback(fixture, false);
        verifyRollback(fixture, true);
        verifyConcurrentSweepers(fixture);
        verifyMissingHistory(fixture);
        RuntimeBindingRecord previous = fixture.binding("generation", "legacy", false, "RELEASED");
        fixture.complete(1, NO_REFERENCES);
        assertNull(fixture.bindings.findById(previous.getBindingId()));
        assertEquals(previous.getGeneration() + 1, fixture.bindings.findOrCreate(previous.getRequest()).getGeneration());
    }

    // 【補足】指定した ID の集合に含まれる binding / execution を「外部から参照されている」とみなす参照ガードを作る。
    // 本番ではチェックポイント等から参照されている行を消さないための仕組み。
    private static JdbcRuntimeRetention.ReferenceGuard guard(Set<String> bindings, Set<String> executions) {
        return new JdbcRuntimeRetention.ReferenceGuard() {
            @Override
            public boolean bindingReferenced(Connection connection, RuntimeBindingRecord binding) {
                return bindings.contains(binding.getBindingId());
            }

            @Override
            public boolean executionReferenced(Connection connection, String executionCallId) {
                return executions.contains(executionCallId);
            }
        };
    }

    // 【補足】DB 時計を固定するための DataSource プロキシ。
    // getConnection() で返る Connection もプロキシで包み、prepareStatement の SQL が
    // "SELECT UNIX_TIMESTAMP()," で始まる（= JdbcRepositorySupport.databaseNowPrecise() の時刻取得）ときだけ、
    // 固定値を返す "SELECT <epoch秒>, <マイクロ秒>" に書き換える。それ以外の呼び出しは本物にそのまま委譲する。
    // InvocationTargetException を剥がして元の例外を投げ直すのは、呼び出し側に本来の SQLException 等を見せるため。
    private static DataSource clockSource(DataSource source, Instant clock) {
        return (DataSource) Proxy.newProxyInstance(DataSource.class.getClassLoader(), new Class<?>[] {DataSource.class},
                (proxy, method, arguments) -> {
                    Object result;
                    try {
                        result = method.invoke(source, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                    if (!(result instanceof Connection connection)) {
                        return result;
                    }
                    return Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[] {Connection.class},
                            (connectionProxy, connectionMethod, connectionArguments) -> {
                                if ("prepareStatement".equals(connectionMethod.getName())
                                        && ((String) connectionArguments[0]).startsWith("SELECT UNIX_TIMESTAMP(),")) {
                                    connectionArguments[0] = "SELECT " + clock.getEpochSecond() + ", " + clock.getNano() / 1000;
                                }
                                try {
                                    return connectionMethod.invoke(connection, connectionArguments);
                                } catch (InvocationTargetException failure) {
                                    throw failure.getCause();
                                }
                            });
                });
    }

    // 【補足】テスト用のデータ準備ヘルパー。リポジトリ経由で行を作り、その後 SQL で状態や時刻を直接書き換えて
    // 「古い」「失敗した」などの状況を作る。
    private static final class Fixture {
        private final DataSource source;
        private final JdbcRuntimeBindingRepository bindings;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private String nextId;

        Fixture() {
            this(h2());
        }

        Fixture(DataSource dataSource) {
            source = dataSource;
            ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("key", new byte[32]),
                    () -> nextId);
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
        }

        private static DataSource h2() {
            JdbcDataSource dataSource = new JdbcDataSource();
            dataSource.setURL("jdbc:h2:mem:retention-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
            return dataSource;
        }

        // 【補足】指定 ID・provisioner 種別・状態の binding を作る。managed=true ならストレージ名を付ける。
        // nextId は binding ID 生成器（コンストラクタで渡した () -> nextId）の戻り値で、ID を固定するために使う。
        // 作成後に last_active_at を OLD にし、slot の active_binding_id を外して「終了済みの古い binding」にする。
        RuntimeBindingRecord binding(String id, String kind, boolean managed, String state) throws SQLException {
            RuntimeScope scope = new RuntimeScope("tenant-" + id, "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session");
            RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, "harness", kind,
                    managed ? "storage-" + id : null);
            nextId = id;
            RuntimeBindingRecord created = bindings.findOrCreate(request);
            nextId = id + "-next";
            execute("UPDATE ma_runtime_binding SET binding_state = ?, last_active_at = ? "
                            + "WHERE binding_id = ?", state, Timestamp.from(OLD), created.getBindingId());
            execute("UPDATE ma_runtime_slot SET active_binding_id = NULL WHERE request_id = ?",
                    JdbcRepositorySupport.requestKey(request));
            return bindings.findById(id);
        }

        void session(RuntimeBindingRecord binding, String id, String state, Instant activeAt) {
            RuntimeSessionRecord created = sessions.findOrCreate(new RuntimeSessionRecord(
                    new RuntimeSession("harness", id, "bootstrap", binding.getRequest().getScope()),
                    binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, activeAt));
            sessions.compareAndSet(created, created.withState(RuntimeSessionRecord.State.valueOf(state), activeAt));
        }

        // 【補足】PREPARED で作った execution を、SQL で指定状態に書き換える。SETTLED なら結果と完了時刻、
        // ABANDONED なら放棄時刻と喪失証跡 ID を設定し、状態に見合った一貫した行にする。
        void execution(RuntimeBindingRecord binding, String session, String id, String state, Instant completedAt)
                throws SQLException {
            executions.findOrCreate(ToolExecutionRecord.prepared(id, id + "-key", binding.getBindingId(),
                    binding.getGeneration(), "harness", session, "turn", "call", "digest",
                    Map.of("sessionId", session, "promptId", "turn", "callId", "call", "argsDigest", "digest")));
            execute("UPDATE ma_tool_execution SET execution_state = ?, is_cancel_requested = ?, execution_status = ?, "
                            + "result_json = ?, settled_at = ?, abandoned_at = ?, loss_evidence_id = ? "
                            + "WHERE execution_call_id = ?", state, "CANCEL_REQUESTED".equals(state),
                    "SETTLED".equals(state) ? "success" : null,
                    "SETTLED".equals(state) ? "{\"executionStatus\":\"success\"}" : null,
                    "SETTLED".equals(state) ? Timestamp.from(completedAt) : null,
                    "ABANDONED".equals(state) ? Timestamp.from(completedAt) : null,
                    "ABANDONED".equals(state) ? "loss" : null, id);
        }

        RuntimeResourceHandle handle(RuntimeBindingRecord binding) throws SQLException {
            RuntimeResourceHandle handle = new RuntimeResourceHandle(binding.getRequest().getProvisionerKind(),
                    1, Map.of("worker", binding.getBindingId()));
            execute("UPDATE ma_runtime_binding SET resource_handle_version = ?, resource_handle_json = ? "
                    + "WHERE binding_id = ?", handle.getVersion(), handle.toJson(), binding.getBindingId());
            return handle;
        }

        RuntimeRecoveryEvidence evidence(RuntimeBindingRecord binding, RuntimeResourceHandle handle,
                RuntimeRecoveryEvidence.Fact fact) {
            RuntimeProvisionSeed seed = binding.getProvisionSeed();
            return new RuntimeRecoveryEvidence(fact.name(), fact, "test", OLD, "original-host",
                    seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(),
                    seed.getLeaseId(), seed.getEpoch(), handle);
        }

        JdbcRuntimeRetention retention(JdbcRuntimeRetention.ReferenceGuard references) {
            return new JdbcRuntimeRetention(source, bindings, references);
        }

        // 【補足】カーソルが null（走査完了）になるまで sweep を繰り返し、削除件数を合計して返す。
        // 毎回、走査件数・削除件数が予算以内であることも確認する。1000 回で終わらなければ無限ループとみなして失敗させる。
        List<Integer> complete(int batchSize, JdbcRuntimeRetention.ReferenceGuard references) {
            JdbcRuntimeRetention retention = retention(references);
            JdbcRuntimeRetention.Cursor cursor = null;
            int executionsDeleted = 0;
            int sessionsDeleted = 0;
            int bindingsDeleted = 0;
            for (int tick = 0; tick < 1000; tick++) {
                var result = retention.sweep(MAX_AGE, batchSize, cursor);
                assertTrue(result.bindingsScanned() <= batchSize);
                assertTrue(result.childrenScanned() <= batchSize);
                int deleted = result.executionsDeleted() + result.sessionsDeleted() + result.bindingsDeleted();
                assertTrue(deleted <= batchSize, "Deletion budget exceeded");
                executionsDeleted += result.executionsDeleted();
                sessionsDeleted += result.sessionsDeleted();
                bindingsDeleted += result.bindingsDeleted();
                cursor = result.cursor();
                if (cursor == null) {
                    return List.of(executionsDeleted, sessionsDeleted, bindingsDeleted);
                }
            }
            throw new AssertionError("Sweep never completed a bounded traversal");
        }

        // 【補足】任意の UPDATE/INSERT を実行する。Timestamp は本番と同じ形式（epoch ミリ秒の BIGINT）で保存するため setInstant() を使う。
        void execute(String sql, Object... values) throws SQLException {
            try (Connection connection = source.getConnection();
                    PreparedStatement statement = connection.prepareStatement(sql)) {
                for (int index = 0; index < values.length; index++) {
                    if (values[index] instanceof Timestamp timestamp) {
                        JdbcRepositorySupport.setInstant(statement, index + 1, timestamp.toInstant());
                    } else {
                        statement.setObject(index + 1, values[index]);
                    }
                }
                statement.executeUpdate();
            }
        }

        int count(String table) throws SQLException {
            try (Connection connection = source.getConnection();
                    PreparedStatement statement = connection.prepareStatement("SELECT COUNT(*) FROM " + table);
                    var rows = statement.executeQuery()) {
                assertTrue(rows.next());
                return rows.getInt(1);
            }
        }
    }
}
