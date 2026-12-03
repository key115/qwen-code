package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.Set;

// 【補足】このファイルの役割: ワークスペースのストレージ（ma_storage_owner、physical_id で識別）に対して、
// 新しいメンバー（セッションやファイル操作など）が参加・利用してよいかを判定するユーティリティ。
// 主な呼び出し元: JdbcWorkspaceExecutionStore（実行の受付）、WorkspaceFileUploadStore（アップロード時）。
// 判定の考え方:
// - storage_kind が LOCAL / SSH_LOCAL 以外（または行が無い）なら不可。
// - holder（占有者）も maintenance（保守作業）も無ければ自由に利用可。
// - 占有されていても、それが「子ワークスペース用の worktree 準備」（同じ保守 ID・世代の SESSION_WORKTREE 操作）
//   による占有なら、LOCAL に限り利用を許す。
public final class StorageOwnerMembership {
    private StorageOwnerMembership() {
    }

    // 【補足】JdbcTemplate 版。実際のトランザクション中ならロック（FOR UPDATE）付きで読む。
    // ConnectionCallback で生の JDBC Connection を借りて下の Connection 版を呼んでいる。
    static boolean membersAllowed(JdbcTemplate jdbc, String key) {
        return Boolean.TRUE.equals(jdbc.execute((ConnectionCallback<Boolean>) connection -> membersAllowed(connection, key,
                TransactionSynchronizationManager.isActualTransactionActive())));
    }

    // 【補足】Connection 版の本体。lock=true なら行ロックを取り、判定と後続の更新の間に状態が変わらないようにする。
    // try-with-resources（try (var x = ...)）で PreparedStatement / ResultSet を自動クローズしている。
    public static boolean membersAllowed(Connection connection, String key, boolean lock) throws SQLException {
        try (var statement = connection.prepareStatement("SELECT storage_kind, holder_id, maintenance_id, maintenance_generation"
                + " FROM ma_storage_owner WHERE physical_id = ?" + (lock ? " FOR UPDATE" : ""))) {
            statement.setBytes(1, ManagedSchemaKeys.identity(key));
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !Set.of("LOCAL", "SSH_LOCAL").contains(rows.getString("storage_kind"))) {
                    return false;
                }
                String holder = ManagedSchemaRows.identity(rows, "holder_id");
                String maintenance = rows.getString("maintenance_id");
                if (holder == null && maintenance == null) {
                    return true;
                }
                long generation = rows.getLong("maintenance_generation");
                return "LOCAL".equals(rows.getString("storage_kind")) && maintenance != null && generation > 0
                        && maintenanceHolderKey(maintenance, generation).equals(holder)
                        && isWorktreePreparation(connection, key, maintenance, generation);
            }
        }
    }

    // 【補足】指定の保守 ID（= worktree ID）と世代で、該当ストレージを対象とする SESSION_WORKTREE 操作がちょうど 1 件あるか。
    // H2（テスト用 DB）と MySQL でバイナリ ID の比較式が異なるため binaryIdentity() で切り替えている。
    static boolean isWorktreePreparation(Connection connection, String physical, String maintenance, long generation)
            throws SQLException {
        // Identity survives BLOCKED/expired claims. Do not lock the operation after its owner row.
        // BLOCKED または失効した操作権でも識別情報は残る。所有者の行をロックした後で操作の行をロックして
        // はならない。
        boolean h2 = "H2".equals(connection.getMetaData().getDatabaseProductName());
        try (var statement = connection.prepareStatement("SELECT 1 FROM ma_session_worktree w JOIN ma_operation o"
                + " ON o.tenant_id = w.tenant_id AND o.session_id = w.session_id AND o.operation_id = w.worktree_id"
                + " AND o.physical_id = w.physical_id AND o.target_id = "
                + ManagedSchemaJdbcTemplate.binaryIdentity("w.storage_id", h2)
                + " WHERE o.operation_kind = 'SESSION_WORKTREE' AND o.target_kind = 'STORAGE'"
                + " AND w.worktree_id = ? AND w.physical_id = ? AND o.claim_generation = ?")) {
            statement.setString(1, maintenance);
            statement.setBytes(2, ManagedSchemaKeys.identity(physical));
            statement.setLong(3, generation);
            try (var rows = statement.executeQuery()) {
                return rows.next() && !rows.next();
            }
        }
    }

    // 【補足】保守作業（子ワークスペース準備）が ma_storage_owner.holder_id に書く占有キーを、保守 ID と世代から決定的に作る。
    static String maintenanceHolderKey(String maintenanceId, long claimGeneration) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.HOLDER_REF_BYTES,
                "child-workspace", maintenanceId, Long.toString(claimGeneration));
    }
}
