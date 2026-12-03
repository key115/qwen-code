package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceCsiReservationStore の「退役（retirement）」部分の単体テスト。
// 退役とは、CSI ボリュームを使っていた Runtime バインディングを止めてディスクを手放す一連の処理で、
// beginRetirement で次の 3 つを 1 トランザクションで行う:
//   1. ma_operation に退役の意図（intent、CSI_RETIREMENT ジャーナル）を記録
//      （リソースハンドル、リース ID、リースのダイジェストなど「何を止めるか」の固定情報）
//   2. バインディングを封印（DRAINING + ドレイン要求、操作リース解除、世代 +1）
//   3. 物理ディスクの所有状態を RESERVED → DRAINING（リビジョン 2）に進める（所有自体はまだ手放さない）
// 封印後は新しい仕事（セッション受け入れ・ツール実行の開始）を拒否しつつ、実行中の仕事の結果記録や
// セッション解放は続けられる。ここが崩れると、退役中のディスクを別 Runtime が使い始めたり、
// 実行中ツールの結果が失われたりする。
// 【補足】lockPublication は、ツール結果などを公開（publication）する前に、呼び出し側トランザクション内で
// バインディング・予約・退役意図をまとめてロックして読む API。
// 【補足】DB は H2 インメモリ（MySQL 互換）。このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
// 【注意: 実装との差異】現行 packages/managed-agent-server の JdbcRuntimeBindingRepository.sealForRetirement は
// 常に例外を投げる（CSI 退役は廃止済み）ため、beginRetirement を使うテストは現行コードでは成立しない。
class WorkspaceCsiRetirementStoreTest {
    private DriverManagerDataSource source;
    private JdbcTemplate jdbc;
    private JdbcRuntimeBindingRepository bindings;
    private WorkspaceCsiReservationStore store;
    private WorkspaceCsiRegistration registration;
    private RuntimeBindingRecord original;
    private WorkspaceCsiReservationStore.Reservation reservation;

    // 【補足】共通の前提: CSI 登録 → kubernetes-workspace バインディング作成（操作リース取得）→ 予約（RESERVED）。
    @BeforeEach
    void setUp() {
        source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        bindings = bindings(source);
        store = store(source);
        registration = WorkspaceCsiReservationStoreTest.registration("tenant", "storage", "backend", "handle", 1);
        store.register(registration);
        original = binding(registration);
        reservation = store.reserve(registration, bindings, original, UUID.randomUUID().toString());
    }

    // 【補足】lockPublication は退役前なら READY のバインディングと退役なし（null）を返し、退役開始後は
    // 退役意図と封印後のバインディング（version が意図の sealedBindingVersion と一致）を返す。
    // 物理所有は DRAINING、スロットの現役バインディングは元のまま（まだ解放していない）。
    @Test
    void publicationReadsOriginalReservedAndRetirementInTheCallerTransaction() {
        ready();
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        var ready = transaction.execute(status -> store.lockPublication(bindings, original));
        assertThat(ready.binding().getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(ready.retirement()).isNull();
        var intent = store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString());
        var draining = transaction.execute(status -> store.lockPublication(bindings, original));
        assertThat(draining.retirement()).isEqualTo(intent);
        assertThat(draining.binding().getVersion()).isEqualTo(intent.sealedBindingVersion());
        assertThat(store.inspect(registration).phase()).isEqualTo("DRAINING");
        assertThat(jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot", String.class))
                .isEqualTo(original.getBindingId());
    }

    // 【補足】requireRetainedIdentity（退役意図に保存した ID と現在のバインディングが同じか確認する）の検証:
    //   - キー順序が違う JSON（ORDER_MAP_ENTRIES_BY_KEYS の有無）や空白の違いは「同じ」として受理
    //     （ObjectMapper の設定差で表現が変わっても誤って拒否しないため）
    //   - 値の違い、重複キー、後続トークン、配列は拒否
    //   - リソースハンドル種別・Runtime インスタンス ID・リース ID・リースダイジェストの違いも拒否
    @Test
    void retainedIdentityAcceptsStrictlyEquivalentHandleRepresentationAcrossMappers() throws Exception {
        var value = new LinkedHashMap<String, Object>();
        value.put("zeta", 2);
        value.put("alpha", 1);
        var seed = original.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        original = bindings.compareAndSet(original, original.withAttestation(lease,
                new RuntimeResourceHandle("kubernetes-workspace", 3, value), Instant.now(), Instant.now()));
        var ordered = new WorkspaceCsiReservationStore(jdbc, new DataSourceTransactionManager(source),
                new ObjectMapper().enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS));
        var intent = ordered.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString());
        var sealed = bindings.findById(original.getBindingId());
        assertThat(intent.resourceHandleJson()).isEqualTo("{\"alpha\":1,\"zeta\":2}");
        assertThat(new ObjectMapper().writeValueAsString(sealed.getResourceHandle().getValue()))
                .isEqualTo("{\"zeta\":2,\"alpha\":1}");
        WorkspaceCsiReservationStore.requireRetainedIdentity(new ObjectMapper(), intent, registration, sealed);
        var json = new ObjectMapper();
        var representation = json.valueToTree(intent);
        ((com.fasterxml.jackson.databind.node.ObjectNode) representation).put("resourceHandleJson", " { \"zeta\" : 2, \"alpha\" : 1 } ");
        WorkspaceCsiReservationStore.requireRetainedIdentity(json,
                json.treeToValue(representation, WorkspaceCsiReservationStore.Retirement.class), registration, sealed);
        for (String invalid : new String[] {"{\"alpha\":1,\"zeta\":3}", "{\"alpha\":1,\"alpha\":1,\"zeta\":2}",
                "{\"alpha\":1,\"zeta\":2}{}", "[]"}) {
            var changed = (com.fasterxml.jackson.databind.node.ObjectNode) json.valueToTree(intent);
            changed.put("resourceHandleJson", invalid);
            var refused = json.treeToValue(changed, WorkspaceCsiReservationStore.Retirement.class);
            assertUnavailable(() -> WorkspaceCsiReservationStore.requireRetainedIdentity(json, refused, registration, sealed));
        }
        for (String field : new String[] {"resourceHandleKind", "runtimeInstanceId", "leaseId", "leaseDigest"}) {
            var changed = (com.fasterxml.jackson.databind.node.ObjectNode) json.valueToTree(intent);
            changed.put(field, "foreign");
            var refused = json.treeToValue(changed, WorkspaceCsiReservationStore.Retirement.class);
            assertUnavailable(() -> WorkspaceCsiReservationStore.requireRetainedIdentity(json, refused, registration, sealed));
        }
    }

    // 【補足】登録 JSON が壊れている、または封印済みなのに退役意図（ma_operation の行）が消えている場合、
    // lockPublication は拒否し、所有行・バインディング行を一切変更しない。
    @Test
    void publicationRefusesMissingIntentAndMalformedRegistrationWithoutMutation() {
        ready();
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        String encoded = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
        jdbc.update("UPDATE ma_storage SET registration_json = '{}' ");
        assertUnavailable(() -> transaction.execute(status -> store.lockPublication(bindings, original)));
        jdbc.update("UPDATE ma_storage SET registration_json = ?", encoded);
        store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString());
        jdbc.update("DELETE FROM ma_operation");
        var holder = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        var binding = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns() + " FROM ma_runtime_binding");
        assertUnavailable(() -> transaction.execute(status -> store.lockPublication(bindings, original)));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(holder);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns() + " FROM ma_runtime_binding")).isEqualTo(binding);
    }

    // 【補足】lockPublication はトランザクション外（自動コミット）での呼び出しや、ストアと別の DataSource を使う
    // リポジトリでの呼び出しを拒否する（同じ DB・同じトランザクションでロックしないと整合性が保証できないため）。
    @Test
    void publicationCannotUseUnboundOrDifferentDataSourceAuthority() {
        ready();
        assertUnavailable(() -> store.lockPublication(bindings, original));
        var other = dataSource();
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        assertUnavailable(() -> transaction.execute(status -> store.lockPublication(bindings(other), original)));
        assertThat(store.inspect(registration)).isEqualTo(reservation);
    }

    // 【補足】まだ READY になっていない（アテステーション前の）バインディングに対する公開は拒否する。
    @Test
    void publicationRefusesAParentWhichHasNotBecomeReady() {
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        assertUnavailable(() -> transaction.execute(status -> store.lockPublication(bindings, original)));
        assertThat(store.inspect(registration)).isEqualTo(reservation);
    }

    // 【補足】ツール実行の行ロック付き読み出し（findByExecutionCallIdForUpdate）の検証:
    //   - 自動コミットの接続では IllegalArgumentException
    //   - 呼び出し側トランザクション内なら、同じトランザクションでの未コミットの更新（キャンセル要求）が見える
    //   - rollback すればキャンセル要求は残らない
    // X'726561646572' は文字列 "reader" の 16 進表記（execution_call_id はバイナリ列で保存されている）。
    @Test
    void executionReaderSeesCallerUncommittedStateAndRejectsAutoCommit() throws Exception {
        ready();
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var acquiring = bindings.admitSession(sessions, session("session"));
        sessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var execution = prepare(sessions, executions, "reader");
        assertThat(executions.usesDataSource(source)).isTrue();
        assertThat(executions.usesDataSource(dataSource())).isFalse();
        try (var connection = source.getConnection()) {
            assertThatThrownBy(() -> executions.findByExecutionCallIdForUpdate(connection, "reader"))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        transaction.executeWithoutResult(status -> {
            jdbc.update("UPDATE ma_tool_execution SET is_cancel_requested = TRUE WHERE execution_call_id = X'726561646572'");
            var locked = jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<ToolExecutionRecord>) connection ->
                    executions.findByExecutionCallIdForUpdate(connection, "reader"));
            assertThat(locked.getExecutionCallId()).isEqualTo(execution.getExecutionCallId());
            assertThat(locked.isCancelRequested()).isTrue();
            status.setRollbackOnly();
        });
        assertThat(executions.findByExecutionCallId("reader").isCancelRequested()).isFalse();
    }

    // 【補足】Pod 作成前に回復ブロック（RECOVERY_BLOCKED）になったバインディングでも退役を開始できる:
    // DRAINING・ドレイン要求・操作所有者なし・世代/バージョン +1 に封印され、ハンドルやリースは無いので意図の該当欄は null。
    // 物理所有は DRAINING（リビジョン 2）だが、スロットと所有行はまだ元のバインディングを指す（所有を手放さない）。
    // 同じ操作 ID での再実行や、新しいストアからの inspectRetirement は同じ意図を返す（冪等・永続化）。
    @Test
    void preCreateBlockedHolderCommitsIntentAndSealWithoutReleasingOwnership() {
        original = bindings.compareAndSet(original, original.withState(
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
        String operation = UUID.randomUUID().toString();
        var intent = store.beginRetirement(registration, bindings, original, reservation, operation);
        var sealed = bindings.findById(original.getBindingId());
        assertThat(sealed.getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
        assertThat(sealed.isDrainRequested()).isTrue();
        assertThat(sealed.getOperationOwner()).isNull();
        assertThat(sealed.getOperationGeneration()).isEqualTo(original.getOperationGeneration() + 1);
        assertThat(sealed.getVersion()).isEqualTo(original.getVersion() + 1);
        assertThat(intent.resourceHandleJson()).isNull();
        assertThat(intent.leaseId()).isNull();
        assertThat(intent.reservation()).isEqualTo(reservation);
        assertThat(store.inspect(registration).phase()).isEqualTo("DRAINING");
        assertThat(store.inspect(registration).revision()).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot", String.class))
                .isEqualTo(original.getBindingId());
        assertThat(jdbc.queryForObject("SELECT binding_id FROM ma_storage_owner", String.class))
                .isEqualTo(original.getBindingId());
        var restored = store(source);
        assertThat(restored.beginRetirement(registration, bindings(source), original, reservation, operation)).isEqualTo(intent);
        assertThat(restored.inspectRetirement(registration, bindings(source), sealed)).isEqualTo(intent);
    }

    // 【補足】退役開始後に新しいコーディネーターが操作リースを取り直しても、状態の巻き戻し・解放、
    // ドレイン要求の取り消し、リソースハンドル/リースの差し替え、再アテステーションはできない。
    // 退役意図はそのまま読め、DB のバージョンも claimOperation による変化以外は動かない。
    @Test
    void freshCoordinatorCannotReopenReleaseOrReplacePinnedResources() {
        ready();
        var intent = store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString());
        var fresh = bindings.claimOperation(original.getBindingId(), "new-coordinator", Duration.ofMinutes(1));
        for (var state : new RuntimeBindingRecord.State[] {RuntimeBindingRecord.State.READY,
                RuntimeBindingRecord.State.PROVISIONING, RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                RuntimeBindingRecord.State.FAILED, RuntimeBindingRecord.State.RELEASED, RuntimeBindingRecord.State.LOST}) {
            assertThatThrownBy(() -> bindings.compareAndSet(fresh,
                    fresh.withState(state, fresh.getLease(), Instant.now()))).isInstanceOf(IllegalArgumentException.class);
        }
        assertThatThrownBy(() -> bindings.compareAndSet(fresh, fresh.withDrainRequested(false, Instant.now())))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> bindings.compareAndSet(fresh, fresh.withResourceHandle(
                new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("podUid", "replacement")), Instant.now())))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> bindings.compareAndSet(fresh, fresh.withState(RuntimeBindingRecord.State.DRAINING,
                new RuntimeLease("foreign", URI.create("http://127.0.0.1:9"), "foreign", "foreign", 1), Instant.now())))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> bindings.compareAndSet(fresh, fresh.withAttestation(
                fresh.getLease(), fresh.getResourceHandle(), Instant.now(), Instant.now())))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(store.inspectRetirement(registration, bindings, fresh)).isEqualTo(intent);
        assertThat(bindings.findById(original.getBindingId()).getVersion()).isEqualTo(fresh.getVersion());
    }

    // 【補足】封印後の仕事の扱い:
    //   - 封印前に実行許可された early は、結果を記録して SETTLED にできる（既存の仕事は完了させる）
    //   - 封印後に実行許可を求めた late、新規セッション、新規ツール実行は runtime_admission_closed で拒否
    //   - late にはキャンセル要求を出せ、既存セッションは RELEASING → RELEASED に進められる
    //   - その間も物理所有は DRAINING のまま
    @Test
    void sealedDispatchRefusesNewWorkAndPreservesOriginalResultAndSessionRelease() {
        ready();
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var acquiring = bindings.admitSession(sessions, session("session"));
        var session = sessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var early = prepare(sessions, executions, "early");
        var late = prepare(sessions, executions, "late");
        var earlyClaim = executions.claimDispatch(early.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
        var executing = bindings.authorizeDispatch(sessions, executions, earlyClaim, "dispatcher", earlyClaim.getDispatchGeneration());
        store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString());
        var lateClaim = executions.claimDispatch(late.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
        assertClosed(() -> bindings.authorizeDispatch(sessions, executions, lateClaim, "dispatcher", lateClaim.getDispatchGeneration()));
        assertThat(executions.findByExecutionCallId(late.getExecutionCallId()).getState()).isEqualTo(ToolExecutionRecord.State.DISPATCHING);
        assertClosed(() -> bindings.admitSession(sessions, session("new")));
        assertClosed(() -> prepare(sessions, executions, "new"));
        assertThat(bindings.admitExecution(sessions, executions, early).getExecutionCallId()).isEqualTo(early.getExecutionCallId());
        var settled = executions.compareAndSet(executing, executing.withResult(Map.of("executionStatus", "success"), 1, Instant.now()),
                "dispatcher", executing.getDispatchGeneration());
        assertThat(settled.getState()).isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(executions.requestCancel(lateClaim.getExecutionCallId(), lateClaim.getVersion()).isCancelRequested()).isTrue();
        var releasing = sessions.compareAndSet(session, session.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertThat(bindings.completeSessionRelease(sessions, releasing).getState()).isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(store.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】退役意図はリースを SHA-256 ダイジェスト（16 進 64 文字）で固定し、トークン自体は保存しない（秘密の漏えい防止）。
    // Runtime の接続先（runtime_endpoint）が変わったら、同じ退役意図は使えない。元に戻せば再び読める。
    @Test
    void changedLeaseEndpointCannotReuseTheOriginalRetirement() {
        ready();
        String operation = UUID.randomUUID().toString();
        var intent = store.beginRetirement(registration, bindings, original, reservation, operation);
        assertThat(intent.leaseDigest()).matches("[0-9a-f]{64}");
        assertThat(retirementIdentity())
                .doesNotContain(original.getLease().getToken());
        jdbc.update("UPDATE ma_runtime_binding SET runtime_endpoint = 'http://127.0.0.1:10'");
        assertUnavailable(() -> store.inspectRetirement(registration, bindings, original));
        assertUnavailable(() -> store.beginRetirement(registration, bindings, original, reservation, operation));
        jdbc.update("UPDATE ma_runtime_binding SET runtime_endpoint = ?", original.getLease().getEndpoint().toString());
        assertThat(store.inspectRetirement(registration, bindings, original)).isEqualTo(intent);
    }

    // 【補足】同じ操作 ID のジャーナル行が既にあって INSERT が一意制約違反になった場合、
    // バインディングの封印や物理所有の変更も含めてすべてロールバックされる（中途半端な状態を残さない）。
    @Test
    void duplicateJournalKeyRollsBackBindingAndPhysicalChanges() {
        String operation = UUID.randomUUID().toString();
        new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.CSI_RETIREMENT, operation,
                WorkspaceOperations.values("binding_id", "foreign", "runtime_generation", 1L, "state", "DRAINING", "identity_json", "{}"));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns() + " FROM ma_runtime_binding WHERE binding_id = ?", original.getBindingId());
        var physical = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThatThrownBy(() -> store.beginRetirement(registration, bindings, original, reservation, operation))
                .isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns() + " FROM ma_runtime_binding WHERE binding_id = ?", original.getBindingId())).isEqualTo(before);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(physical);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isEqualTo(1);
    }

    // 【補足】既に退役を開始した後で、別の操作 ID や古い予約情報（予約 ID が違う）で beginRetirement しても拒否され、
    // 元のジャーナルは変わらない。
    @Test
    void conflictingOperationOrRevisionCannotChangeTheOriginalJournal() {
        String operation = UUID.randomUUID().toString();
        var intent = store.beginRetirement(registration, bindings, original, reservation, operation);
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation");
        assertUnavailable(() -> store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString()));
        var stale = new WorkspaceCsiReservationStore.Reservation("RESERVED", 1, UUID.randomUUID().toString(),
                reservation.registrationKey(), reservation.registrationRevision(), reservation.bindingId(),
                reservation.runtimeGeneration(), reservation.provisionRequestId());
        assertUnavailable(() -> store.beginRetirement(registration, bindings, original, stale, operation));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation")).isEqualTo(before);
        assertThat(store.inspectRetirement(registration, bindings, original)).isEqualTo(intent);
    }

    // 【補足】退役中（DRAINING）の物理ディスクは、同じディスクの別名から予約しても workspace_csi_busy（再試行可能）。
    // 退役中は別テナントの新しい別名登録も拒否される。一方、無関係な別ディスクは普通に予約できる。
    @Test
    void sameVolumeAliasIsStillBusyWhileUnrelatedVolumeCanReserve() {
        var alias = WorkspaceCsiReservationStoreTest.registration("tenant", "alias", "backend", "handle", 1);
        store.register(alias);
        var contender = binding(alias);
        store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString());
        assertThatThrownBy(() -> store.reserve(alias, bindings, contender, UUID.randomUUID().toString()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_csi_busy");
                    assertThat(error.isRetryable()).isTrue();
                });
        var foreign = WorkspaceCsiReservationStoreTest.registration("other", "foreign-alias", "backend", "handle", 1);
        assertUnavailable(() -> store.register(foreign));
        var unrelated = WorkspaceCsiReservationStoreTest.registration("other", "another", "backend", "another-handle", 1);
        store.register(unrelated);
        assertThat(store.reserve(unrelated, bindings, binding(unrelated), UUID.randomUUID().toString()).phase()).isEqualTo("RESERVED");
        assertThat(store.inspect(registration).bindingId()).isEqualTo(original.getBindingId());
    }

    // 【補足】操作リースが期限切れ（2000-01-01 に設定）のバインディングでは退役を開始できず、
    // ドレイン要求・予約・ジャーナルのいずれも変化しない。
    @Test
    void lapsedOriginalClaimCannotSealOrCreateAnIntent() {
        jdbc.update("UPDATE ma_runtime_binding SET operation_lease_until = 946684800000");
        var expired = bindings.findById(original.getBindingId());
        assertUnavailable(() -> store.beginRetirement(registration, bindings, expired, reservation, UUID.randomUUID().toString()));
        assertThat(bindings.findById(original.getBindingId()).isDrainRequested()).isFalse();
        assertThat(store.inspect(registration)).isEqualTo(reservation);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isZero();
    }

    // 【補足】次の場合は退役を開始できず、部分的な意図も残らない:
    //   - リース更新前の古いスナップショット（original）を渡した
    //   - 呼び出し側の既存トランザクション（ambient transaction）の中で呼んだ
    //   - ストアと別の DataSource のリポジトリを渡した（URL が同じでも別インスタンスなら不可）
    @Test
    void staleOriginalAndAmbientTransactionsCannotLeavePartialIntents() {
        var renewed = bindings.renewOperation(original.getBindingId(), original.getOperationOwner(), original.getOperationGeneration(), Duration.ofMinutes(2));
        assertUnavailable(() -> store.beginRetirement(registration, bindings, original, reservation, UUID.randomUUID().toString()));
        var outer = new TransactionTemplate(new DataSourceTransactionManager(source));
        outer.executeWithoutResult(status -> {
            assertUnavailable(() -> store.beginRetirement(registration, bindings, renewed, reservation, UUID.randomUUID().toString()));
            assertUnavailable(() -> store.inspectRetirement(registration, bindings, renewed));
        });
        var foreignSource = new DriverManagerDataSource(source.getUrl(), "sa", "");
        assertUnavailable(() -> store.beginRetirement(registration, bindings(foreignSource), renewed, reservation, UUID.randomUUID().toString()));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isZero();
        assertThat(store.inspect(registration)).isEqualTo(reservation);
    }

    // 【補足】ジャーナルの identity_json が壊れている（空、後続トークン、余計なフィールド）と、参照も再試行も拒否する。
    // 元に戻しても、バインディングのドレイン要求が外されている（固定した前提が変わった）なら参照を拒否する。
    @Test
    void corruptJournalOrChangedPinsBlockInspectionAndRetry() {
        String operation = UUID.randomUUID().toString();
        store.beginRetirement(registration, bindings, original, reservation, operation);
        String encoded = retirementIdentity();
        for (String corrupt : new String[] {"{}", encoded + " {}", encoded.substring(0, encoded.length() - 1) + ",\"extra\":true}"}) {
            updateRetirementIdentity(corrupt);
            assertUnavailable(() -> store.inspectRetirement(registration, bindings, original));
            assertUnavailable(() -> store.beginRetirement(registration, bindings, original, reservation, operation));
        }
        updateRetirementIdentity(encoded);
        jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested = FALSE");
        assertUnavailable(() -> store.inspectRetirement(registration, bindings, original));
        assertThat(store.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】旧スキーマのテーブル（managed_workspace_execution_lease 等）にデータが残っている DB では、
    // 新スキーマの初期化（ManagedSchema.initialize）を拒否し、旧データは一切変更しない。新テーブルも作らない。
    // 旧方式の保持者を黙って無視して新方式を始めると、同じストレージを二重に使う恐れがあるため。
    @Test
    void freshBaselineRefusesLegacyHoldersWithoutChangingTheirEvidence() {
        var legacy = dataSource();
        var db = new ManagedSchemaJdbcTemplate(legacy);
        db.execute("CREATE TABLE managed_workspace_execution_lease (storage_key CHAR(64) PRIMARY KEY,"
                + " holder_key CHAR(64), binding_id VARCHAR(64), runtime_generation BIGINT, runtime_session_id VARCHAR(64))");
        db.execute("CREATE TABLE qwen_managed_session_extension_record (record_id VARCHAR(64) PRIMARY KEY, first_sequence BIGINT)");
        db.update("INSERT INTO managed_workspace_execution_lease VALUES (?, ?, 'original-binding', 9, 'original-session')",
                "1".repeat(64), "2".repeat(64));
        db.update("INSERT INTO qwen_managed_session_extension_record VALUES ('hook-1', 83)");
        var holder = db.queryForMap("SELECT * FROM managed_workspace_execution_lease");
        var hook = db.queryForMap("SELECT * FROM qwen_managed_session_extension_record");
        assertThatThrownBy(() -> ManagedSchema.initialize(legacy)).isInstanceOf(IllegalStateException.class);
        assertThat(db.queryForMap("SELECT * FROM managed_workspace_execution_lease")).isEqualTo(holder);
        assertThat(db.queryForMap("SELECT * FROM qwen_managed_session_extension_record")).isEqualTo(hook);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM information_schema.tables WHERE table_name = 'ma_runtime_slot'", Integer.class))
                .isZero();
    }

    // 【補足】以下 2 つは ma_operation の CSI_RETIREMENT 行の identity_json を読む/書き換えるテスト用ヘルパー。
    private String retirementIdentity() {
        String id = jdbc.queryForObject("SELECT operation_id FROM ma_operation WHERE operation_kind = 'CSI_RETIREMENT'", String.class);
        return (String) new WorkspaceOperations(jdbc, "tenant").find(WorkspaceOperations.Kind.CSI_RETIREMENT, id, false).get("identity_json");
    }

    private void updateRetirementIdentity(String identity) {
        String id = jdbc.queryForObject("SELECT operation_id FROM ma_operation WHERE operation_kind = 'CSI_RETIREMENT'", String.class);
        new TransactionTemplate(new DataSourceTransactionManager(source)).executeWithoutResult(ignored ->
                new WorkspaceOperations(jdbc, "tenant").update(WorkspaceOperations.Kind.CSI_RETIREMENT, id,
                        WorkspaceOperations.values("identity_json", identity)));
    }

    // 【補足】元のバインディングにリースとリソースハンドル（podUid）を記録し、READY 状態にする。
    private void ready() {
        var seed = original.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        original = bindings.compareAndSet(original, original.withAttestation(lease,
                new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("podUid", "fixture-original")), Instant.now(), Instant.now()));
    }

    private RuntimeSessionRecord session(String id) {
        return new RuntimeSessionRecord(new RuntimeSession("harness", id, "bootstrap", original.getRequest().getScope()),
                original.getBindingId(), original.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    // 【補足】ツール実行を「準備済み（prepared）」として受け入れるヘルパー（id は実行呼び出し ID 兼ツール呼び出し ID）。
    private ToolExecutionRecord prepare(JdbcRuntimeSessionRepository sessions, JdbcToolExecutionRepository executions, String id) {
        return bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(id, id + "-key",
                original.getBindingId(), original.getGeneration(), "harness", "session", "turn", id, "digest",
                Map.of("sessionId", "session", "promptId", "turn", "callId", id, "argsDigest", "digest")));
    }

    private RuntimeBindingRecord binding(WorkspaceCsiRegistration value) {
        var request = new RuntimeProvisionRequest(new RuntimeScope(value.tenantId(), UUID.randomUUID().toString(), "1",
                value.mountRoot(), "sha256:" + "a".repeat(64), "session"), UUID.randomUUID().toString(), "kubernetes-workspace", value.storageId());
        var created = bindings.findOrCreate(request);
        return bindings.claimOperation(created.getBindingId(), "coordinator", Duration.ofMinutes(5));
    }

    private static DriverManagerDataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:retire-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    private static JdbcRuntimeBindingRepository bindings(DriverManagerDataSource dataSource) {
        return new JdbcRuntimeBindingRepository(dataSource, new AesGcmSecretProtector("test-key", new byte[32]));
    }

    private static WorkspaceCsiReservationStore store(DriverManagerDataSource dataSource) {
        return new WorkspaceCsiReservationStore(new ManagedSchemaJdbcTemplate(dataSource), new DataSourceTransactionManager(dataSource), new ObjectMapper());
    }

    private static void assertUnavailable(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_csi_unavailable"));
    }

    private static void assertClosed(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("runtime_admission_closed"));
    }
}
