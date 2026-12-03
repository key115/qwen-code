package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceCsiReservationStore（persistence/ 配下。CSI ボリューム
// （Kubernetes の永続ディスク）をワークスペース用ストレージとして DB に登録し、どの Runtime バインディングが
// 使用中かを「予約（reservation）」として記録するストア）の単体テスト。DB は H2 インメモリ（MySQL 互換モード）。
// 【補足】主なテーブルと用語:
//   - ma_storage: ストレージ登録。(テナント, storageId) ごとの別名キー aliasKey で 1 行
//   - ma_storage_owner: 物理ディスク（physicalKey = バックエンド + ドライバー + volumeHandle のハッシュ）ごとの所有行。
//     別テナント/別 storageId の「別名（alias）」でも、同じ物理ディスクなら所有行は 1 つを共有する
//   - csi_phase: RELEASED（空き）/ RESERVED（予約中）など
// 同じ物理ディスクを 2 つの Runtime が同時にマウントするとデータ破損につながるため、
// 予約は物理キー単位で排他され、不整合を検出したら何も変更せずに workspace_csi_unavailable で拒否する。
// 【補足】dataSource() は protected で、WorkspaceCsiReservationMySqlIT がこのクラスを継承して実 MySQL に差し替え、
// 同じテストを MySQL でも流す（テンプレートメソッドパターン）。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
class WorkspaceCsiReservationStoreTest {
    private DriverManagerDataSource source;
    private JdbcTemplate jdbc;
    private WorkspaceCsiReservationStore store;
    private JdbcRuntimeBindingRepository bindings;

    // 【補足】テストごとに新しい DB を作り、スキーマ初期化・ストア・バインディングリポジトリを用意する。
    // AesGcmSecretProtector はバインディングの秘密情報（プロビジョニング用シード）を AES-GCM で暗号化して保存する部品
    // （テストではゼロ埋めの鍵を使用）。
    @BeforeEach
    void setUp() {
        source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = store(source);
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test-key", new byte[32]));
    }

    protected DriverManagerDataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:k2-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】登録の不変性と別名の共有:
    //   1. 同じ登録の再実行は何も変えない（gmt_modified すら更新しない＝冪等）
    //   2. 同じ別名キーで中身（handle やリビジョン）が違う登録は拒否、DB も不変
    //   3. 別テナント/別 storageId でも同じ物理ディスクなら aliasKey は別、physicalKey は同じで、所有行は 1 行だけ
    //   4. 登録直後の所有状態は RELEASED（未予約）
    @Test
    void registrationIsImmutableAndAliasesShareThePhysicalOwnershipRow() {
        var first = registration("tenant", "storage", "backend", "opaque-handle", 1);
        var alias = registration("other-tenant", "other-storage", "backend", "opaque-handle", 7);
        store.register(first);
        assertThat(jdbc.queryForObject("SELECT gmt_create FROM ma_storage", Long.class)).isPositive();
        assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_storage", Long.class)).isPositive();
        jdbc.update("UPDATE ma_storage SET gmt_modified = 1");
        Map<String, Object> original = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE.columns() + " FROM ma_storage");
        store(source).register(first);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE.columns() + " FROM ma_storage")).isEqualTo(original);
        assertUnavailable(() -> store.register(registration("tenant", "storage", "backend", "replacement", 1)));
        assertUnavailable(() -> store.register(registration("tenant", "storage", "backend", "opaque-handle", 2)));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE.columns() + " FROM ma_storage")).isEqualTo(original);
        store.register(alias);
        assertThat(alias.aliasKey()).isNotEqualTo(first.aliasKey());
        assertThat(alias.physicalKey()).isEqualTo(first.physicalKey());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(store(source).inspect(first).phase()).isEqualTo("RELEASED");
    }

    // 【補足】物理キーの計算は、区切り位置の違い（"a"+"bc" と "ab"+"c"）、大文字小文字、末尾空白を区別し、
    // 勝手に正規化しない（不透明な ID として扱う）。マルチバイト文字でも 64 文字（SHA-256 の 16 進）になる。
    // 孤立サロゲートを含む不正な文字列は拒否し、toString() にハンドルやバックエンド名を出さない（ログ漏えい防止）。
    @Test
    void keysHaveLengthBoundariesAndDoNotNormalizeOpaqueIdentities() {
        var first = registration("tenant", "storage", "a", "bc", 1);
        assertThat(first.physicalKey()).isNotEqualTo(registration("tenant", "storage", "ab", "c", 1).physicalKey());
        assertThat(first.physicalKey()).isNotEqualTo(registration("tenant", "storage", "a", "BC", 1).physicalKey());
        assertThat(first.physicalKey()).isNotEqualTo(registration("tenant", "storage", "a", "bc ", 1).physicalKey());
        assertThat(registration("tenant", "storage", "backend", "卷😀", 1).physicalKey()).hasSize(64);
        assertThatThrownBy(() -> registration("tenant", "storage", "backend", "bad\ud800", 1))
                .isInstanceOf(IllegalArgumentException.class).hasMessage("Invalid CSI workspace registration");
        assertThat(first.toString()).doesNotContain("bc", "backend");
    }

    // 【補足】先にストレージフェンス（requestStorageFence: 移行などで新規利用を止めるための仮の行）だけがある状態から
    // 本登録すると、gmt_create（作成時刻）は保ち、gmt_modified（更新時刻）だけ進む。2 回目の登録は何も変えない。
    @Test
    void completingAFenceOnlyRegistrationAdvancesModificationTimeButPreservesCreation() {
        var registration = registration("tenant", "storage", "backend", "opaque-handle", 1);
        bindings.requestStorageFence("tenant", "storage", "migration");
        long created = jdbc.queryForObject("SELECT gmt_create FROM ma_storage", Long.class);
        jdbc.update("UPDATE ma_storage SET gmt_modified = 1");
        store.register(registration);
        assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_storage", Long.class)).isGreaterThan(1);
        assertThat(jdbc.queryForObject("SELECT gmt_create FROM ma_storage", Long.class)).isEqualTo(created);
        jdbc.update("UPDATE ma_storage SET gmt_modified = 1");
        store.register(registration);
        assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_storage", Long.class)).isEqualTo(1);
    }

    // 【補足】DB 上の登録行が壊れていたら（リビジョン・物理キー・テナントの書き換え、JSON の欠損/後続トークン/
    // 余計なフィールド/先頭への改ざん）、inspect は拒否し、所有行（ma_storage_owner）は一切変更しない。
    @Test
    void corruptedRegistrationRefusesAdmissionWithoutMutatingOwnership() {
        var registration = registration("tenant", "storage", "backend", "sensitive-handle", 1);
        store.register(registration);
        Map<String, Object> original = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        for (String change : new String[] {"registration_revision = 2", "physical_key = 'wrong'",
                "tenant_id = 'wrong'", "registration_json = '{}'"}) {
            jdbc.update("UPDATE ma_storage SET " + change);
            assertUnavailable(() -> store.inspect(registration));
            assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(original);
            jdbc.update("DELETE FROM ma_storage");
            store.register(registration);
        }
        String encoded = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
        for (String corrupt : new String[] {encoded + " {}", encoded.substring(0, encoded.length() - 1) + ",\"extra\":true}",
                "{\"tenantId\":\"wrong\"," + encoded.substring(1)}) {
            jdbc.update("UPDATE ma_storage SET registration_json = ?", corrupt);
            assertUnavailable(() -> store.inspect(registration));
            assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(original);
        }
    }

    // 【補足】予約の基本動作:
    //   1. reserve で RESERVED・リビジョン 1 になり、バインディング ID とプロビジョニング要求 ID が記録される
    //   2. 同じ予約 ID での再実行は、新しいストアインスタンスからでも同じ結果を返す（冪等、DB に永続化されている）
    //   3. 同じ物理ディスクの別名から別バインディングで予約しようとすると workspace_csi_busy（再試行可能）で拒否、DB は不変
    @Test
    void committedReservationSurvivesNewStoreAndRejectsAnotherAlias() {
        var first = registration("tenant", "storage", "backend", "handle", 1);
        var alias = registration("other", "alias", "backend", "handle", 1);
        store.register(first);
        store.register(alias);
        var binding = binding(first, "workspace", "session");
        String reservationId = UUID.randomUUID().toString();
        var reserved = store.reserve(first, bindings, binding, reservationId);
        assertThat(reserved.phase()).isEqualTo("RESERVED");
        assertThat(reserved.revision()).isEqualTo(1);
        assertThat(reserved.bindingId()).isEqualTo(binding.getBindingId());
        assertThat(reserved.provisionRequestId()).isEqualTo(binding.getProvisionSeed().getProvisionRequestId());
        assertThat(store(source).reserve(first, bindings, binding, reservationId)).isEqualTo(reserved);
        var competing = binding(alias, "different-workspace", "different-session");
        var rows = jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThatThrownBy(() -> store.reserve(alias, bindings, competing, UUID.randomUUID().toString()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_csi_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(rows);
    }

    // 【補足】操作リースを更新（renewOperation）してバインディングの version が進んだ後でも、
    // 更新前のスナップショット（同じ操作の世代）で reserve を呼べ、既存の予約は変わらないことを確認する。
    @Test
    void sameOperationRenewalAdmitsTheEarlierSnapshotWithoutChangingTheReservation() {
        var registration = registration("tenant", "storage", "backend", "handle", 1);
        store.register(registration);
        var original = binding(registration, "workspace", "session");
        var renewed = bindings.renewOperation(original.getBindingId(), original.getOperationOwner(),
                original.getOperationGeneration(), Duration.ofMinutes(10));
        assertThat(renewed).isNotNull();
        assertThat(renewed.getVersion()).isGreaterThan(original.getVersion());
        assertThat(renewed.getOperationLeaseUntil()).isAfter(original.getOperationLeaseUntil());
        String reservationId = UUID.randomUUID().toString();
        var reserved = store.reserve(registration, bindings, original, reservationId);
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThat(store.reserve(registration, bindings, original, reservationId)).isEqualTo(reserved);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(before);
    }

    // 【補足】DB 上のバインディングが、呼び出し側が持つスナップショットから変化していたら（操作の所有者・世代・
    // リース期限・Runtime 世代・ワークスペース世代・要求 ID・ドレイン要求・状態）、古い情報での reserve は拒否し、
    // 物理予約を変更も失効もさせない。各変更の後は snapshot から元の値に戻して次のパターンを試す。
    @Test
    void staleOperationAndDrainCannotModifyOrExpireThePhysicalReservation() {
        var registration = registration("tenant", "storage", "backend", "handle", 1);
        store.register(registration);
        var original = binding(registration, "workspace", "session");
        String reservationId = UUID.randomUUID().toString();
        var reserved = store.reserve(registration, bindings, original, reservationId);
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        for (String change : new String[] {"operation_owner = 'another'",
                "operation_generation = operation_generation + 1", "operation_lease_until = 946684800000",
                "runtime_generation = runtime_generation + 1", "workspace_generation = '2'",
                "provision_request_id = 'changed'", "is_drain_requested = TRUE", "binding_state = 'READY'"}) {
            var snapshot = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns() + " FROM ma_runtime_binding WHERE binding_id = ?", original.getBindingId());
            jdbc.update("UPDATE ma_runtime_binding SET " + change + " WHERE binding_id = ?", original.getBindingId());
            assertUnavailable(() -> store.reserve(registration, bindings, original, reservationId));
            assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(before);
            for (String field : new String[] {"record_version", "operation_owner", "operation_generation",
                    "operation_lease_until", "runtime_generation", "workspace_generation", "provision_request_id",
                    "is_drain_requested", "binding_state"}) {
                jdbc.update("UPDATE ma_runtime_binding SET " + field + " = ? WHERE binding_id = ?",
                        snapshot.get(field), original.getBindingId());
            }
        }
        assertThat(store.inspect(registration)).isEqualTo(reserved);
    }

    // 【補足】同じ物理ディスクの 2 つの別名に対し、別々の DB 接続（別スレッド）から同時に reserve する競合テスト。
    // CyclicBarrier で 2 スレッドの開始をそろえ、成功がちょうど 1 件・RESERVED 行も 1 件であることを確認する
    // （DB のロックで直列化されていることの検証）。
    @Test
    void separateConnectionsSerializeAliasContenders() throws Exception {
        var first = registration("tenant", "storage", "backend", "handle", 1);
        var alias = registration("other", "alias", "backend", "handle", 1);
        store.register(first);
        store.register(alias);
        var firstBinding = binding(first, "workspace", "first-session");
        var secondBinding = binding(alias, "workspace", "second-session");
        var secondSource = new DriverManagerDataSource(source.getUrl(), source.getUsername(), source.getPassword());
        var barrier = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var one = executor.submit(() -> contend(store, bindings, first, firstBinding, barrier));
            var two = executor.submit(() -> contend(store(secondSource), new JdbcRuntimeBindingRepository(secondSource,
                    new AesGcmSecretProtector("test-key", new byte[32])), alias, secondBinding, barrier));
            assertThat(one.get(10, TimeUnit.SECONDS) + two.get(10, TimeUnit.SECONDS)).isEqualTo(1);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner"
                + " WHERE csi_phase = 'RESERVED'", Integer.class)).isEqualTo(1);
    }

    // 【補足】ローカルプロセス（local-process）のバインディングが、保持者（holder）なしのまま、
    // 同じ storageId が後から CSI として登録された場合でも、正しく退役できることを確認する:
    //   1. ローカルセッションを作る（この時点で所有行は 0 件）→ その storageId を CSI 登録、別の CSI 別名で予約
    //   2. 回復証拠 JOURNAL_LOST（ジャーナル消失）だけでは releaseLost できない
    //   3. WRITERS_STOPPED（書き手停止）の証拠も揃えると recoverLost → LOST、releaseLost、finishLostRecovery → RELEASED
    //   4. その間、CSI の所有行・登録行は一切変わらない
    //   5. CSI 登録済みの storageId に対して、ローカルで claim しようとすると workspace_unavailable
    @Test
    void lostLocalBindingWithoutAHolderCanRetireAfterItsAliasIsRegisteredAsCsi() {
        var registration = registration("tenant", "storage", "backend", "handle", 1);
        var context = new ContextBinding("tenant", "workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var local = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, new DataSourceTransactionManager(source)));
        var session = localSession(context);
        var original = bindings.findById(session.getBindingId());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Long.class)).isZero();
        store.register(registration);
        var other = registration("other", "other-storage", "backend", "handle", 1);
        store.register(other);
        var csiBinding = binding(other, "other-workspace", "other-session");
        store.reserve(other, bindings, csiBinding, UUID.randomUUID().toString());
        var registrationRows = jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE.columns() + " FROM ma_storage ORDER BY alias_key");
        var csiOwner = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThat(csiOwner.get("csi_phase")).isEqualTo("RESERVED");
        var seed = original.getProvisionSeed();
        var loss = new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                "registered-process-exit", Instant.now(), "host", seed.getProvisionRequestId(),
                seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(), seed.getLeaseId(),
                seed.getEpoch(), original.getResourceHandle());
        var stop = new RuntimeRecoveryEvidence(UUID.randomUUID().toString(),
                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                "registered-process-exit", Instant.now(), "host", seed.getProvisionRequestId(),
                seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(), seed.getLeaseId(),
                seed.getEpoch(), original.getResourceHandle());
        var lost = bindings.compareAndSet(original, original.withRecoveryEvidence(loss, null, Instant.now()));
        assertThat(lost).isNotNull();
        assertThatThrownBy(() -> local.releaseLost(lost)).isInstanceOf(RuntimeBrokerException.class);
        var stopped = bindings.compareAndSet(lost, lost.withRecoveryEvidence(loss, stop, Instant.now()));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var drained = bindings.recoverLost(sessions, executions, stopped);
        assertThat(drained.getState()).isEqualTo(RuntimeBindingRecord.State.LOST);
        local.releaseLost(drained);
        var released = bindings.finishLostRecovery(sessions, executions, drained);
        assertThat(released.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(bindings.findById(original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(csiOwner);
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE.columns() + " FROM ma_storage ORDER BY alias_key"))
                .isEqualTo(registrationRows);
        assertThatThrownBy(() -> local.claim(context, session)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> local.isHeld(context, session)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(csiOwner);
    }

    // 【補足】ローカル保持（LOCAL ストレージ）と CSI 登録は相互に排他:
    //   - ローカルで保持中、または解放後でも LOCAL として登録済みの storageId は CSI として登録できない
    //   - CSI 登録済みの別名をローカルで claim することもできない
    // いずれの場合も、どちらの所有行も変更されない。
    @Test
    void localHolderAndCsiRegistrationExcludeEachOtherWithoutChangingEitherOwner() {
        var registration = registration("tenant", "storage", "backend", "handle", 1);
        var context = new ContextBinding("tenant", "workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var local = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, new DataSourceTransactionManager(source)));
        WorkspaceTestStorage.register(jdbc, context.getTenantId(), context.getStorageId());
        var session = localSession(context);
        local.claim(context, session);
        var original = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertUnavailable(() -> store.register(registration));
        local.assertHeld(context, session);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(original);
        local.release(context, session);
        assertUnavailable(() -> store.register(registration));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE storage_kind = 'CSI'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE storage_kind = 'LOCAL'", Integer.class)).isEqualTo(1);

        var csi = registration("other", "alias", "backend", "handle", 1);
        store.register(csi);
        var otherContext = new ContextBinding("other", "workspace", 1, "alias", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var otherSession = localSession(otherContext);
        var before = jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThatThrownBy(() -> local.claim(otherContext, otherSession))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> local.isHeld(otherContext, otherSession)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(before);
    }

    // 【補足】予約には、DB に保存された正しいプロビジョニングシード（暗号化済み）と CSI 種別が必要:
    //   - トークンだけ違う偽造シード、provisioner 種別が local-process のバインディングは拒否
    //   - DB の暗号文（provision_seed_ciphertext）や鍵 ID が欠落・破損・別物でも拒否（所有行は不変）
    //   - 元に戻せば予約できる
    @Test
    void reservationRequiresTheCompleteAuthoritativeSeedAndCsiKind() {
        var registration = registration("tenant", "storage", "backend", "handle", 1);
        store.register(registration);
        var original = binding(registration, "workspace", "session");
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        var seed = original.getProvisionSeed();
        var forged = new RuntimeProvisionSeed(seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), "different-token");
        var fake = new RuntimeBindingRecord(original.getBindingId(), original.getRequest(), forged,
                original.getGeneration(), original.getState(), null, false, original.getOperationOwner(),
                original.getOperationLeaseUntil(), original.getOperationGeneration(), original.getVersion(),
                null, original.getLastActiveAt());
        assertUnavailable(() -> store.reserve(registration, bindings, fake, UUID.randomUUID().toString()));
        var localRequest = new RuntimeProvisionRequest(original.getRequest().getScope(), "session",
                "local-process", registration.storageId());
        var wrongKind = new RuntimeBindingRecord(original.getBindingId(), localRequest, seed,
                original.getGeneration(), original.getState(), null, false, original.getOperationOwner(),
                original.getOperationLeaseUntil(), original.getOperationGeneration(), original.getVersion(),
                null, original.getLastActiveAt());
        assertUnavailable(() -> store.reserve(registration, bindings, wrongKind, UUID.randomUUID().toString()));
        var snapshot = jdbc.queryForMap("SELECT provision_seed_ciphertext, credential_key_id FROM ma_runtime_binding");
        for (String change : new String[] {"provision_seed_ciphertext = NULL", "credential_key_id = NULL",
                "provision_seed_ciphertext = 'corrupt'", "credential_key_id = 'different'"}) {
            jdbc.update("UPDATE ma_runtime_binding SET " + change);
            assertUnavailable(() -> store.reserve(registration, bindings, original, UUID.randomUUID().toString()));
            assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(before);
            jdbc.update("UPDATE ma_runtime_binding SET provision_seed_ciphertext = ?, credential_key_id = ?",
                    snapshot.get("provision_seed_ciphertext"), snapshot.get("credential_key_id"));
        }
        assertThat(store.reserve(registration, bindings, original, UUID.randomUUID().toString()).phase()).isEqualTo("RESERVED");
    }

    // 【補足】登録やローカル claim は、自前でトランザクションを開始・ロック順序を管理するため、
    // 呼び出し側のトランザクション内（TransactionTemplate の中）で呼ばれたら拒否する。
    // 外側のトランザクションに巻き込まれると、ロック順序やコミットのタイミングが保証できなくなるため。
    @Test
    void aliasRegistrationAndLocalClaimRefuseAnExistingTransaction() {
        var registration = registration("tenant", "storage", "backend", "handle", 1);
        var context = new ContextBinding("tenant", "workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = localSession(context);
        var local = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, new DataSourceTransactionManager(source)));
        var outer = new TransactionTemplate(new DataSourceTransactionManager(source));
        outer.executeWithoutResult(status -> {
            assertUnavailable(() -> store.register(registration));
            assertThatThrownBy(() -> local.claim(context, session))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        store.register(registration);
        assertThat(store.inspect(registration).phase()).isEqualTo("RELEASED");
    }

    // 【補足】local-process 種別のバインディングを READY まで進め、セッションを受け入れ（admitSession）たレコードを返すヘルパー。
    private RuntimeSessionRecord localSession(ContextBinding context) {
        var scope = new RuntimeScope(context.getTenantId(), context.getWorkspaceId(), "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        String sessionId = UUID.randomUUID().toString();
        var request = new RuntimeProvisionRequest(scope, sessionId, "local-process", context.getStorageId());
        var created = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(created.getBindingId(), "test", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var ready = bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle("local-process", 2, Map.of("provider", "local-process")), Instant.now(), Instant.now()));
        return bindings.admitSession(new JdbcRuntimeSessionRepository(source),
                new RuntimeSessionRecord(new RuntimeSession(sessionId, UUID.randomUUID().toString(), "bootstrap", scope),
                        ready.getBindingId(), ready.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
    }

    // 【補足】競合テスト用: バリアで相手スレッドと足並みをそろえてから reserve し、成功なら 1、busy で負けたら 0 を返す。
    private static int contend(WorkspaceCsiReservationStore store, JdbcRuntimeBindingRepository bindings,
            WorkspaceCsiRegistration registration,
            RuntimeBindingRecord binding, CyclicBarrier barrier) throws Exception {
        barrier.await(5, TimeUnit.SECONDS);
        try {
            store.reserve(registration, bindings, binding, UUID.randomUUID().toString());
            return 1;
        } catch (RuntimeBrokerException error) {
            assertThat(error.getCode()).isEqualTo("workspace_csi_busy");
            return 0;
        }
    }

    // 【補足】登録に対応する kubernetes-workspace 種別のバインディングを作り、操作リースを取得した状態で返す。
    private RuntimeBindingRecord binding(WorkspaceCsiRegistration registration, String workspace, String session) {
        var request = new RuntimeProvisionRequest(new RuntimeScope(registration.tenantId(), workspace, "1",
                registration.mountRoot(), "sha256:" + "a".repeat(64), "session"), session,
                "kubernetes-workspace", registration.storageId());
        var created = bindings.findOrCreate(request);
        return bindings.claimOperation(created.getBindingId(), "coordinator", Duration.ofMinutes(5));
    }

    // 【補足】テスト用の CSI 登録を作る（他のテストクラスからも使われる package-private ヘルパー）。
    // backend（バックエンドドメイン）と handle（volumeHandle）が物理キーを決める主な要素。
    static WorkspaceCsiRegistration registration(String tenant, String storage, String backend, String handle, long revision) {
        return new WorkspaceCsiRegistration(tenant, storage, "cluster", "workspace-test", "claim", "pvc-uid",
                "volume", "pv-uid", "diskplugin.csi.alibabacloud.com", handle, backend, "serial", "/workspace", revision);
    }

    private static WorkspaceCsiReservationStore store(DriverManagerDataSource source) {
        return new WorkspaceCsiReservationStore(new ManagedSchemaJdbcTemplate(source),
                new DataSourceTransactionManager(source), new ObjectMapper());
    }

    // 【補足】workspace_csi_unavailable で拒否され、エラーメッセージにハンドル・バックエンド・シリアル等の
    // 機微な識別子が含まれないことを確認する。
    private static void assertUnavailable(Runnable operation) {
        assertThatThrownBy(operation::run).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getCode()).isEqualTo("workspace_csi_unavailable");
            assertThat(error.getMessage()).doesNotContain("handle", "backend", "serial");
        });
    }
}
