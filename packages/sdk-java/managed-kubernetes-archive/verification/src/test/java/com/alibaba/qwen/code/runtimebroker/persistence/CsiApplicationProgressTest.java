package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.CsiOwnershipRevision;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.sql.Connection;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: JdbcCsiApplicationProgress.lock()（persistence/.../JdbcCsiApplicationProgress.java）の単体テスト。
// lock() は「元の（original）CSI アプリケーションの続きとして処理してよいか」を DB 行ロック付きで判定し、
// 退役（CSI_RETIREMENT）が進行中なら決着期限（settlement deadline）付きの Continuation を返す。
// - DB はインメモリ H2（MySQL 互換モード）を毎テスト新規作成し、ManagedSchema.initialize() でスキーマを作る。
// - source() が登録済み CSI ストレージ・所有者行・READY のランタイムバインディングを 1 組投入し、
//   retire() が ma_operation に「SETTLING 段階の退役操作」行を追加して所有者行を DRAINING にする。
// - 各テストは UPDATE で 1 項目ずつ改ざんし、lock() が 409 相当の RuntimeBrokerException で拒否すること、
//   そして自動修復（repair）せず拒否するだけであることを確かめる。
// - 本番の呼び出し元: JdbcCsiActivationAdmission、WorkspaceCsiReservationStore など（JdbcCsiApplicationProgress.java 冒頭参照）。
class CsiApplicationProgressTest {
    // 【補足】テスト用の固定値。ALIAS は ma_storage の alias_key（登録キー）、PHYSICAL は物理ストレージキー（64 桁 16 進）、
    // BINDING はランタイムバインディング ID、RESERVATION は CSI 予約 ID。
    private static final String ALIAS = "ec77f5fe1b4225e8f8203d59b5858eb235f9155261c440efaa02efd5513bd2df";
    private static final String PHYSICAL = "a".repeat(64);
    private static final String BINDING = "original-binding";
    private static final String RESERVATION = "cfd417c7-f9dc-450d-b880-5667c7a5b029";

    // 【補足】退役が始まっていない READY 状態の検証:
    // - 自動コミット有効（トランザクション外）では行ロックの意味がないため拒否される。
    // - トランザクション内なら成功し、退役前なので sealedBindingVersion は null。
    // - 所有者行の binding_id を別物に書き換えると、所有者が一致しないため拒否される。
    @Test
    void readyOriginalNeedsMatchingRegistrationAndHolderButNoRetirement() throws Exception {
        var source = source();
        try (var connection = source.getConnection()) {
            assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(false)));
            connection.setAutoCommit(false);
            var progress = JdbcCsiApplicationProgress.lock(connection, original(false));
            assertNull(progress.sealedBindingVersion());
            progress.requireCurrentTime(connection);
            sql(connection, "UPDATE ma_storage_owner SET binding_id = 'foreign'");
            assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(false)));
            connection.rollback();
        }
    }

    // 【補足】所有者行の csi_revision が進んでいる（＝後から別の保持者が所有権を得た）場合、
    // 元のアプリケーションとして続行する権限は得られないことを検証する。退役前（revision 4）でも、
    // 退役後に revision を 5 へずらした場合でも拒否される。古い処理が新しい所有者の領域を操作する事故を防ぐ。
    @Test
    void aLaterHolderCannotGainOriginalApplicationAuthority() throws Exception {
        var source = source();
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            sql(connection, "UPDATE ma_storage_owner SET csi_revision = 4");
            assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(false)));
            sql(connection, "UPDATE ma_storage_owner SET csi_revision = 1");
            retire(connection, Instant.now());
            sql(connection, "UPDATE ma_storage_owner SET csi_revision = 5");
            assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(true)));
            connection.rollback();
        }
    }

    // 【補足】退役中（SETTLING）の Continuation の制約を検証する:
    // - sealedBindingVersion は退役 identity に記録した 7 が返る。
    // - requireCurrentTime() は lock() と同じ接続でなければ拒否（別トランザクションでの流用を防ぐ）。
    // - requireLease() はリース期限が決着期限（ceiling、不変の上限）を超える、または既に過去なら拒否。
    // - rollback で行ロックが解放された後は、退役行も消えるため lock() 自体が拒否される。
    @Test
    void settlingUsesImmutableCeilingAndTheOriginalConnection() throws Exception {
        var source = source();
        try (var connection = source.getConnection(); var other = source.getConnection()) {
            connection.setAutoCommit(false);
            long deadline = retire(connection, Instant.now());
            var progress = JdbcCsiApplicationProgress.lock(connection, original(true));
            assertEquals(7L, progress.sealedBindingVersion());
            progress.requireLease(connection, deadline - 1000, deadline);
            other.setAutoCommit(false);
            assertThrows(RuntimeBrokerException.class, () -> progress.requireCurrentTime(other));
            assertThrows(RuntimeBrokerException.class, () -> progress.requireLease(connection, deadline + 1, deadline));
            assertThrows(RuntimeBrokerException.class, () -> progress.requireLease(connection, deadline - 1000, deadline + 1));
            assertThrows(RuntimeBrokerException.class, () -> progress.requireLease(connection, 1, deadline));
            connection.rollback();
            assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(true)));
        }
    }

    // 【補足】進捗レコードの不整合をすべて拒否することを検証する:
    // 1. 開始から 301 秒経過（決着期限 300 秒を超過）した退役 → 拒否。
    // 2. 進捗形式/版の欠落・不一致、段階が SETTLING 以外（FROZEN/CUT/DRAINED）、期限値の改ざん、
    //    凍結リクエスト・cut ハッシュ・最終レシートが既に書かれている（＝次段階に進んだ）状態 → 各々拒否。
    //    Savepoint で 1 項目ずつ変更→検証→巻き戻しを繰り返す。
    // 3. 最後に元の状態では成功することを確認し、拒否時に DB を勝手に直していない（Without Repair）ことも示す。
    @Test
    void expiredDeadlineAndMissingPartialOrFrozenProgressRefuseWithoutRepair() throws Exception {
        var source = source();
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            retire(connection, Instant.now().minusSeconds(301));
            assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(true)));
            connection.rollback();
            retire(connection, Instant.now());
            for (String change : new String[] {"progress_format = NULL", "progress_version = NULL", "progress_version = 2",
                    "progress_stage = 'FROZEN'", "progress_stage = 'CUT'", "progress_stage = 'DRAINED'",
                    "settlement_deadline_ms = settlement_deadline_ms + 1", "frozen_request_bytes = X'01'",
                    "cut_sha256 = 'unexpected'", "finalize_receipt_bytes = X'01'"}) {
                var savepoint = connection.setSavepoint();
                sql(connection, "UPDATE ma_operation SET " + change);
                assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(true)), change);
                connection.rollback(savepoint);
            }
            assertEquals(7L, JdbcCsiApplicationProgress.lock(connection, original(true)).sealedBindingVersion());
            connection.rollback();
        }
    }

    // 【補足】登録情報（storage_id・登録リビジョン・予約 ID）や退役操作の不変 ID（operation_id・phase）を
    // 差し替えると拒否されることを検証する。別のストレージ／別の退役操作を「元のもの」と誤認しないための保証。
    @Test
    void registrationAndImmutableRetirementIdentityCannotBeSubstituted() throws Exception {
        var source = source();
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            retire(connection, Instant.now());
            for (String change : new String[] {
                    "UPDATE ma_storage SET storage_id = 'foreign'",
                    "UPDATE ma_storage_owner SET csi_registration_revision = 2",
                    "UPDATE ma_storage_owner SET csi_reservation_id = 'foreign'",
                    "UPDATE ma_operation SET operation_id = 'foreign'",
                    "UPDATE ma_operation SET phase = 'RELEASED'"}) {
                var savepoint = connection.setSavepoint();
                sql(connection, change);
                assertThrows(RuntimeBrokerException.class, () -> JdbcCsiApplicationProgress.lock(connection, original(true)), change);
                connection.rollback(savepoint);
            }
            connection.rollback();
        }
    }

    // 【補足】lock() に渡す「元のアプリケーション」の情報を組み立てる。draining=true なら退役中（DRAINING）、
    // false なら稼働中（READY）のバインディングとして扱う。9 はレコード版、2L は操作世代【推測】。
    private static JdbcCsiFilesRetirementGuard.Original original(boolean draining) {
        var context = new ContextBinding("tenant", "workspace", 1, "storage", ".", CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1);
        var request = CsiFilesRetirementProfile.request(context, "/workspace", "2815c6b8-468c-449a-869a-8794b0d52fca");
        return new JdbcCsiFilesRetirementGuard.Original(request, BINDING, 1,
                draining ? RuntimeBindingRecord.State.DRAINING : RuntimeBindingRecord.State.READY, draining, 9, 2L);
    }

    private static long retire(Connection connection, Instant started) throws Exception {
        return retire(connection, started, 1);
    }

    // 【補足】退役開始を DB 上に再現するヘルパー。手順:
    // 1. 予約情報と退役 identity（操作 ID・封印済みバインディング版 7・リース情報・開始時刻など）を JSON 化。
    // 2. ma_storage_owner を DRAINING にし、csi_revision を CsiOwnershipRevision.next() で 1 つ進める。
    // 3. ma_operation に CSI_RETIREMENT 行（進捗形式 qwen-csi-application-retirement/1、段階 SETTLING）を INSERT。
    // 戻り値は決着期限（開始時刻 + 300_000 ms = 5 分）のエポックミリ秒。
    private static long retire(Connection connection, Instant started, long revision) throws Exception {
        var reservation = Map.of("phase", "RESERVED", "revision", revision, "reservationId", RESERVATION,
                "registrationKey", ALIAS, "registrationRevision", 1, "bindingId", BINDING,
                "runtimeGeneration", 1, "provisionRequestId", "provision");
        var identity = new LinkedHashMap<String, Object>();
        identity.put("operationId", "e6db6013-6be7-4c7d-91d2-890f4ec09d25");
        identity.put("physicalKey", PHYSICAL);
        identity.put("phase", "DRAINING");
        identity.put("reservation", reservation);
        identity.put("sealedBindingVersion", 7);
        identity.put("resourceHandleKind", "kubernetes-workspace");
        identity.put("resourceHandleVersion", 3);
        identity.put("resourceHandleJson", "{\"pod\":\"original\"}");
        identity.put("runtimeInstanceId", "runtime");
        identity.put("leaseId", "lease");
        identity.put("epoch", 1);
        identity.put("leaseDigest", "b".repeat(64));
        identity.put("attestationGeneration", 1);
        identity.put("startedAt", started.toString());
        long deadline = Math.addExact(started.toEpochMilli(), 300_000);
        sql(connection, "UPDATE ma_storage_owner SET csi_phase = 'DRAINING', csi_revision = "
                + CsiOwnershipRevision.next(revision));
        String operation = (String) identity.get("operationId");
        String encoded = new ObjectMapper().writeValueAsString(identity);
        String result = new ObjectMapper().writeValueAsString(Map.of("schemaVersion", 1, "data", Map.of(
                "identity_json", encoded, "binding_id", BINDING, "runtime_generation", 1,
                "storage_id", "storage", "physical_key", PHYSICAL)));
        try (var statement = connection.prepareStatement("INSERT INTO ma_operation"
                + " (operation_key,scope_key,operation_id,operation_kind,tenant_id,target_kind,target_id,target_key,target_revision,"
                + "storage_key,physical_key,payload_version,request_json,request_digest,result_json,state,phase,"
                + "progress_format,progress_version,progress_stage,settlement_deadline_ms,gmt_create,gmt_modified)"
                + " VALUES (?,?,?,'CSI_RETIREMENT',?,'RUNTIME_BINDING',?,?,1,?,?,1,?,?,?,'DRAINING','DRAINING',"
                + "'qwen-csi-application-retirement/1',1,'SETTLING',?,?,?)")) {
            statement.setString(1, ManagedSchemaKeys.key("CSI_RETIREMENT", "tenant", operation));
            statement.setString(2, ManagedSchemaKeys.key("tenant"));
            JdbcRepositorySupport.setIdentity(statement, 3, operation);
            JdbcRepositorySupport.setIdentity(statement, 4, "tenant");
            JdbcRepositorySupport.setIdentity(statement, 5, BINDING);
            statement.setString(6, ManagedSchemaKeys.key(BINDING));
            statement.setString(7, ALIAS);
            statement.setString(8, PHYSICAL);
            statement.setString(9, encoded);
            statement.setString(10, ManagedSchemaKeys.key(encoded));
            statement.setString(11, result);
            statement.setLong(12, deadline);
            statement.setLong(13, started.toEpochMilli());
            statement.setLong(14, started.toEpochMilli());
            statement.executeUpdate();
        }
        return deadline;
    }

    // 【補足】テストごとに独立した H2 インメモリ DB（URL に UUID を含める）を作り、初期データを投入する。
    // DB_CLOSE_DELAY=-1 で接続が全部閉じても DB を保持し、MODE=MySQL で本番 MySQL の SQL 方言に寄せる。
    // 投入データ: 登録済み CSI ストレージ（ma_storage）、RESERVED の所有者行（ma_storage_owner）、
    // READY のランタイムバインディング（ma_runtime_binding）。
    private static JdbcDataSource source() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:application-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        try (var connection = source.getConnection()) {
            sql(connection, "INSERT INTO ma_storage (alias_key, tenant_key, storage_key, tenant_id, storage_id,"
                    + " storage_kind, registration_state, physical_key, registration_revision, registration_json) VALUES ('"
                    + ALIAS + "', '" + ManagedSchemaKeys.key("tenant") + "', '" + ManagedSchemaKeys.key("storage")
                    + "', 'tenant', 'storage', 'CSI', 'REGISTERED', '" + PHYSICAL + "', 1, '{}')");
            sql(connection, "INSERT INTO ma_storage_owner (storage_key, storage_kind, csi_phase, csi_revision,"
                    + " csi_reservation_id, csi_registration_key, csi_registration_revision, binding_id, runtime_generation,"
                    + " csi_provision_request_id) VALUES ('" + PHYSICAL + "', 'CSI', 'RESERVED',"
                    + " 1, '" + RESERVATION + "', '" + ALIAS + "', 1, '" + BINDING + "', 1, 'provision')");
            sql(connection, "INSERT INTO ma_runtime_binding (binding_id, request_key, scope_key, tenant_id, workspace_id,"
                    + " workspace_generation, canonical_cwd, capability_digest, isolation_class, isolation_key, storage_id,"
                    + " runtime_generation, binding_state, is_drain_requested, operation_generation, record_version, last_active_at,"
                    + " provisioner_kind, provision_request_id, resource_handle_version, resource_handle_json, runtime_instance_id,"
                    + " runtime_lease_id, runtime_epoch, attestation_generation) VALUES ('" + BINDING + "', '"
                    + original(false).request().requestKey() + "', '" + JdbcRepositorySupport.scopeKey(original(false).request().getScope())
                    + "', 'tenant', 'workspace', '1', '/workspace', '" + original(false).request().getScope().getCapabilityDigest()
                    + "', 'session', '2815c6b8-468c-449a-869a-8794b0d52fca', 'storage', 1, 'READY', FALSE, 0, 9, 0, 'kubernetes-workspace',"
                    + " 'provision', 3, '{\"pod\":\"original\"}', 'runtime', 'lease', 1, 1)");
        }
        return source;
    }

    private static void sql(Connection connection, String sql) throws Exception {
        try (var statement = connection.createStatement()) {
            statement.executeUpdate(sql);
        }
    }
}
