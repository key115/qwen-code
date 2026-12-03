package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcCsiFilesRetirementGuard;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 「非公開 CSI セッション（PrivateCsiSession）」に対するガード（防御）の単体テスト。
// 非公開 CSI セッションは、特定の CSI ボリュームに 1 対 1 で結び付いた managed セッションで、
//   - 元の（original）Runtime バインディングと、元のセッション ID（UUID）だけが使える
//   - セッションジャーナルの書き手（writer）権限も元の書き手だけが取得・更新できる
//   - 一般の API（公開ライフサイクル操作 CLOSE/DELETE、汎用読み出し、通常のセッション解放）からは触れない
// という制約を持つ。これらを JdbcCsiFilesRetirementGuard などのガードが DB 上で強制していることを確認する。
// 制約が破れると、別のバインディングや別セッションが同じディスク上の会話履歴を書き換えたり、
// 退役中に新しい仕事が入り込んだりする恐れがある。
// 【補足】主なテーブル: ma_session（managed セッション）、ma_session_head（ジャーナルの書き手リース）、
// ma_runtime_slot（要求キーごとの現役バインディング）、ma_runtime_binding、ma_runtime_session、ma_operation（退役ジャーナル）。
// 【補足】DB は H2 インメモリに Flyway で本番と同じマイグレーション（db/managed-schema）を適用して作る。
// このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
// 【注意: 実装との差異】retire() が使う beginRetirement は、現行 packages/managed-agent-server では
// sealForRetirement が常に例外を投げるため成立しない（CSI 退役は廃止済み）。
class WorkspaceCsiSessionGuardTest {
    private static final String TOKEN = "csi-original-writer-token-for-test";
    private JdbcTemplate jdbc;
    private TransactionTemplate transaction;
    private WorkspaceCsiRegistration registration;
    private WorkspaceCsiReservationStore reservations;
    private WorkspaceCsiReservationStore.Reservation reservation;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;
    private JdbcManagedSessionStore journal;
    private RuntimeProvisionRequest request;
    private String sessionId;
    private RuntimeBindingRecord binding;

    // 【補足】共通の前提を組み立てる:
    //   1. DB 作成と Flyway マイグレーション
    //   2. CSI 登録（リビジョン 7）、ワークスペース行とアクセス権（actor は OPERATOR）の挿入
    //   3. PrivateCsiFixture で非公開 CSI セッションを作成し、その session ID を取得
    //   4. managed エージェントストアから、そのセッション用のプロビジョニング要求（request）を取得
    //   5. バインディング/セッション/ツール実行のリポジトリとジャーナル（JdbcManagedSessionStore）を用意
    // この時点ではまだバインディングは作らない（各テストで ready() を呼ぶ）。
    @BeforeEach
    void setUp() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:csi-guard-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        transaction = new TransactionTemplate(manager);
        transaction.setTimeout(10);
        var json = new ObjectMapper();
        registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "ns", "pvc", "pvc-uid",
                "pv", "pv-uid", "disk.csi.example.com", "volume", "backend", "disk-serial", "/workspace", 7);
        reservations = new WorkspaceCsiReservationStore(jdbc, manager, json);
        reservations.register(registration);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES"
                + " ('tenant', 'workspace', 3, 'storage', 'CSI', ?, ?, 'ACTIVE')",
                CsiFilesRetirementProfile.CONFIG_REF, CsiFilesRetirementProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant', 'workspace', ?, 'OPERATOR')", ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
        var properties = new ManagedAgentProperties();
        properties.setAgentRevision("reviewed-agent/1");
        sessionId = com.alibaba.qwen.code.managedagent.persistence.PrivateCsiFixture.create(jdbc, manager, json, properties,
                new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request(registration, "actor", "create", null, null,
                        new WorkspaceSelection("workspace", "."))).sessionId();
        var managed = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        request = transaction.execute(status -> managed.requireCsiRequest(registration, sessionId));
        bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
    }

    // 【補足】公開 API のライフサイクル操作（CLOSE / DELETE の 2 パターンをパラメーター化テストで実行）は、
    // 非公開 CSI セッションに対して csi_managed_mutation_unavailable で拒否され、セッション行・操作行・
    // ジャーナルヘッド・物理所有のいずれも変わらないことを確認する。
    @ParameterizedTest
    @EnumSource(value = StoreModels.OperationKind.class, names = {"CLOSE", "DELETE"})
    void publicLifecycleCannotFenceAnOriginalPrivateCsiSession(StoreModels.OperationKind kind) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var managed = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session WHERE session_id = ?", sessionId);
        var ownership = reservations.inspect(registration);
        assertApiCode(() -> transaction.execute(status -> managed.beginWorkspaceLifecycle("tenant", sessionId,
                kind, "actor", "actor-digest", "public-lifecycle", "request-digest", true, 1)),
                "csi_managed_mutation_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session WHERE session_id = ?", sessionId))
                .usingRecursiveComparison().isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Integer.class)).isZero();
        assertThat(reservations.inspect(registration)).isEqualTo(ownership);
    }

    // 【補足】元のバインディングがまだ無い状態で書き手を取得しようとすると拒否され、
    // ジャーナルヘッドもバインディングも勝手に作られない。
    @Test
    void missingOriginalBindingRefusesWriterWithoutCreatingAnyNativeAuthority() {
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "csi_original_binding_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isZero();
    }

    // 【補足】書き手の取得: 1 回目は書き手世代 1、同じ要求の再実行は「再生（replayed）」として同じ結果。
    // ただしリースが期限切れになったヘッドを取り直す（乗っ取る）ことはできず、通常の封印（sealWriter）も
    // csi_finalize_required（CSI 専用の確定処理が必要）で拒否。いずれもヘッド行は不変。
    @Test
    void originalWriterCanReplayButNeverTakeOverAnExpiredOrSealedHead() {
        ready();
        var first = transaction.execute(status -> acquire());
        assertThat(first.writerGeneration()).isEqualTo(1);
        assertThat(transaction.execute(status -> acquire()).replayed()).isTrue();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 946684800000");
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head");
        assertApiCode(() -> transaction.execute(status -> acquire()), "csi_original_writer_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
        assertApiCode(() -> transaction.execute(status -> journal.sealWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.SealWriterRequest("workspace", "writer", 1))), "csi_finalize_required");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
    }

    // 【補足】退役開始（retire）後の挙動:
    //   - 新しい書き手取得、Runtime セッションの作成・READY 化は runtime_admission_closed で拒否
    //   - 元の書き手のリース更新は可能だが、期限は退役の清算期限（settlement_deadline_ms）以内に制限される
    //   - 清算期限を超える更新や、退役が FROZEN 段階に進んだ後の更新は csi_application_continuation_unavailable
    //   - 物理所有は DRAINING のまま
    @Test
    void settlingClosesNewAdmissionButBoundsOriginalWriterRenewal() {
        ready();
        var runtime = bindings.admitSession(sessions, candidate(sessionId));
        transaction.execute(status -> acquire());
        retire();
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "runtime_admission_closed");
        assertBrokerCode(() -> sessions.findOrCreate(candidate(sessionId)), "runtime_admission_closed");
        assertBrokerCode(() -> sessions.compareAndSet(runtime,
                runtime.withState(RuntimeSessionRecord.State.READY, Instant.now())), "runtime_admission_closed");
        assertThat(sessions.findById(request.getScope(), sessionId).getState())
                .isEqualTo(RuntimeSessionRecord.State.ACQUIRING);
        var renewed = transaction.execute(status -> journal.renewWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", 1, 60_000L)));
        assertThat(renewed.writerGeneration()).isEqualTo(1);
        assertThat(renewed.leaseUntil()).isLessThanOrEqualTo(jdbc.queryForObject(
                "SELECT settlement_deadline_ms FROM ma_operation WHERE operation_kind = 'CSI_RETIREMENT'", Long.class));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head");
        assertBrokerCode(() -> transaction.execute(status -> journal.renewWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", 1, 300_000L))),
                "csi_application_continuation_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
        jdbc.update("UPDATE ma_operation SET progress_stage = 'FROZEN', progress_version = 2 WHERE operation_kind = 'CSI_RETIREMENT'");
        assertBrokerCode(() -> transaction.execute(status -> journal.renewWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", 1, 60_000L))),
                "csi_application_continuation_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
        assertThat(reservations.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】Runtime セッションとして参加できるのは元のセッション ID のものだけ（ランダムな別 UUID は拒否）。
    // また通常のセッション解放（beginSessionRelease / completeSessionRelease / 直接 RELEASED へ変更）は
    // csi_finalize_required で拒否され、セッション行と予約は変わらない。
    @Test
    void onlyTheOriginalUuidSessionCanJoinAndOrdinaryReleaseCannotMutateIt() {
        ready();
        assertBrokerCode(() -> bindings.admitSession(sessions, candidate(UUID.randomUUID().toString())),
                "csi_original_binding_unavailable");
        assertBrokerCode(() -> sessions.findOrCreate(candidate(UUID.randomUUID().toString())),
                "csi_original_binding_unavailable");
        var runtime = bindings.admitSession(sessions, candidate(sessionId));
        var ready = sessions.compareAndSet(runtime, runtime.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session");
        assertBrokerCode(() -> bindings.beginSessionRelease(sessions, executions, ready), "csi_finalize_required");
        assertBrokerCode(() -> bindings.completeSessionRelease(sessions, ready), "csi_finalize_required");
        assertBrokerCode(() -> sessions.compareAndSet(ready,
                ready.withState(RuntimeSessionRecord.State.RELEASED, Instant.now())), "csi_finalize_required");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session")).isEqualTo(before);
        assertThat(reservations.inspect(registration)).isEqualTo(reservation);
    }

    // 【補足】セッションが固定（pin）している要求キー、スロットの現役バインディング、履歴の 3 つが一致しないと拒否し、
    // 代わりの新しい世代のバインディングも作らない:
    //   1. セッションの runtime_request_key を別値にすると拒否
    //   2. スロットの現役バインディングを空にすると拒否（バインディング数は 1 のまま）
    //   3. 元に戻せば、Runtime セッションが RELEASED でも lockManagedSession は元のバインディングを返す
    @Test
    void currentPinSlotAndHistoryMustAgreeAndNoReplacementGenerationIsCreated() {
        ready();
        bindings.admitSession(sessions, candidate(sessionId));
        String pin = request.requestKey();
        jdbc.update("UPDATE ma_session SET runtime_request_key = ?", "a".repeat(64));
        assertBrokerCode(() -> bindings.findOrCreate(request), "csi_original_binding_unavailable");
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "csi_original_binding_unavailable");
        jdbc.update("UPDATE ma_session SET runtime_request_key = ?", pin);
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = NULL");
        assertBrokerCode(() -> bindings.findOrCreate(request), "csi_original_binding_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isEqualTo(1);
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = ?", binding.getBindingId());
        jdbc.update("UPDATE ma_runtime_session SET session_state = 'RELEASED'");
        var original = transaction.execute(status -> jdbc.execute((ConnectionCallback<JdbcCsiFilesRetirementGuard.Original>)
                connection -> JdbcCsiFilesRetirementGuard.lockManagedSession(connection, "tenant", sessionId)));
        assertThat(original.bindingId()).isEqualTo(binding.getBindingId());
    }

    // 【補足】requireSessionAdmission（受け入れ済みセッションの再確認）は、既存の READY セッションを読むだけで
    // 行を変更しない。RELEASED や削除済みなら runtime_session_not_ready で拒否し、作り直しもしない。
    @Test
    void admissionRecheckReadsOnlyExistingReadySessionAndNeverRecreatesIt() {
        ready();
        var acquiring = bindings.admitSession(sessions, candidate(sessionId));
        var runtime = sessions.compareAndSet(acquiring,
                acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session");
        var checked = bindings.requireSessionAdmission(sessions, runtime);
        assertThat(checked.getRuntimeSessionId()).isEqualTo(runtime.getRuntimeSessionId());
        assertThat(checked.getBindingId()).isEqualTo(runtime.getBindingId());
        assertThat(checked.getRuntimeGeneration()).isEqualTo(runtime.getRuntimeGeneration());
        assertThat(checked.getState()).isEqualTo(RuntimeSessionRecord.State.READY);
        assertThat(checked.getVersion()).isEqualTo(runtime.getVersion());
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session")).isEqualTo(before);
        jdbc.update("UPDATE ma_runtime_session SET session_state = 'RELEASED'");
        assertBrokerCode(() -> bindings.requireSessionAdmission(sessions, runtime), "runtime_session_not_ready");
        assertThat(jdbc.queryForObject(
                                "SELECT session_state FROM ma_runtime_session", String.class)).isEqualTo("RELEASED");
        jdbc.update("DELETE FROM ma_runtime_session");
        assertBrokerCode(() -> bindings.requireSessionAdmission(sessions, runtime), "runtime_session_not_ready");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session", Integer.class)).isZero();
    }

    // 【補足】呼び出し側がキャッシュしていた READY セッションでも、退役開始後に再確認すると
    // runtime_admission_closed で拒否される（セッション行は不変）。
    @Test
    void cachedAdmissionRecheckRefusesRetirementWithoutChangingSession() {
        ready();
        var acquiring = bindings.admitSession(sessions, candidate(sessionId));
        var runtime = sessions.compareAndSet(acquiring,
                acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        retire();
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session");
        assertBrokerCode(() -> bindings.requireSessionAdmission(sessions, runtime), "runtime_admission_closed");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session")).isEqualTo(before);
    }

    // 【補足】別の Runtime セッション ID（foreign-session）の履歴が RELEASED で残っているだけでも、
    // 元のセッションの再受け入れは拒否する（1 つのバインディングに 2 つ目のセッションの痕跡があってはならない）。
    @Test
    void releasedSecondSessionHistoryStillBlocksAdmission() {
        ready();
        bindings.admitSession(sessions, candidate(sessionId));
        jdbc.update(
                "UPDATE ma_runtime_session SET runtime_session_id = 'foreign-session',"
                        + " session_state = 'RELEASED'");
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session");
        assertBrokerCode(() -> bindings.admitSession(sessions, candidate(sessionId)), "csi_original_binding_unavailable");
        assertBrokerCode(() -> sessions.findOrCreate(candidate(sessionId)), "csi_original_binding_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session")).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session", Integer.class)).isEqualTo(1);
    }

    // 【補足】元のバインディング行をコピーし、隔離キー（isolation_key）だけ別物にした RELEASED の第 2 世代を挿入すると、
    // 書き手更新もバインディング取得も拒否される。別の隔離キーに履歴を「隠して」ガードをすり抜けることを防ぐ。
    @Test
    void originalRequestHistoryCannotHideBehindAnotherIsolationKey() {
        ready();
        transaction.execute(status -> acquire());
        var second = new LinkedHashMap<>(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns() + " FROM ma_runtime_binding"));
        second.put("binding_id", UUID.randomUUID().toString());
        second.put("runtime_generation", 2L);
        second.put("binding_state", "RELEASED");
        second.put("isolation_key", "foreign-owned-isolation-key");
        second.remove("is_provision_seeded");
        jdbc.update(
                "INSERT INTO ma_runtime_binding ("
                        + String.join(",", second.keySet()) + ") VALUES ("
                + String.join(",", Collections.nCopies(second.size(), "?")) + ")", second.values().toArray());
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head");
        assertBrokerCode(() -> transaction.execute(status -> journal.renewWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", 1, 60_000L))),
                "csi_original_binding_unavailable");
        assertBrokerCode(() -> bindings.findOrCreate(request), "csi_original_binding_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isEqualTo(2);
        assertThat(reservations.inspect(registration)).isEqualTo(reservation);
    }

    // 【補足】旧プロファイル（hosted-workspace-files/1、要求キーの固定なし）のセッションでは、同じ隔離キーのスロットを
    // 要求キー順に調べて CSI かどうかを判別する。CSI のスロット（"f"×64）がソート順で 4 番目（先頭 2 件より後ろ）に
    // あっても見逃さず拒否することを確認する。CSI 側を消せば通常どおり書き手を取得できる。
    @Test
    void legacyDiscriminatorCannotMissCsiAfterTheFirstTwoSortedCandidates() {
        ready();
        jdbc.update("UPDATE ma_runtime_slot SET request_key = ?", "f".repeat(64));
        jdbc.update(
                "UPDATE ma_session SET tool_profile = 'hosted-workspace-files/1',"
                        + " runtime_request_key = NULL");
        for (String key : new String[] {"0".repeat(64), "1".repeat(64), "2".repeat(64)}) {
            jdbc.update(
                    "INSERT INTO ma_runtime_slot (request_key, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, isolation_key, provisioner_kind, storage_id,"
                        + " last_generation, active_binding_id) SELECT ?, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, ?, isolation_class, isolation_key,"
                        + " provisioner_kind, storage_id, 0, NULL FROM ma_runtime_slot WHERE"
                        + " request_key = ?", key,
                    "sha256:" + "0".repeat(64), "f".repeat(64));
        }
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "csi_original_binding_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Integer.class)).isZero();
        jdbc.update("DELETE FROM ma_runtime_binding");
        jdbc.update("DELETE FROM ma_runtime_slot WHERE request_key = ?", "f".repeat(64));
        assertThat(transaction.execute(status -> acquire()).writerGeneration()).isEqualTo(1);
    }

    // 【補足】バインディングが 1 件も無く、スロットにだけ CSI の印（provisioner 種別）が残っている状態でも、
    // ガードが働いて拒否する（セッション行の is_csi_guard が false でも、スロット側から CSI と判定する）。
    @Test
    void slotOnlyCsiMarkerWithoutAnyBindingStillTakesTheLockedFence() {
        ready();
        jdbc.update(
                "UPDATE ma_session SET tool_profile = 'hosted-workspace-files/1',"
                        + " runtime_request_key = NULL");
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = NULL");
        jdbc.update("DELETE FROM ma_runtime_binding");
        assertThat(jdbc.queryForObject("SELECT is_csi_guard FROM ma_session", Boolean.class)).isFalse();
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "csi_original_binding_unavailable");
    }

    // 【補足】通常（非 CSI）のレガシーセッションでも、3 番目のスロットが CSI バインディングを指すように改ざんされたら
    // 書き手更新を拒否する（先頭 2 件だけ見て判断しない）。元に戻せば更新できる。
    // X'74656e616e74' は文字列 "tenant" の 16 進表記（tenant_id はバイナリ列）。
    @Test
    void ordinarySlotReferencesCannotHideForeignCsiAfterTheFirstTwoCandidates() {
        ready();
        String legacyId = UUID.randomUUID().toString();
        for (int index = 0; index < 3; index++) {
            var scope = new RuntimeScope("tenant", "workspace", "3", "/workspace",
                    "sha256:" + Integer.toString(index).repeat(64), "session");
            bindings.findOrCreate(new RuntimeProvisionRequest(scope, legacyId));
        }
        var grant = transaction.execute(status -> journal.acquireWriter("tenant", legacyId, TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "legacy-writer", 60_000L)));
        assertThat(grant.writerGeneration()).isEqualTo(1);
        var third = jdbc.queryForList(
                                "SELECT request_key, active_binding_id FROM ma_runtime_slot WHERE"
                                    + " tenant_id = X'74656e616e74' AND isolation_key = ? ORDER BY"
                                    + " request_key", legacyId).get(2);
        jdbc.update(
                "UPDATE ma_runtime_slot SET active_binding_id = ? WHERE request_key = ?",
                binding.getBindingId(), third.get("request_key"));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head");
        assertBrokerCode(() -> transaction.execute(status -> journal.renewWriter("tenant", legacyId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "legacy-writer", 1, 60_000L))),
                "csi_original_binding_unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
        jdbc.update(
                "UPDATE ma_runtime_slot SET active_binding_id = ? WHERE request_key = ?",
                third.get("active_binding_id"), third.get("request_key"));
        assertThat(transaction.execute(status -> journal.renewWriter("tenant", legacyId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "legacy-writer", 1, 60_000L)))
                .writerGeneration()).isEqualTo(1);
    }

    // 【補足】CSI セッションの書き手操作は、呼び出し側トランザクションの接続が必須。トランザクション外で
    // renewWriter を呼ぶと IllegalStateException になり、ヘッド行は変わらない（ロックとガードを同一接続で行うため）。
    @Test
    void privateWriterCannotBorrowAnUnboundConnection() {
        ready();
        var grant = acquire();
        assertThat(grant.writerGeneration()).isEqualTo(1);
        assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head");
        assertThatThrownBy(() -> journal.renewWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", grant.writerGeneration(), 60_000L)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("CSI mutation requires its original transaction connection");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head")).isEqualTo(before);
    }

    // 【補足】プロファイルを旧形式に書き換えても旧方式の判定に落ちない（新プロファイル→旧へのすり替え防止）。
    // 旧プロファイルのまま要求キーの固定だけ外しても拒否される。
    @Test
    void newProfileCannotFallBackToLegacyAndLegacyCannotCarryItsPin() {
        ready();
        jdbc.update("UPDATE ma_session SET tool_profile = 'hosted-workspace-files/1'");
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "csi_original_binding_unavailable");
        jdbc.update("UPDATE ma_session SET runtime_request_key = NULL");
        assertBrokerCode(() -> transaction.execute(status -> acquire()), "csi_original_binding_unavailable");
    }

    // 【補足】汎用の読み出し（ToolPublicationRetentionStore.read）は、非公開 CSI セッションに対して拒否し、
    // 読み出しリース（ma_read_lease）やテナントガードを作らない。プロファイルを書き換えた後（要求キーの固定は残る）でも同様。
    @Test
    void genericReadRefusesOriginalPrivateSessionEvenAfterProfileChangesWithPinRetained() {
        var source = jdbc.getDataSource();
        var retention = new ToolPublicationRetentionStore(jdbc, new DataSourceTransactionManager(source));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session WHERE session_id = ?", sessionId);
        var retained = jdbc.queryForList("SELECT " + ManagedSchemaProjection.TENANT_GUARD.columns() + " FROM ma_tenant_guard");
        for (int index = 0; index < 2; index++) {
            assertApiCode(() -> retention.read("tenant", sessionId), "csi_managed_mutation_unavailable");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease", Integer.class)).isZero();
            assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.TENANT_GUARD.columns() + " FROM ma_tenant_guard")).isEqualTo(retained);
            assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session WHERE session_id = ?", sessionId))
                    .usingRecursiveComparison().isEqualTo(before);
            jdbc.update(
                    "UPDATE ma_session SET tool_profile = 'hosted-workspace-files/1' WHERE"
                            + " session_id = ?", sessionId);
            before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session WHERE session_id = ?", sessionId);
        }
    }

    // 【補足】元のセッションのジャーナル書き手（writer）をリース 60 秒で取得するヘルパー。
    private ManagedSessionStoreModels.WriterGrant acquire() {
        return journal.acquireWriter("tenant", sessionId, TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L));
    }

    // 【補足】元のバインディングに参加させる Runtime セッション候補（ACQUIRING）を作る。
    private RuntimeSessionRecord candidate(String runtimeId) {
        return new RuntimeSessionRecord(new RuntimeSession(sessionId, runtimeId, "bootstrap", request.getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    // 【補足】元のバインディングを作成 → 操作リース取得 → CSI 予約 → アテステーション（READY 化）まで進める。
    private void ready() {
        binding = bindings.findOrCreate(request);
        binding = bindings.claimOperation(binding.getBindingId(), "operator", Duration.ofSeconds(120));
        reservation = reservations.reserve(registration, bindings, binding, UUID.randomUUID().toString());
        var handle = new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("podUid", "fixture-original"));
        var seed = binding.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("https://original.example.invalid"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        binding = bindings.compareAndSet(binding, binding.withAttestation(lease, handle, Instant.now(), Instant.now()));
    }

    // 【補足】元のバインディングの CSI 退役を開始する（封印して DRAINING にする）。
    private void retire() {
        reservations.beginRetirement(registration, bindings, binding, reservation, UUID.randomUUID().toString());
    }

    // 【補足】Broker 層の例外（RuntimeBrokerException）と、API 層の例外（ManagedAgentException）でエラーコードを確認するヘルパー。
    private static void assertBrokerCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }

    private static void assertApiCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
