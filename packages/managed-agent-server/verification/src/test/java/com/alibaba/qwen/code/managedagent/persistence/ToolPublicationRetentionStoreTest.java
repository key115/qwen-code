package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ToolPublicationRetentionStore（ツール実行結果＝tool publication の「保持（retention）」管理）の単体テスト。
// ツール出力は 1 回のツール実行ごとに出力キャプチャ（ma_output_capture 行）と、その中身のリソース（ma_resource 行、
// DB インライン保存またはオブジェクトストレージ保存）を持つ。セッションが削除されると次の流れで片付けられる:
//   1. retire（廃止）: セッションに retired_at を記録し、キャプチャを PINNED → RETIRING にして、
//      ガベージコレクション操作（CAPTURE_GC / SESSION_RESOURCE_GC を ma_operation に）を登録する。
//   2. 猶予期間（deletion grace、既定 24 時間）が過ぎると ToolPublicationCollector が実体を削除し、
//      確保していた容量（held bytes / used bytes）をクォータに返す（→ COLLECTED）。
// 削除してはいけない条件は「ブロッカー（blocker）」として表される（例: reader_active = 読み取り中のリースがある、
// put_unresolved = PUT の結果が未確定、quarantined = 破損データとして隔離中、recovery_protected = 障害復旧で保護中）。
// このテストでは主に、読み取りリース（ma_read_lease）の有効性、PUT の再試行・照合、ブロッカー判定、
// writer（実行中プロセス）との直列化を検証する。
// サブクラス ToolPublicationCollectorTest がこのクラスを継承し、ここで定義したヘルパーと全テストを再利用する。
public class ToolPublicationRetentionStoreTest {
    // 【補足】サブクラスからも使う共通フィールド。tenant はテストごとにランダムな UUID、scope はテナント・ワークスペース・
    // セッションから作る公開スコープ参照（publicationScopeRef）、key はそれらを JSON にしたセッション識別キー。
    protected JdbcTemplate jdbc;
    protected DataSourceTransactionManager manager;
    protected TransactionTemplate tx;
    protected ToolPublicationRetentionStore retention;
    protected ObjectNode key;
    protected String tenant;
    protected String session;
    protected String scope;

    // 【補足】テストごとの H2 インメモリ DB（MySQL 互換モード）。MySQL 版の結合テストがあれば上書きされる。
    protected javax.sql.DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:retention-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        return source;
    }

    // 【補足】各テストの前に、スキーマ作成・トランザクション管理の準備をし、出力キャプチャ pub-1 を 1 行挿入する。
    // 3 種類の確保量（capture/producer/admission の held_bytes）が各 1000（計 3000）、使用量 capture_used_bytes = 123。
    // テストはこの「3000 確保・123 使用」が回収で 0 になるか、残るかを確認する。
    @BeforeEach
    void setup() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        tx = new TransactionTemplate(manager);
        retention = new ToolPublicationRetentionStore(jdbc, manager);
        tenant = UUID.randomUUID().toString();
        session = "session-1";
        scope = com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.publicationScopeRef(tenant, "workspace-1", session);
        key = new ObjectMapper().createObjectNode().put("tenantId", tenant)
                .put("workspaceId", "workspace-1").put("sessionId", session);
        jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                + " publication_id, execution_call_id, capture_id, binding_json, binding_digest, token_hash, state,"
                + " capture_bytes, producer_bytes, admission_bytes, producer_phase, is_write_evidence, is_accepted_complete,"
                + " capture_held_bytes, producer_held_bytes, admission_held_bytes, capture_used_bytes)"
                + " VALUES (?, ?, 'workspace-1', ?, 'pub-1', 'execution', 'capture-1', '{}', ?, ?, 'FENCED',"
                + " 1000, 1000, 1000, 'REFERENCED', TRUE, TRUE, 1000, 1000, 1000, 123)",
                scope, tenant, session, ManagedSchemaKeys.key("binding"), ManagedSchemaKeys.key("token"));
    }

    // 【補足】1 つのトランザクションでセッションの削除ロックを取り（lockDeletion）、廃止（retire）するヘルパー。
    // 本番のセッション削除完了処理と同じ順序でロックを取る。
    protected void retire() {
        tx.executeWithoutResult(status -> {
            ToolPublicationRetentionStore.lockDeletion(jdbc, tenant, session);
            ToolPublicationRetentionStore.retire(jdbc, tenant, session, "delete-1");
        });
    }

    // 【補足】回収候補を観察（observe）し、このテストのスコープの候補が持つブロッカー名を返すヘルパー（null なら削除可能）。
    protected String blocker() {
        return retention.observe(Duration.ZERO).stream().filter(candidate -> candidate.scope().equals(scope))
                .findFirst().orElseThrow().blocker();
    }

    // 【補足】稼働中のセッションの出力は候補にならず、廃止した時点から猶予期間（grace_period）が始まること、
    // 2 回目の retire でも retired_at が上書きされない（猶予期間が延びない）こと、廃止後は読み取りも
    // writer の取得もできないことを検証する。
    @Test
    void retainsActiveOutputAndStartsGraceOnlyAtPermanentRetirement() {
        assertThat(retention.observe(Duration.ZERO)).noneMatch(candidate -> scope.equals(candidate.scope()));
        try (var lease = retention.read(key)) {
            lease.check();
        }
        retire();
        long first = jdbc.queryForObject("SELECT retired_at FROM ma_session WHERE tenant_id = ? AND retired_at IS NOT NULL",
                Long.class, tenant);
        assertThat(retention.observe(Duration.ofHours(24))).filteredOn(candidate -> candidate.scope().equals(scope))
                .singleElement().extracting(ToolPublicationRetentionStore.Candidate::blocker).isEqualTo("grace_period");
        retire();
        assertThat(jdbc.queryForObject("SELECT retired_at FROM ma_session WHERE tenant_id = ? AND retired_at IS NOT NULL",
                Long.class, tenant)).isEqualTo(first);
        assertThatThrownBy(() -> retention.read(key)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        assertThatThrownBy(() -> tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session,
                "a".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L))))
                .isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】期限切れの読み取りリースは、別の新しいリースが作られても有効に戻らないこと、
    // 廃止後は既存のリースも無効になるが、リースが閉じられるまでは reader_active として回収を止めることを検証する。
    @Test
    void expiredOrRetiredLeaseCannotBeRevivedByAnotherLease() {
        try (var old = retention.read(key)) {
            jdbc.update("UPDATE ma_read_lease SET expires_at = 0 WHERE tenant_id = ?",
                    tenant);
            try (var replacement = retention.read(key)) {
                replacement.check();
                assertThatThrownBy(old::check).isInstanceOf(ManagedAgentException.class);
                retire();
                assertThatThrownBy(replacement::check).isInstanceOf(ManagedAgentException.class);
                assertThat(blocker()).isEqualTo("reader_active");
            }
        }
        assertThat(blocker()).isNull();
    }

    // 【補足】読み取りリースは作成時の retirement_generation（廃止の世代番号）を記録し、世代が変わったら無効になること、
    // セッション行（root）が消えた場合も無効になることを検証する。
    @Test
    void readLeasePinsTheObservedRetirementGenerationAndRequiresItsRoot() {
        try (var first = retention.read(key)) {
            jdbc.update("UPDATE ma_session SET retirement_generation = 7 WHERE tenant_id = ? AND session_id = ?", tenant, session);
            assertThatThrownBy(first::check).isInstanceOf(ManagedAgentException.class);
        }
        try (var next = retention.read(key)) {
            next.check();
            assertThat(jdbc.queryForObject("SELECT retirement_generation FROM ma_read_lease WHERE tenant_id = ?",
                    Long.class, tenant)).isEqualTo(7);
            jdbc.update("UPDATE ma_read_lease SET expires_at = ? WHERE tenant_id = ?",
                    ToolPublicationRetentionStore.now(jdbc) + 60_000, tenant);
            next.check();
            jdbc.update("DELETE FROM ma_session WHERE tenant_id = ? AND session_id = ?", tenant, session);
            assertThatThrownBy(next::check).isInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】ストレージからの読み込みの途中でリースが期限切れになったら、読んだバイトを返さずに例外にすることを検証する。
    // read() を Latch で止め、その間にリースを失効させてから再開させる。削除と読み取りが競合しても、
    // 削除済み扱いのデータを利用者に返さないための確認。
    @Test
    void pausedPhysicalReadStopsBeforeReturningBytesAfterLeaseExpiry() throws Exception {
        var entered = new CountDownLatch(1);
        var resume = new CountDownLatch(1);
        var objects = new MemoryObjects() {
            @Override public InputStream open(String objectKey) {
                return new ByteArrayInputStream(new byte[] {1, 2}) {
                    @Override public synchronized int read(byte[] target, int offset, int length) {
                        entered.countDown();
                        try {
                            assertThat(resume.await(10, TimeUnit.SECONDS)).isTrue();
                        } catch (InterruptedException error) {
                            throw new IllegalStateException(error);
                        }
                        return super.read(target, offset, length);
                    }
                };
            }
        };
        try (var input = retention.open(scope, "pub-1", "object", objects);
                var executor = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            var result = executor.submit(() -> input.read(new byte[2]));
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            jdbc.update("UPDATE ma_read_lease SET expires_at = 0 WHERE tenant_id = ?",
                    tenant);
            resume.countDown();
            assertThatThrownBy(() -> result.get(10, TimeUnit.SECONDS)).hasCauseInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】元のリクエストのリース（original::check をガードとして渡す）が期限切れなら、
    // open() はストレージを開く前に失敗すること（opens が 0）を検証する。
    @Test
    void aFreshMetadataLeaseCannotReviveTheOriginalRequest() {
        var opens = new java.util.concurrent.atomic.AtomicInteger();
        var objects = new MemoryObjects() {
            @Override public InputStream open(String objectKey) {
                opens.incrementAndGet();
                return new ByteArrayInputStream(new byte[] {1});
            }
        };
        try (var original = retention.read(key)) {
            jdbc.update("UPDATE ma_read_lease SET expires_at = 0 WHERE tenant_id = ?",
                    tenant);
            assertThatThrownBy(() -> retention.open(scope, "pub-1", "object", objects, original::check))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(opens).hasValue(0);
        }
    }

    // 【補足】PUT は成功したが応答が失われた（例外）場合、再試行ではストレージに既にあるデータと照合して完了とし、
    // もう一度 PUT しないことを検証する。廃止後の PUT は拒否され、確保量は残る。
    @Test
    void retryReconcilesTheOriginalPhysicalPutWithoutSendingAgain() {
        var puts = new java.util.concurrent.atomic.AtomicInteger();
        var objects = new MemoryObjects() {
            @Override public void putIfAbsent(String objectKey, byte[] bytes) {
                puts.incrementAndGet();
                super.putIfAbsent(objectKey, bytes);
                throw new IllegalStateException("response lost");
            }
        };
        assertThatThrownBy(() -> retention.put(key, scope, "pub-1", "exact-key", new byte[] {1}, objects))
                .isInstanceOf(IllegalStateException.class);
        retention.put(key, scope, "pub-1", "exact-key", new byte[] {1}, objects);
        assertThat(puts).hasValue(1);
        assertThat(jdbc.queryForList("SELECT state FROM ma_operation WHERE operation_kind = 'OBJECT_PUT' AND scope_kind = 'PUBLICATION' AND scope_id = ?",
                String.class, scope)).containsExactly("RETURNED");
        retire();
        assertThat(blocker()).isNull();
        assertThatThrownBy(() -> retention.put(key, scope, "pub-1", "exact-key", new byte[] {1}, objects))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(objects.bytes).containsKey("exact-key");
        assertThat(jdbc.queryForObject("SELECT capture_held_bytes FROM ma_output_capture WHERE scope_ref = ?",
                Long.class, scope)).isEqualTo(1000);
    }

    // 【補足】PUT 自体は成功したが、その完了を DB に記録する SQL が失敗した（IN_FLIGHT のまま）場合でも、
    // 再試行で読み戻して照合し、再 PUT せずに RETURNED にできることを検証する。操作 ID と世代番号は変わらない。
    @Test
    void successfulPutWithLostSqlReceiptReconcilesWithoutAnotherPhysicalWrite() {
        var failed = new java.util.concurrent.atomic.AtomicBoolean();
        var puts = new java.util.concurrent.atomic.AtomicInteger();
        var opens = new java.util.concurrent.atomic.AtomicInteger();
        var faultJdbc = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public int update(String sql, Object... arguments) {
                if (sql.startsWith("UPDATE ma_operation SET ")
                        && sql.contains("state = 'RETURNED', completed_at")
                        && failed.compareAndSet(false, true)) {
                    throw new org.springframework.dao.DataAccessResourceFailureException("lost SQL receipt");
                }
                return super.update(sql, arguments);
            }
        };
        var faultRetention = new ToolPublicationRetentionStore(faultJdbc, manager);
        var objects = new MemoryObjects() {
            @Override public void putIfAbsent(String objectKey, byte[] bytes) {
                puts.incrementAndGet();
                super.putIfAbsent(objectKey, bytes);
            }
            @Override public InputStream open(String objectKey) {
                opens.incrementAndGet();
                return super.open(objectKey);
            }
        };
        assertThatThrownBy(() -> faultRetention.put(key, scope, "pub-1", "exact-key", new byte[] {1, 2}, objects))
                .isInstanceOf(org.springframework.dao.DataAccessResourceFailureException.class);
        var identity = jdbc.queryForMap("SELECT operation_id, claim_generation FROM ma_operation WHERE operation_kind = 'OBJECT_PUT'");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'OBJECT_PUT'", String.class))
                .isEqualTo("IN_FLIGHT");
        retention.put(key, scope, "pub-1", "exact-key", new byte[] {1, 2}, objects);
        retention.put(key, scope, "pub-1", "exact-key", new byte[] {1, 2}, objects);
        assertThat(puts).hasValue(1);
        assertThat(opens).hasValue(1);
        assertThat(jdbc.queryForMap("SELECT operation_id, claim_generation FROM ma_operation WHERE operation_kind = 'OBJECT_PUT'"))
                .isEqualTo(identity);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'OBJECT_PUT'", String.class))
                .isEqualTo("RETURNED");
        retire();
        assertThat(blocker()).isNull();
    }

    // 【補足】PUT が実行中（Latch で停止中）にストレージ上のデータが空・欠け・不一致・余分の場合、
    // 再試行は tool_output_put_unresolved で失敗し、その間は put_unresolved ブロッカーで回収されないことを検証する。
    // 元の PUT が完了すればブロッカーは消える。
    @Test
    void inFlightWriteWithoutACompleteMatchingObjectRemainsProtected() throws Exception {
        var entered = new CountDownLatch(1);
        var resume = new CountDownLatch(1);
        var puts = new java.util.concurrent.atomic.AtomicInteger();
        var objects = new MemoryObjects() {
            @Override public void putIfAbsent(String objectKey, byte[] bytes) {
                puts.incrementAndGet();
                entered.countDown();
                try {
                    assertThat(resume.await(20, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    throw new IllegalStateException(error);
                }
                super.putIfAbsent(objectKey, bytes);
            }
        };
        try (var executor = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            var original = executor.submit(() -> retention.put(key, scope, "pub-1", "exact-key", new byte[] {1, 2}, objects));
            try {
                assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
                for (byte[] invalid : new byte[][] {new byte[0], new byte[] {1}, new byte[] {1, 3}, new byte[] {1, 2, 3}}) {
                    if (invalid.length != 0) {
                        objects.bytes.put("exact-key", invalid);
                    }
                    assertThatThrownBy(() -> retention.put(key, scope, "pub-1", "exact-key", new byte[] {1, 2}, objects))
                            .isInstanceOfSatisfying(ManagedAgentException.class,
                                    error -> assertThat(error.getCode()).isEqualTo("tool_output_put_unresolved"));
                }
                objects.bytes.remove("exact-key");
                retire();
                assertThat(blocker()).isEqualTo("put_unresolved");
                assertThat(puts).hasValue(1);
            } finally {
                resume.countDown();
            }
            original.get(10, TimeUnit.SECONDS);
        }
        assertThat(blocker()).isNull();
        assertThat(objects.bytes.get("exact-key")).containsExactly(1, 2);
        assertThat(puts).hasValue(1);
    }

    // 【補足】キャプチャ行のフラグに応じて、正しいブロッカー名が返ることを順に検証する:
    // 書き込み証跡なし（旧形式）→ legacy_write_evidence_missing、隔離中 → quarantined、
    // 受付未完了・FINISHING 中 → not_accepted_complete、セッションが復旧保護中 → recovery_protected。
    @Test
    void incompleteQuarantinedAndLegacyEvidenceRemainProtected() {
        retire();
        assertThat(blocker()).isNull();
        jdbc.update("UPDATE ma_output_capture SET is_write_evidence = FALSE WHERE scope_ref = ?", scope);
        assertThat(blocker()).isEqualTo("legacy_write_evidence_missing");
        jdbc.update("UPDATE ma_output_capture SET is_write_evidence = TRUE, is_quarantined = TRUE WHERE scope_ref = ?", scope);
        assertThat(blocker()).isEqualTo("quarantined");
        jdbc.update("UPDATE ma_output_capture SET is_quarantined = FALSE, is_accepted_complete = FALSE WHERE scope_ref = ?", scope);
        assertThat(blocker()).isEqualTo("not_accepted_complete");
        jdbc.update("UPDATE ma_output_capture SET is_accepted_complete = TRUE, producer_phase = 'FINISHING' WHERE scope_ref = ?", scope);
        assertThat(blocker()).isEqualTo("not_accepted_complete");
        jdbc.update("UPDATE ma_session SET is_recovery_protected = TRUE WHERE tenant_id = ?", tenant);
        assertThat(blocker()).isEqualTo("recovery_protected");
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {
        "READY", "BLOCKED_RESOURCE", "BLOCKED_WORKSPACE", "BLOCKED_EXECUTION"
    })
    // 【補足】セッションヘッドの recovery_status が READY 以外（BLOCKED_*）なら、廃止時に recovery_protected
    // ブロッカーが付き、確保量が保持されることを検証する（障害調査用にデータを残すため）。
    void retirementDerivesRecoveryProtectionFromThePrivateHead(String recovery) {
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session, "a".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        tx.executeWithoutResult(status -> sessions.sealWriter(tenant, session, "a".repeat(32),
                new ManagedSessionStoreModels.SealWriterRequest("workspace-1", "writer", 1)));
        jdbc.update("UPDATE ma_session_head SET recovery_status = ?"
                + " WHERE tenant_id = ? AND session_id = ?", recovery, tenant, session);
        retire();
        assertThat(blocker()).isEqualTo("READY".equals(recovery) ? null : "recovery_protected");
        assertThat(jdbc.queryForObject("SELECT capture_held_bytes FROM ma_output_capture WHERE scope_ref = ?",
                Long.class, scope)).isEqualTo(1000);
    }

    // 【補足】削除ロック中に writer 取得を並行実行すると、削除の完了を待ってから失敗すること
    // （ヘッド行がまだ無くても直列化される）を検証する。Latch でロック取得後に停止させて競合を作る。
    @Test
    void writerAcquisitionAndRetirementSerializeEvenWithoutAnExistingHead() throws Exception {
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var locked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var deletion = executor.submit(() -> tx.executeWithoutResult(status -> {
                ToolPublicationRetentionStore.lockDeletion(jdbc, tenant, session);
                locked.countDown();
                try {
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    throw new IllegalStateException(error);
                }
                ToolPublicationRetentionStore.retire(jdbc, tenant, session, "delete-1");
            }));
            assertThat(locked.await(10, TimeUnit.SECONDS)).isTrue();
            var acquisition = executor.submit(() -> tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session,
                    "a".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L))));
            release.countDown();
            deletion.get(10, TimeUnit.SECONDS);
            assertThatThrownBy(() -> acquisition.get(10, TimeUnit.SECONDS)).hasCauseInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】公開 API のセッション削除（DELETE 操作）と内部の廃止処理が、同じトランザクションで原子的にコミットされることを検証する:
    // 1. writer が動いている間は削除を完了できない（DELETING のまま）。
    // 2. writer を封印（seal）した後、古い世代の claim では完了できない。
    // 3. 完了処理の途中で例外を起こすとロールバックされ、GC 操作も retired_at も残らない。
    // 4. 再実行で DELETED になり、GC 操作が登録される。同じ冪等キーの再要求は同じ操作 ID を返す。
    @Test
    void publicDeleteAndPrivateRetirementCommitAtomicallyAfterWriterStops() {
        var props = new ManagedAgentProperties();
        var publicStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), java.time.Clock.systemUTC(), events -> {},
                org.mockito.Mockito.mock(JdbcManagedWorkspaceRegistry.class), props, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String original = session;
        session = tx.execute(status -> publicStore.insertSessionCommand(tenant, "CREATE_SESSION", "create", "digest",
                "qwen-code", null, null, java.util.List.of(), null).sessionId());
        key.put("sessionId", session);
        jdbc.update("UPDATE ma_output_capture SET session_id = ? WHERE tenant_id = ? AND session_id = ?",
                session, tenant, original);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session, "a".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        var operation = tx.execute(status -> publicStore.beginOperation(tenant, session, StoreModels.OperationKind.DELETE,
                "actor", "delete", "digest").operation());
        var claim = tx.execute(status -> publicStore.claimOperation(tenant, session, operation.operationId(),
                "worker", Duration.ofMinutes(1)).orElseThrow());
        assertThatThrownBy(() -> tx.execute(status -> publicStore.completeOperation(tenant, session, operation.operationId(),
                "worker", claim.claimGeneration(), false))).isInstanceOf(ManagedAgentException.class);
        assertThat(publicStore.requireSession(tenant, session).status()).isEqualTo("DELETING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL AND tenant_id = ?",
                Long.class, tenant)).isZero();
        tx.executeWithoutResult(status -> sessions.sealWriter(tenant, session, "a".repeat(32),
                new ManagedSessionStoreModels.SealWriterRequest("workspace-1", "writer", 1)));
        assertThat(tx.<Boolean>execute(status -> publicStore.completeOperation(tenant, session, operation.operationId(),
                "worker", claim.claimGeneration() - 1, false))).isFalse();
        assertThatThrownBy(() -> tx.executeWithoutResult(status -> {
            assertThat(publicStore.completeOperation(tenant, session, operation.operationId(),
                    "worker", claim.claimGeneration(), false)).isTrue();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind IN"
                    + " ('SESSION_RESOURCE_GC', 'CAPTURE_GC')", Long.class)).isEqualTo(2);
            throw new IllegalStateException("rollback public deletion");
        })).hasMessage("rollback public deletion");
        assertThat(publicStore.requireSession(tenant, session).status()).isEqualTo("DELETING");
        assertThat(jdbc.queryForObject("SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session)).isNull();
        assertThat(jdbc.queryForObject("SELECT retention_state FROM ma_output_capture WHERE scope_ref = ?",
                String.class, scope)).isEqualTo("PINNED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind IN"
                + " ('SESSION_RESOURCE_GC', 'CAPTURE_GC')", Long.class)).isZero();
        assertThat(tx.<Boolean>execute(status -> publicStore.completeOperation(tenant, session, operation.operationId(),
                "worker", claim.claimGeneration(), false))).isTrue();
        assertThat(props.getToolPublication().isGcEnabled()).isFalse();
        assertThat(jdbc.queryForList("SELECT operation_kind FROM ma_operation WHERE operation_kind IN"
                + " ('SESSION_RESOURCE_GC', 'CAPTURE_GC')", String.class))
                .containsExactlyInAnyOrder("SESSION_RESOURCE_GC", "CAPTURE_GC");
        assertThat(publicStore.requireSession(tenant, session).status()).isEqualTo("DELETED");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE tenant_id = ?",
                String.class, tenant)).isEqualTo("DELETED");
        assertThatThrownBy(() -> sessions.restore(tenant, "workspace-1", session, "a".repeat(32)))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(tx.<String>execute(status -> publicStore.beginOperation(tenant, session, StoreModels.OperationKind.DELETE,
                "actor", "delete", "digest").operation().operationId())).isEqualTo(operation.operationId());
    }

    // 【補足】生きている writer がいる間は廃止できないこと、既定設定では物理削除（GC）が無効で
    // 猶予期間が 24 時間であることを検証する（誤って本番データを消さない安全側の既定値）。
    @Test
    void liveWriterPreventsRetirementAndDefaultsDisablePhysicalDeletion() {
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session, "a".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        assertThatThrownBy(this::retire).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL AND tenant_id = ?",
                Long.class, tenant)).isZero();
        assertThat(new ManagedAgentProperties().getToolPublication().isGcEnabled()).isFalse();
        assertThat(new ManagedAgentProperties().getToolPublication().getDeletionGrace()).isEqualTo(Duration.ofHours(24));
    }

    // 【補足】廃止後に破損が分かって隔離（quarantine）されたリソースは QUARANTINED になり、回収されず保持されることを検証する。
    @Test
    void quarantineAfterRetirementKeepsKnownCorruptOutputHeld() {
        addCaptureObject(scope, "pub-1", session, "segment:stdout:0", "resource-1", "object-1", null, "VERIFIED");
        retire();
        retention.quarantineResource(scope, "resource-1", "object-1");
        assertThat(blocker()).isEqualTo("quarantined");
        assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE scope_ref = ?",
                String.class, scope)).isEqualTo("QUARANTINED");
        assertThat(jdbc.queryForObject("SELECT capture_held_bytes FROM ma_output_capture WHERE scope_ref = ?",
                Long.class, scope)).isEqualTo(1000);
    }

    // 【補足】候補の bytes が 3 種の使用量の合計（123+456+789=1368）になること、未完了の操作があれば operation_unresolved、
    // 未検証のオブジェクトがあれば object_unverified のブロッカーになることを検証する。
    @Test
    void candidateCountsAllUsedSlotsAndKeepsOperationAndObjectBlockers() {
        jdbc.update("UPDATE ma_output_capture SET producer_used_bytes = 456, admission_used_bytes = 789"
                + " WHERE scope_ref = ?", scope);
        retire();
        assertThat(retention.observe(Duration.ZERO)).singleElement()
                .extracting(ToolPublicationRetentionStore.Candidate::bytes).isEqualTo(1368L);
        addOperation(OperationKind.OUTPUT_UPLOAD, scope, "pub-1", session, "op-1", "PENDING");
        assertThat(blocker()).isEqualTo("operation_unresolved");
        jdbc.update("UPDATE ma_operation SET state = 'SUCCEEDED' WHERE operation_kind = 'OUTPUT_UPLOAD' AND scope_kind = 'PUBLICATION' AND scope_id = ?", scope);
        addCaptureObject(scope, "pub-1", session, "segment:stdout:0", "candidate", null, new byte[] {1}, "CANDIDATE");
        assertThat(blocker()).isEqualTo("object_unverified");
        jdbc.update("UPDATE ma_resource SET capture_state = 'VERIFIED' WHERE scope_ref = ?", scope);
        assertThat(blocker()).isNull();
    }

    // 【補足】廃止時に、そのセッションのリース中（LEASED）のツール結果投影（TOOL_RESULT_PROJECTION）操作だけが
    // SUPPRESSED（抑止）になり、READY のものや他のセッションの操作には影響しないことを検証する。
    @Test
    void retirementSuppressesOutstandingWorkOnlyInItsOwnResultScope() {
        for (String state : java.util.List.of("LEASED", "READY")) {
            addOperation(OperationKind.TOOL_RESULT_PROJECTION, session,
                    null, session, state, state);
        }
        addOperation(OperationKind.TOOL_RESULT_PROJECTION, "other",
                null, "other", "other", "LEASED");
        retire();
        var leased = jdbc.queryForMap("SELECT state, claim_until, failure_code FROM ma_operation"
                + " WHERE operation_kind = 'TOOL_RESULT_PROJECTION' AND operation_id = ?", "LEASED");
        assertThat(leased.get("state")).isEqualTo("SUPPRESSED");
        assertThat(leased.get("claim_until")).isNull();
        assertThat(leased.get("failure_code")).isEqualTo("session_retired");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'"
                + " AND operation_id = ?", String.class, "READY")).isEqualTo("READY");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'"
                + " AND operation_id = ?", String.class, "other")).isEqualTo("LEASED");
    }

    // 【補足】権限のないトークンでのリソース読み取りは、読み取りリースを作成する前に拒否されることを検証する
    // （INSERT INTO ma_read_lease の回数を数える JdbcTemplate で確認）。不正な要求で回収を止められないようにするため。
    @Test
    void unauthorizedPrivateResourceReadDoesNotAdmitALease() {
        var admissions = new java.util.concurrent.atomic.AtomicInteger();
        var observed = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public int update(String sql, Object... arguments) {
                if (sql.startsWith("INSERT INTO ma_read_lease")) {
                    admissions.incrementAndGet();
                }
                return super.update(sql, arguments);
            }
        };
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(observed);
        tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session, "a".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        assertThatThrownBy(() -> sessions.readResource(tenant, "workspace-1", session, "resource-1", "b".repeat(32)))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(admissions).hasValue(0);
    }

    // 【補足】リースの後片付け（DELETE）が失敗しても、本来の例外（ガードの例外やストリーム close の例外）が
    // そのまま投げられ、片付けの失敗は getSuppressed()（抑制された例外）として添付されることを検証する。
    // 後片付けの失敗で本当の原因が隠れないようにするため（try-with-resources と同じ考え方）。
    @Test
    void failedLeaseCleanupPreservesGuardAndStreamCloseFailures() throws Exception {
        var failing = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public int update(String sql, Object... arguments) {
                if (sql.startsWith("DELETE FROM ma_read_lease")) {
                    throw new org.springframework.dao.DataAccessResourceFailureException("cleanup failed");
                }
                return super.update(sql, arguments);
            }
        };
        var store = new ToolPublicationRetentionStore(failing, manager);
        var original = new IllegalArgumentException("original guard");
        assertThatThrownBy(() -> store.open(scope, "pub-1", "object", new MemoryObjects(), () -> { throw original; }))
                .isSameAs(original);
        assertThat(original.getSuppressed()).singleElement().extracting(Throwable::getMessage).isEqualTo("cleanup failed");
        var objects = new MemoryObjects() {
            @Override public InputStream open(String objectKey) {
                return new ByteArrayInputStream(new byte[] {1}) {
                    @Override public void close() throws java.io.IOException { throw new java.io.IOException("original close"); }
                };
            }
        };
        var input = store.open(scope, "pub-1", "object", objects);
        assertThatThrownBy(input::close).isInstanceOf(java.io.IOException.class).hasMessage("original close")
                .satisfies(error -> assertThat(error.getSuppressed()).singleElement().extracting(Throwable::getMessage).isEqualTo("cleanup failed"));
    }

    // 【補足】キャプチャに属するリソース行（ma_resource）を挿入するヘルパー。objectKey があればオブジェクトストレージ保存、
    // inline があれば DB インライン保存（MYSQL_INLINE）として登録する。captureState は VERIFIED / CANDIDATE / QUARANTINED。
    protected void addCaptureObject(String captureScope, String publication, String captureSession,
            String slot, String resourceId, String objectKey, byte[] inline, String captureState) {
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, state, scope_ref, publication_id, slot_key, capture_state, capture_object_key, inline_bytes, operation_id, gmt_create) VALUES (?, 'workspace-1', ?, ?, 'managed-tool-result-content', 1, ?, ?, ?, 'PUBLISHED', ?, ?, ?, ?, ?, ?, 'op', " + ManagedSchemaTime.SQL_NOW + ")",
                tenant, captureSession, resourceId,
                inline == null ? 1 : inline.length, ToolPublicationRetentionStore.hash(slot),
                inline == null ? "TOOL_PUBLICATION" : "MYSQL_INLINE", captureScope, publication, slot,
                captureState, objectKey, inline);
    }

    // 【補足】ma_operation に任意の種類・状態の操作行を挿入するヘルパー。operation_ref は種類・テナント・スコープ・対象・ID から作る一意キー。
    protected String addOperation(OperationKind kind, String opScope, String publication, String targetSession,
            String id, String state) {
        String target = publication == null ? id : publication;
        String scopeKind = kind == OperationKind.TOOL_RESULT_PROJECTION ? "SESSION" : "PUBLICATION";
        String operationRef = com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.operationRef(
                kind.name(), tenant, scopeKind, opScope, target, id);
        long time = ToolPublicationRetentionStore.now(jdbc);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                        + " tenant_id, workspace_id, session_id, publication_id, target_kind, target_id, request_digest,"
                        + " request_json, state, phase, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?, 'workspace-1', ?, ?,"
                        + " 'OUTPUT_CAPTURE', ?, ?, '{}', ?, 'TEST', ?, ?)",
                operationRef, scopeKind, opScope, kind.name(), id,
                tenant, targetSession, publication, target, "b".repeat(64), state, time, time);
        return operationRef;
    }

    // 【補足】テスト用のメモリ上のオブジェクトストア（ToolPublicationObjectStore の最小実装）。
    // 各テストは匿名サブクラスで putIfAbsent / open を上書きし、失敗や遅延を注入する。
    protected static class MemoryObjects implements ToolPublicationObjectStore {
        protected final Map<String, byte[]> bytes = new HashMap<>();
        @Override public void putIfAbsent(String key, byte[] value) { bytes.putIfAbsent(key, value.clone()); }
        @Override public InputStream open(String key) { return new ByteArrayInputStream(bytes.get(key)); }
        @Override public InputStream openRange(String key, long offset, long length, Runnable guard) {
            guard.run();
            byte[] value = bytes.get(key);
            if (value == null || offset < 0 || length < 0 || offset + length > value.length) {
                throw new IllegalArgumentException("Invalid object range");
            }
            return new ByteArrayInputStream(value, (int) offset, (int) length);
        }
        @Override public void validateConfiguration() {}
    }
}
