package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: CSI 専用（プライベート）セッションのオーナーが、MySQL に直接保存されたリソース本文
// （MYSQL_INLINE）を読み出す「ネイティブ読み取り」JdbcManagedSessionStore.readOwnerResource() の安全性を確認するテスト。
// 【補足】読み取りの流れ（テストから読み取れる範囲）:
// 1. 短いトランザクションで権限・状態を確認し、受領記録（ma_request_receipt, state=OPEN）と
//    読み取りリース（ma_read_lease）を作る（admission）。
// 2. トランザクションの外で本文を取得（fetch）する。
// 3. 別の短いトランザクションで結果を検証し、受領記録を RETURNED（結果確定）にしてリースを消す。
//    途中で失敗し結果が不明なら UNKNOWN / OPEN のまま証跡を残す。
// テストでは FaultSource（JDBC の Connection/Statement/ResultSet を動的プロキシで包む DataSource）で
// fetch の瞬間に割り込み処理（onFetch）を差し込んだり、close 時の障害を注入したりする。
// StoreLockTrace は発行された SQL とトランザクションを記録し、ロック順序（ルート→ヘッド）を検証する補助クラス。
class ManagedSessionNativeReadTest {
    private static final String TOKEN = "csi-original-writer-token-for-test";
    private static final byte[] BYTES = "original resource".getBytes(StandardCharsets.UTF_8);
    private FaultSource source;
    private StoreLockTrace trace;
    private JdbcTemplate jdbc;
    private TransactionTemplate transactions;
    private JdbcManagedSessionStore store;
    private String session;
    private RuntimeBindingRecord binding;
    private JdbcRuntimeBindingRepository bindings;
    private WorkspaceCsiReservationStore reservations;
    private WorkspaceCsiReservationStore.Reservation reservation;
    private WorkspaceCsiRegistration registration;

    // 【補足】準備手順: H2 に Flyway で管理スキーマを作成 → CSI ストレージを登録 → CSI ランタイム要求を作成 →
    // binding を作って claim → ストレージを予約 → attestation で稼働状態にする → 書き込み権（writer）を取得 →
    // 検証日時が 2000-01-01 のリソース本文を 1 件挿入する（検証日時が更新されたかを後で判定するため古い値にしている）。
    @BeforeEach
    void setUp() {
        var raw = new DriverManagerDataSource("jdbc:h2:mem:native-read-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        Flyway.configure().dataSource(raw).locations("classpath:db/managed-schema").load().migrate();
        source = new FaultSource(raw);
        trace = new StoreLockTrace(source);
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(trace);
        var manager = new DataSourceTransactionManager(trace);
        transactions = new TransactionTemplate(manager);
        reservations = new WorkspaceCsiReservationStore(jdbc, manager, new ObjectMapper());
        registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "ns", "pvc", "pvc-uid",
                "pv", "pv-uid", "disk.csi.example.com", "volume", "backend", "disk-serial", "/workspace", 7);
        reservations.register(registration);
        var request = WorkspaceCsiRuntimeConstructionFixture.create(trace, registration);
        session = request.getIsolationKey();
        bindings = new JdbcRuntimeBindingRepository(trace, new AesGcmSecretProtector("test", new byte[32]));
        binding = bindings.findOrCreate(request);
        binding = bindings.claimOperation(binding.getBindingId(), "operator", Duration.ofSeconds(120));
        reservation = reservations.reserve(registration, bindings, binding, UUID.randomUUID().toString());
        var seed = binding.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("https://original.example.invalid"), // 【補足】接続されないダミー URL
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        binding = bindings.compareAndSet(binding, binding.withAttestation(lease,
                new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("podUid", "fixture-original")),
                Instant.now(), Instant.now()));
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        transactions.execute(status -> store.acquireWriter("tenant", session, TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 300_000L)));
        jdbc.update(
                "INSERT INTO ma_resource (resource_key, session_scope_key, tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create, last_verified_at) VALUES (?, ?, 'tenant', 'workspace', ?, 'resource', 'managed-session-context', 1, ?, ?, 'MYSQL_INLINE', ?, 'fixture', 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ", 946684800000)",
                ManagedSessionStore.resourceKey(
                        ManagedSessionStore.sessionScopeKey("tenant", session), "resource"),
                ManagedSessionStore.sessionScopeKey("tenant", session), session, BYTES.length,
                ToolPublicationContract.sha256(BYTES), BYTES);
    }

    // 【補足】障害注入を解除してから H2 を SHUTDOWN し、インメモリ DB を破棄する。
    @AfterEach
    void closeOwnedDatabase() {
        source.onFetch = () -> {};
        source.closeFailure = "";
        jdbc.execute("SHUTDOWN");
    }

    // 【補足】検証内容: CSI セッションの書き込みリース更新（renewWriter）と、拒否されるコミット（未アクティベートのため
    // csi_original_activation_unavailable）が、どちらも 1 つのトランザクション内でルート行→ヘッド行の順に各 1 回だけロックすること。
    @Test
    void csiRenewAndRejectedCommitReuseOnlyTheirOwnTransactionLocks() {
        trace.clear();
        transactions.execute(status -> store.renewWriter("tenant", session, TOKEN,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", 1, 300_000L)));
        assertRootAndHeadCounts(1, 1);
        trace.clear();
        var request = JournalLockContractTest.genesis();
        assertThatThrownBy(() -> transactions.execute(status -> store.commit("tenant", session, TOKEN, request)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("csi_original_activation_unavailable"));
        assertRootAndHeadCounts(1, 1);
        assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.ROLLBACK);
    }

    // 【補足】ロック順序（ルート→ヘッド）、単一トランザクションであること、ヘッドとルートの読み取り回数を検証する共通処理。
    private void assertRootAndHeadCounts(int rootCount, int headCount) {
        trace.assertRootBeforeHead("tenant", session);
        trace.assertOneTransaction("tenant", session);
        assertThat(trace.successful("tenant", session).stream().filter(StoreLockTrace.Event::mappedHead)).hasSize(headCount);
        assertThat(trace.successful("tenant", session).stream().filter(event -> event.sql()
                .startsWith("select tenant_id, session_id, is_csi_guard from ma_session "))).hasSize(rootCount);
    }

    // 【補足】検証内容: アクティベート前でも本文を読み出せ、2 回の読み取りはそれぞれ別のトランザクション
    // （admission と completion で各 2 回、計 4 回）でルート→ヘッドの順にロックすること。
    // 受領記録は読み取りごとに別 ID で 2 件残り、どちらも RETURNED / verified、書き込みトークンはハッシュで記録され、リースは残らない。
    @Test
    void readsBeforeActivationAndRetainsDistinctOriginalHistory() {
        trace.clear();
        assertThat(read().bytes()).isEqualTo(BYTES);
        assertThat(read().bytes()).isEqualTo(BYTES);
        trace.assertRootBeforeHead("tenant", session);
        var heads = trace.successful("tenant", session).stream().filter(StoreLockTrace.Event::mappedHead).toList();
        assertThat(heads).hasSize(4);
        assertThat(heads.stream().map(event -> event.connection() + ":" + event.transaction()).distinct()).hasSize(4);
        assertThat(trace.successful("tenant", session).stream().filter(event -> event.sql()
                .startsWith("select tenant_id, session_id, is_csi_guard from ma_session "))).hasSize(4);
        var history = readReceipts();
        assertThat(history).hasSize(2);
        assertThat(history).allSatisfy(row -> {
            assertThat(row.get("state")).isEqualTo("RETURNED");
            assertThat(row.get("outcome_code")).isEqualTo("verified");
            assertThat(row.get("activation_id")).isNull();
            assertThat(row.get("binding_id")).isEqualTo(binding.getBindingId());
            assertThat(row.get("session_id")).isEqualTo(session);
            assertThat(row.get("writer_token_hash")).isEqualTo(ToolPublicationContract.sha256(TOKEN.getBytes(StandardCharsets.UTF_8)));
            assertThat(row.get("ended_at")).isNotNull();
        });
        assertThat(count("ma_read_lease")).isZero();
        assertThat(history.getFirst().get("read_id")).isNotEqualTo(history.getLast().get("read_id"));
    }

    // 【補足】検証内容: 退役（retire）でシールされた後は、未アクティベートの読み取りは受領記録を作る前・fetch の前に拒否されること。
    @Test
    void sealingRefusesUnactivatedReadersBeforeHistoryOrFetch() {
        retire();
        source.onFetch = () -> { throw new AssertionError("sealed read reached fetch"); };
        assertThatThrownBy(this::read).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("csi_original_activation_unavailable"));
        assertThat(count("ma_request_receipt")).isZero();
        assertThat(count("ma_read_lease")).isZero();
    }

    // 【補足】検証内容: fetch はトランザクションの外で実行され、その時点で受領記録は OPEN、リースは 1 件ある。
    // fetch 中に退役が始まると読み取りは失敗するが、OPEN の受領記録とリースは証跡として残り、予約は DRAINING になる。
    @Test
    void admittedFetchRunsOutsideSqlAndRetainsEvidenceAfterOriginalSeal() {
        source.onFetch = () -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            assertThat(readReceipts().getFirst().get("state")).isEqualTo("OPEN");
            assertThat(count("ma_read_lease")).isEqualTo(1);
            retire();
        };
        assertThatThrownBy(this::read).isInstanceOf(RuntimeBrokerException.class);
        assertThat(readReceipts().getFirst().get("state")).isEqualTo("OPEN");
        assertThat(count("ma_read_lease")).isEqualTo(1);
        assertThat(reservations.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: fetch 後の ResultSet / Statement / Connection の close で失敗した場合、
    // 受領記録は UNKNOWN（終了時刻なし）、リースは残り、検証日時は更新されないこと。
    // その後の再試行は成功するが、古い UNKNOWN の記録を書き換えず（新しい記録が増えて計 2 件）、リースも 1 件のまま。
    @ParameterizedTest
    @ValueSource(strings = {"result", "statement", "connection"})
    void physicalJdbcCleanupFailureKeepsUnknownAndRetryCannotEraseIt(String fault) {
        source.closeFailure = fault;
        assertThatThrownBy(this::read).isInstanceOf(DataAccessResourceFailureException.class)
                .hasRootCauseMessage("owned " + fault + " close failure");
        var old = readReceipts().getFirst();
        assertThat(old.get("state")).isEqualTo("UNKNOWN");
        assertThat(old.get("ended_at")).isNull();
        assertThat(count("ma_read_lease")).isEqualTo(1);
        assertThat(verifiedAt()).isEqualTo(java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
        source.closeFailure = "";
        assertThat(read().bytes()).isEqualTo(BYTES);
        assertThat(
                        readReceipts().stream()
                                .filter(row -> old.get("read_id").equals(row.get("read_id")))
                                .findFirst()
                                .orElseThrow())
                .isEqualTo(old);
        assertThat(count("ma_request_receipt")).isEqualTo(2);
        assertThat(count("ma_read_lease")).isEqualTo(1);
    }

    // 【補足】検証内容: fetch 中に読み取りリースが期限切れになったら、本文を返さず tool_output_read_expired で失敗し、
    // 受領記録はその失敗コードで RETURNED、リースは削除、検証日時は更新しないこと。
    @Test
    void expiredDeliveryRecordsReturnedFailureWithoutVerifyingOrReturningBytes() {
        source.onFetch = () -> jdbc.update("UPDATE ma_read_lease SET expires_at = 0");
        assertCode(this::read, "tool_output_read_expired");
        assertThat(readReceipts().getFirst().get("state")).isEqualTo("RETURNED");
        assertThat((String) readReceipts().getFirst().get("outcome_code"))
                .isEqualTo("tool_output_read_expired");
        assertThat(count("ma_read_lease")).isZero();
        assertThat(verifiedAt()).isEqualTo(java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
    }

    // 【補足】検証内容: fetch 中に別の書き込み者（successor）が書き込み権を引き継いだら、古い本文は返さず失敗し、
    // 受領記録は RETURNED（終了を記録）、検証日時は更新しないこと。
    @Test
    void writerTakeoverRecordsOldEndWithoutDeliveringOldBytes() {
        source.onFetch = () -> jdbc.update(
                                "UPDATE ma_session_head SET writer_generation = 2, writer_id ="
                                        + " 'successor'");
        assertThatThrownBy(this::read).isInstanceOf(ManagedAgentException.class);
        assertThat(readReceipts().getFirst().get("state")).isEqualTo("RETURNED");
        assertThat(verifiedAt()).isEqualTo(java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
    }

    // 【補足】検証内容: fetch で取得した本文が壊れていた（ハッシュ不一致）場合は失敗し、受領記録は RETURNED になるが、
    // 検証日時（last_verified_at）は決して更新しないこと。
    @Test
    void corruptReturnedBytesKeepKnownEndButNeverUpdateVerification() {
        source.onFetch = () -> jdbc.update("UPDATE ma_resource SET inline_bytes = ?", new byte[] {0});
        assertThatThrownBy(this::read).isInstanceOf(ManagedAgentException.class);
        assertThat(readReceipts().getFirst().get("state")).isEqualTo("RETURNED");
        assertThat(verifiedAt()).isEqualTo(java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
    }

    // 【補足】検証内容: fetch が独自の例外で失敗し、さらに受領記録の writer_id が改ざんされていて完了処理も失敗した場合、
    // 元の fetch の例外をそのまま投げ（完了処理の失敗は suppressed として添付）、受領記録は OPEN、リースも残ること。
    @Test
    void completionIdentityFailurePreservesOpenAndOriginalFetchError() {
        source.onFetch = () -> {
            tamperReadWriter();
            throw new IllegalArgumentException("owned fetch failure");
        };
        assertThatThrownBy(this::read).isInstanceOf(IllegalArgumentException.class)
                .hasMessage("owned fetch failure").satisfies(error -> assertThat(error.getSuppressed()).hasSize(1));
        assertThat(readReceipts().getFirst().get("state")).isEqualTo("OPEN");
        assertThat(count("ma_read_lease")).isEqualTo(1);
        assertThat(verifiedAt()).isEqualTo(java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
    }

    // 【補足】検証内容: 既存トランザクション内からの読み取りは拒否されること。また本文がオブジェクトストレージ
    // （TOOL_PUBLICATION）にある場合は csi_inline_resource_required で拒否され、受領記録もリースも作らないこと。
    @Test
    void ownerBoundaryRefusesAmbientTransactionAndObjectStorage() {
        assertThatThrownBy(() -> transactions.execute(status -> read())).isInstanceOf(IllegalStateException.class);
        jdbc.update(
                "UPDATE ma_resource SET storage_kind = 'TOOL_PUBLICATION', object_key ="
                        + " 'historical'");
        assertCode(this::read, "csi_inline_resource_required");
        assertThat(count("ma_request_receipt")).isZero();
        assertThat(count("ma_read_lease")).isZero();
    }

    // 【補足】検証内容: 不正な書き込みトークンや別のワークスペースを指定した読み取りは、admission の前に拒否されること。
    @Test
    void invalidCredentialAndWrongWorkspaceRefuseBeforeAdmission() {
        assertThatThrownBy(() -> store.readOwnerResource("tenant", "workspace", session, "resource", "x".repeat(32)))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> store.readOwnerResource("tenant", "other-workspace", session, "resource", TOKEN))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(count("ma_request_receipt")).isZero();
        assertThat(count("ma_read_lease")).isZero();
    }

    // 【補足】検証内容: CSI ではない通常のセッションのオーナーは、従来の汎用読み取り経路で本文を読め、
    // CSI 用の受領記録やリースは作られないこと（ネイティブ読み取りの仕組みが通常セッションに影響しない）。
    @Test
    void ordinaryJournalOnlyOwnerKeepsGenericReaderWithoutNativeHistory() {
        String ordinary = "ordinary-session";
        transactions.execute(status -> store.acquireWriter("tenant", ordinary, TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "ordinary-writer", 60_000L)));
        jdbc.update(
                "INSERT INTO ma_resource (resource_key, session_scope_key, tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create) VALUES (?, ?, 'tenant', 'workspace', ?, 'ordinary-resource', 'managed-session-context', 1, ?, ?, 'MYSQL_INLINE', ?, 'ordinary-fixture', 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSessionStore.resourceKey(
                        ManagedSessionStore.sessionScopeKey("tenant", ordinary),
                        "ordinary-resource"),
                ManagedSessionStore.sessionScopeKey("tenant", ordinary), ordinary, BYTES.length,
                ToolPublicationContract.sha256(BYTES), BYTES);
        assertThat(store.readOwnerResource("tenant", "workspace", ordinary, "ordinary-resource", TOKEN).bytes())
                .isEqualTo(BYTES);
        assertThat(count("ma_request_receipt")).isZero();
        assertThat(count("ma_read_lease")).isZero();
    }

    // 【補足】テスト対象の読み取りを呼ぶ短縮ヘルパー。
    private ManagedSessionStoreModels.StoredResource read() {
        return store.readOwnerResource("tenant", "workspace", session, "resource", TOKEN);
    }

    // 【補足】CSI_RESOURCE_READ の受領記録を作成順に読み、result_json の各項目と state を 1 つの Map にまとめて返す。
    private java.util.List<java.util.Map<String, Object>> readReceipts() {
        return jdbc
                .queryForList(
                        "SELECT state, result_json FROM ma_request_receipt WHERE operation = 'CSI_RESOURCE_READ' ORDER BY gmt_create, receipt_key")
                .stream()
                .map(
                        row -> {
                            try {
                                var payload =
                                        new com.fasterxml.jackson.databind.ObjectMapper()
                                                .readTree((String) row.get("result_json"));
                                java.util.Map<String, Object> values =
                                        new java.util.LinkedHashMap<>();
                                payload.fields()
                                        .forEachRemaining(
                                                field -> {
                                                    var value = field.getValue();
                                                    Object decoded =
                                                            value.isNull()
                                                                    ? null
                                                                    : value.isNumber()
                                                                            ? value.longValue()
                                                                            : value.asText();
                                                    values.put(field.getKey(), decoded);
                                                });
                                values.put(
                                        "schema_version",
                                        payload.path("schema_version").intValue());
                                values.put("state", row.get("state"));
                                return values;
                            } catch (java.io.IOException error) {
                                throw new IllegalStateException(error);
                            }
                        })
                .toList();
    }

    // 【補足】受領記録の writer_id を forged に書き換えて、完了処理の本人確認を失敗させる（改ざんの模擬）。
    private void tamperReadWriter() {
        String body =
                jdbc.queryForObject(
                        "SELECT result_json FROM ma_request_receipt WHERE operation ="
                                + " 'CSI_RESOURCE_READ'",
                        String.class);
        try {
            var changed =
                    (com.fasterxml.jackson.databind.node.ObjectNode)
                            new com.fasterxml.jackson.databind.ObjectMapper().readTree(body);
            changed.put("writer_id", "forged");
            jdbc.update(
                    "UPDATE ma_request_receipt SET result_json = ? WHERE operation ="
                            + " 'CSI_RESOURCE_READ'",
                    changed.toString());
        } catch (java.io.IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】テーブルの行数を数える。ma_request_receipt は CSI_RESOURCE_READ の記録だけに絞る。
    private int count(String table) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM " + table
                        + ("ma_request_receipt".equals(table)
                                ? " WHERE operation = 'CSI_RESOURCE_READ'"
                                : ""), Integer.class);
    }

    // 【補足】リソースの最終検証日時（エポックミリ秒）。初期値 2000-01-01 から変わっていないかの確認に使う。
    private Long verifiedAt() {
        return jdbc.queryForObject(
                "SELECT last_verified_at FROM ma_resource", Long.class);
    }

    // 【補足】ストレージ予約の退役を開始し、セッションをシールする。
    private void retire() {
        reservations.beginRetirement(registration, bindings, binding, reservation, UUID.randomUUID().toString());
    }

    // 【補足】ManagedAgentException が指定のエラーコードで投げられることを確認する。
    private static void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }

    // 【補足】リフレクション呼び出しで包まれた例外（InvocationTargetException）をほどいて元の例外を投げ直す。
    private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException failure) {
            throw failure.getCause();
        }
    }

    // 【補足】障害注入用の DataSource。
    // - トランザクション外で ma_resource の本文を SELECT する文（＝ fetch）を検出し、その Statement をプロキシで包む。
    // - executeQuery の直前に onFetch を実行（読み取り中に他の変更が起きた状況を再現）。
    // - closeFailure が "result" / "statement" / "connection" なら、それぞれの close で SQLException を投げる。
    // equals/hashCode はプロキシ自身の同一性で判定し、Spring のリソース管理が正しく動くようにしている。
    private static final class FaultSource extends DelegatingDataSource {
        private Runnable onFetch = () -> {};
        private String closeFailure = "";

        private FaultSource(DriverManagerDataSource source) {
            super(source);
        }

        @Override
        public Connection getConnection() throws SQLException {
            Connection actual = super.getConnection();
            AtomicBoolean fetching = new AtomicBoolean();
            return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("equals".equals(method.getName())) {
                            return proxy == args[0];
                        }
                        if ("hashCode".equals(method.getName())) {
                            return System.identityHashCode(proxy);
                        }
                        Object result = invoke(actual, method, args);
                        if ("prepareStatement".equals(method.getName()) && args[0] instanceof String sql
                                && sql.startsWith("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource")
                                && !TransactionSynchronizationManager.isActualTransactionActive()) {
                            fetching.set(true);
                            return statement((PreparedStatement) result);
                        }
                        if ("close".equals(method.getName()) && fetching.get() && "connection".equals(closeFailure)) {
                            throw new SQLException("owned connection close failure");
                        }
                        return result;
                    });
        }

        private PreparedStatement statement(PreparedStatement actual) {
            return (PreparedStatement) Proxy.newProxyInstance(PreparedStatement.class.getClassLoader(),
                    new Class<?>[] {PreparedStatement.class}, (proxy, method, args) -> {
                        if ("executeQuery".equals(method.getName())) {
                            onFetch.run();
                            ResultSet rows = (ResultSet) invoke(actual, method, args);
                            return Proxy.newProxyInstance(ResultSet.class.getClassLoader(), new Class<?>[] {ResultSet.class},
                                    (rowProxy, rowMethod, rowArgs) -> {
                                        Object result = invoke(rows, rowMethod, rowArgs);
                                        if ("close".equals(rowMethod.getName()) && "result".equals(closeFailure)) {
                                            throw new SQLException("owned result close failure");
                                        }
                                        return result;
                                    });
                        }
                        Object result = invoke(actual, method, args);
                        if ("close".equals(method.getName()) && "statement".equals(closeFailure)) {
                            throw new SQLException("owned statement close failure");
                        }
                        return result;
                    });
        }
    }
}
