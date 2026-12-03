package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.CsiNativeActivationProof;
import com.alibaba.qwen.code.runtimebroker.CsiOwnershipRevision;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Instant;

import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport.statement;

// 【補足】このファイルの役割: Workspace CSI アプリケーションの退役（CSI_RETIREMENT）処理が進行中かどうかを
// DB（ma_operation / ma_storage / ma_storage_owner）から行ロック付きで読み取り、「元の CSI アプリケーションの
// 続き（continuation）」として処理を進めてよいかを判定する。
// JdbcCsiActivationAdmission、WorkspaceCsiRuntimeAccess、WorkspaceCsiReservationStore などから lock() が、
// JdbcCsiApplicationRetirement から lockReservation() が呼ばれる。
// 条件を満たさない場合はすべて 409（csi_application_continuation_unavailable）を投げ、処理を拒否する。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
public final class JdbcCsiApplicationProgress {
    private JdbcCsiApplicationProgress() {
    }

    // 【補足】lock() の結果を表すオブジェクト。どの DB 接続（トランザクション）で取得したか、
    // 退役の決着期限（settlementDeadlineMs、退役が始まっていなければ null）、封印済みバインディングの版を保持する。
    // 呼び出し元はこれを使って「同じトランザクション内か」「期限前か」を検査しながら処理を進める。
    public static final class Continuation {
        private final Connection connection;
        private final Long settlementDeadlineMs;
        private final Long sealedBindingVersion;

        private Continuation(Connection connection, Long settlementDeadlineMs, Long sealedBindingVersion) {
            this.connection = connection;
            this.settlementDeadlineMs = settlementDeadlineMs;
            this.sealedBindingVersion = sealedBindingVersion;
        }

        public Long sealedBindingVersion() {
            return sealedBindingVersion;
        }

        // 【補足】同じ接続（トランザクション）で呼ばれていることを確認し、DB サーバーの現在時刻を返す。
        // アプリ側の時計ではなく DB の時刻を使うのは、複数サーバー間で時刻のずれによる判定の食い違いを防ぐため。
        // 決着期限を過ぎていれば拒否する。
        public long requireCurrentTime(Connection target) throws SQLException {
            require(target == connection && !target.getAutoCommit());
            long now = JdbcRepositorySupport.databaseNowPrecise(target).toEpochMilli();
            require(settlementDeadlineMs == null || now < settlementDeadlineMs);
            return now;
        }

        // 【補足】リース（一定時間有効な占有権）の延長が許されるか判定する。既存・新しい有効期限がどちらも
        // 現在より後であり、かつ退役中なら決着期限を超えないこと（期限後まで占有が残るのを防ぐ）。
        public void requireLease(Connection connection, long existingExpiryMs, long targetExpiryMs) throws SQLException {
            long now = requireCurrentTime(connection);
            require(existingExpiryMs > now && targetExpiryMs > now);
            if (settlementDeadlineMs != null
                    && (existingExpiryMs > settlementDeadlineMs || targetExpiryMs > settlementDeadlineMs)) {
                throw unavailable();
            }
        }
    }

    // 【補足】処理の流れ:
    //   1. 自動コミット無効（トランザクション内）であること、CSI ファイル退役プロファイルかつ世代 1 であることを確認。
    //   2. lockReservation() でストレージ予約行をロック・検証し、JdbcCsiRetirementSeal.lock() で封印をロック。
    //   3. ma_operation の CSI_RETIREMENT 行を FOR UPDATE で読む。
    //      - 行がなければ退役は未開始 → 期限なしの Continuation を返す（封印もないことを確認）。
    //      - 行があれば、進捗形式・版・段階（SETTLING）を検証し、決着期限 = 開始時刻 + 5 分（300_000 ms）で
    //        あることと、凍結リクエストや最終レシートがまだ書かれていないことを確認してから、期限付きで返す。
    public static Continuation lock(Connection connection, JdbcCsiFilesRetirementGuard.Original original)
            throws SQLException {
        if (connection == null || connection.getAutoCommit() || original == null) {
            throw unavailable();
        }
        require(CsiFilesRetirementProfile.isProfile(original.request().getScope()) && original.generation() == 1);
        original.requireContinuation();
        lockReservation(connection, original);
        Long ceiling = JdbcCsiRetirementSeal.lock(connection, original);
        try (PreparedStatement statement = statement(connection,
                "SELECT * FROM ma_operation WHERE operation_kind = 'CSI_RETIREMENT'"
                        + " AND target_key = ? AND target_revision = ? AND tenant_id = ? FOR UPDATE")) {
            statement.setString(1, com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(original.bindingId()));
            statement.setLong(2, original.generation());
            JdbcRepositorySupport.setIdentity(statement, 3, original.request().getScope().getTenantId());
            try (var row = statement.executeQuery()) {
                if (!row.next()) {
                    require(ceiling == null);
                    return new Continuation(connection, null, null);
                }
                require(ceiling != null && "qwen-csi-application-retirement/1".equals(row.getString("progress_format"))
                        && row.getLong("progress_version") == 1 && !row.wasNull()
                        && "SETTLING".equals(row.getString("progress_stage")));
                long deadline = row.getLong("settlement_deadline_ms");
                require(!row.wasNull() && deadline > 0);
                var identity = CsiNativeActivationProof.readObject(JdbcCsiRetirementSeal.operationIdentity(row, original).getBytes(StandardCharsets.UTF_8));
                try {
                    require(deadline == Math.addExact(Instant.parse(identity.path("startedAt").textValue()).toEpochMilli(), 300_000));
                } catch (RuntimeException malformed) {
                    throw unavailable();
                }
                for (String field : new String[] {"frozen_request_bytes", "frozen_request_sha256", "cut_bytes", "cut_sha256",
                        "finalize_receipt_bytes", "finalize_receipt_sha256"}) {
                    require(row.getObject(field) == null);
                }
                require(!row.next());
                var progress = new Continuation(connection, deadline, ceiling);
                progress.requireCurrentTime(connection);
                return progress;
            }
        }
    }

    // 【補足】ストレージの予約状態をロックして検証する。
    //   1. ma_storage からテナント・ストレージ ID に対応する登録済み CSI ストレージを FOR UPDATE で取得し、
    //      物理キー（64 桁の 16 進）と登録リビジョンを得る。
    //   2. ma_storage_owner（物理ストレージの所有者行）を FOR UPDATE で取得し、フェーズ（DRAINING / RESERVED）、
    //      CSI リビジョン、登録キー/リビジョン、バインディング ID、ランタイム世代がすべて元の情報と一致することを確認。
    // どれか 1 つでも違えば、別の処理が所有権を変えたとみなして 409 で拒否する。
    static void lockReservation(Connection connection, JdbcCsiFilesRetirementGuard.Original original)
            throws SQLException {
        String physicalKey;
        long registrationRevision;
        String alias = RuntimeAdmissionFences.storageAliasKey(original.request().getScope().getTenantId(), original.request().getStorageId());
        try (PreparedStatement statement = statement(connection,
                "SELECT tenant_id, storage_id, physical_key, registration_revision"
                        + " FROM ma_storage WHERE alias_key = ? AND storage_kind = 'CSI' AND registration_state = 'REGISTERED' FOR UPDATE")) {
            statement.setString(1, alias);
            try (var row = statement.executeQuery()) {
                require(row.next()
                        && original.request().getScope().getTenantId().equals(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "tenant_id"))
                        && original.request().getStorageId().equals(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "storage_id")));
                physicalKey = row.getString("physical_key");
                registrationRevision = row.getLong("registration_revision");
                require(physicalKey != null && physicalKey.matches("[0-9a-f]{64}") && registrationRevision > 0 && !row.next());
            }
        }
        try (PreparedStatement statement = statement(connection,
                "SELECT storage_kind, csi_phase, csi_revision, csi_registration_key, csi_registration_revision,"
                        + " binding_id, runtime_generation FROM ma_storage_owner"
                        + " WHERE storage_key = ? FOR UPDATE")) {
            statement.setString(1, physicalKey);
            try (var row = statement.executeQuery()) {
                boolean draining = original.state() == RuntimeBindingRecord.State.DRAINING;
                require(row.next() && "CSI".equals(row.getString("storage_kind"))
                        && (draining ? "DRAINING" : "RESERVED").equals(row.getString("csi_phase"))
                        && (draining ? CsiOwnershipRevision.draining(row.getLong("csi_revision"))
                                : CsiOwnershipRevision.reserved(row.getLong("csi_revision")))
                        && alias.equals(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "csi_registration_key"))
                        && registrationRevision == row.getLong("csi_registration_revision")
                        && original.bindingId().equals(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "binding_id"))
                        && original.generation() == row.getLong("runtime_generation") && !row.next());
            }
        }
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw unavailable();
        }
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "csi_application_continuation_unavailable",
                "The original CSI application does not admit this continuation.", false);
    }
}
