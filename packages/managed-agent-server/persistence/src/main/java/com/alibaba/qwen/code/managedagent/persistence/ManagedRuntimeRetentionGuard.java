package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeRetention;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

// 【補足】このファイルの役割: ランタイム（エージェント実行環境）の古いバインディングや実行記録を定期削除する
// JdbcRuntimeRetention（runtimebroker 側の保持期間処理）に対して、「Managed Agent 側でまだ参照されているので
// 消してはいけない」かどうかを答える参照ガード（ReferenceGuard インターフェースの実装）。
// server の RuntimeRetentionConfiguration で new され、JdbcRuntimeRetention に渡される。
// 【補足】runtimebroker モジュールは Managed Agent のテーブル構造を知らないため、ma_* テーブルを見る判定を
// このクラスに外出し（依存性逆転）している。ガードが true を返したバインディング／実行は削除されずに残る。
// 【補足】各 SQL は JDBC の生の Connection で実行する（呼び出し元のトランザクション・接続をそのまま使うため）。
public final class ManagedRuntimeRetentionGuard implements JdbcRuntimeRetention.ReferenceGuard {
    // The plain equalities reach the record's unique key; the binary casts
    // keep the match byte-exact under the PAD SPACE collation.
    // 通常の等値条件でレコードの一意キーを使い、バイナリへのキャストで PAD SPACE 照合順序のもとでも
    // バイト単位の完全一致を保つ。
    static final String SETTLED_CHILD_RUN_SQL = "SELECT 1 FROM ma_session_record WHERE record_kind = 'DOMAIN' AND"
            + " tenant_id = ? AND session_id = ? AND domain = 'child_run' AND record_id = ? AND CAST(domain AS"
            + " BINARY(2048)) = CAST('child_run' AS BINARY(2048)) AND"
            + " CAST(record_id AS BINARY(2048)) = CAST(? AS BINARY(2048)) AND"
            + " settled_at IS NOT NULL LIMIT 1";

    // 【補足】ランタイムバインディング（binding_id + 世代 generation）がまだ必要かを判定する。次のどれか 1 つでも
    // 当てはまれば true（= 保持）:
    //   1. Runtime Session がまだ実行用ストレージ（execution_storage_id）を持っている
    //   2. このバインディングを対象とするワークスペース退役操作（WORKSPACE_RETIREMENT）が記録されている
    //   3. ホスト型クリーンアップの参照（HOSTED_CLEANUP）が残っている
    //   4. Session ジャーナルのクリーンアップが最新リビジョンまで検証されていない
    //   5. 子実行（child_run）が未確定
    //   6. バックグラウンド Shell の子実行が未確定
    // || の短絡評価により、どれかが true になった時点で残りの SQL は発行しない。
    @Override
    public boolean bindingReferenced(Connection connection, RuntimeBindingRecord binding)
            throws SQLException {
        return exists(
                        connection,
                        "SELECT 1 FROM ma_runtime_session WHERE binding_id = ? AND runtime_generation = ?"
                                + " AND execution_storage_id IS NOT NULL LIMIT 1",
                        binding.getBindingId(), binding.getGeneration())
                || exists(
                        connection,
                        "SELECT 1 FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT' AND"
                            + " target_kind = 'RUNTIME_BINDING' AND target_id = ? AND"
                            + " target_revision = ? LIMIT 1",
                        identity(binding.getBindingId()),
                        binding.getGeneration())
                || hostedCleanupOwed(connection, binding)
                || unverifiedCleanupHistory(connection, binding)
                || childRunUnsettled(connection, binding)
                || backgroundRunUnsettled(connection, binding);
    }

    private static boolean hostedCleanupOwed(Connection connection, RuntimeBindingRecord binding)
            throws SQLException {
        var scope = binding.getRequest().getScope();
        return exists(connection, "SELECT 1 FROM ma_resource_ref WHERE owner_kind = 'HOSTED_CLEANUP'"
                        + " AND runtime_binding_id = ? AND owner_revision = ? AND tenant_id = ?"
                        + " AND workspace_id = ? LIMIT 1", binding.getBindingId(),
                binding.getGeneration(), scope.getTenantId(), scope.getWorkspaceId());
    }

    // 【補足】Session ヘッド（ma_session_head）のうち、クリーンアップが最新ジャーナルリビジョンまで追いついて
    // いない（cleanup_head_revision ≠ journal_revision）かつ、削除済み＆圧縮完了ではないものがあるかを調べる。
    // 隔離キー（isolationKey）があればそれが 1 つの Session を指すので直接引き、なければ
    // バインディング上の全 Runtime Session を JOIN で辿る。
    private static boolean unverifiedCleanupHistory(Connection connection, RuntimeBindingRecord binding)
            throws SQLException {
        var request = binding.getRequest();
        String stale = " AND h.head_kind = 'MANAGED_SESSION'"
                + " AND (h.cleanup_head_revision IS NULL OR h.cleanup_head_revision <> h.journal_revision)"
                + " AND (h.state <> 'DELETED' OR h.compacted_through_revision < h.journal_revision)";
        if (request.getIsolationKey() != null) {
            return exists(connection, "SELECT 1 FROM ma_session_head h WHERE h.tenant_id = ?"
                            + " AND h.harness_session_id = ?"
                            + stale + " LIMIT 1",
                    request.getScope().getTenantId(), request.getIsolationKey());
        }
        return exists(connection, "SELECT 1 FROM ma_runtime_session s JOIN ma_session_head h"
                        + " ON h.tenant_id = ? AND h.tenant_id = s.tenant_id AND h.session_id = s.harness_session_id"
                        + " WHERE s.binding_id = ? AND s.runtime_generation = ?" + stale + " LIMIT 1",
                request.getScope().getTenantId(),
                binding.getBindingId(), binding.getGeneration());
    }

    private static boolean backgroundRunUnsettled(
            Connection connection, RuntimeBindingRecord binding) throws SQLException {
        String tenantId = binding.getRequest().getScope().getTenantId();
        // Session-open treats a missing <call>:process row as proof that the Shell never started.
        // Deduplicate owners by binary identity to avoid scanning a Session for every process.
        // Session を開く際は、呼び出しに対応する :process 行がないことを Shell が起動しなかった証拠
        // として扱う。プロセスごとに Session を走査しないよう、所有者をバイナリ識別子で重複排除する。
        // 【補足】つまり、未確定のバックグラウンド Shell（task_kind = background_shell）がある Session で
        // ":process" 付きのツール実行行を消すと、Shell が起動済みだった事実が失われ誤判定につながる。
        // そのため該当する実行行を持つバインディングは保持する。
        return exists(
                connection,
                "SELECT 1 FROM (SELECT DISTINCT e.harness_session_id FROM ma_tool_execution e WHERE"
                    + " e.binding_id = ? AND e.runtime_generation = ? AND CAST(e.binding_id AS"
                    + " BINARY(2048)) = CAST(? AS BINARY(2048)) AND CAST(RIGHT(e.execution_call_id,"
                    + " 8) AS BINARY(8)) = CAST(':process' AS BINARY(8))) s JOIN ma_session_record"
                    + " r ON r.tenant_id = ? AND r.session_id = s.harness_session_id AND"
                    + " CAST(r.session_id AS BINARY(2048)) = CAST(s.harness_session_id AS BINARY(2048)) AND"
                    + " r.record_kind = 'DOMAIN' AND r.domain = 'child_run' WHERE CAST(r.tenant_id"
                    + " AS BINARY(2048)) = CAST(? AS BINARY(2048)) AND CAST(r.workspace_id AS"
                    + " BINARY(2048)) = CAST(? AS BINARY(2048)) AND CAST(r.domain AS BINARY(2048)) ="
                    + " CAST('child_run' AS BINARY(2048)) AND CAST(r.task_kind AS BINARY(2048)) ="
                    + " CAST('background_shell' AS BINARY(2048)) AND r.settled_at IS NULL LIMIT 1",
                binding.getBindingId(),
                binding.getGeneration(),
                binding.getBindingId(),
                tenantId,
                tenantId,
                binding.getRequest().getScope().getWorkspaceId());
    }

    private static boolean childRunUnsettled(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        String tenantId = binding.getRequest().getScope().getTenantId();
        // 【補足】バインディングを複数 Session で共有する方式なら、そのバインディング上の全所有 Session を
        // 列挙して 1 つずつ確認する。共有しない方式なら隔離キー = 唯一の Session ID だけを確認する。
        if (HarnessOwnership.sharesRuntimeSessions(binding.getRequest())) {
            // Guards run before any deletion, and a settled child run cannot reopen, so owners
            // whose Runtime Sessions a later visit removes were already settled.
            // どの削除よりも先にガードを確認し、一度確定した子実行は再び開かれない。したがって、
            // 後の走査で Runtime Session が削除される所有者はすでに確定済みである。
            List<String> owners = new ArrayList<>();
            try (var statement =
                    connection.prepareStatement(
                            "SELECT DISTINCT harness_session_id FROM ma_runtime_session"
                                    + " WHERE binding_id = ? AND runtime_generation = ? AND tenant_id = ?")) {
                statement.setQueryTimeout(10);
                statement.setString(1, binding.getBindingId());
                statement.setLong(2, binding.getGeneration());
                statement.setString(3, tenantId);
                try (var rows = statement.executeQuery()) {
                    while (rows.next()) {
                        owners.add(rows.getString("harness_session_id"));
                    }
                }
            }
            for (String owner : owners) {
                if (childRunUnsettled(connection, tenantId, owner)) {
                    return true;
                }
            }
            return false;
        }
        String sessionId = binding.getRequest().getIsolationKey();
        if (sessionId == null) {
            return false;
        }
        return childRunUnsettled(connection, tenantId, sessionId);
    }

    private static boolean childRunUnsettled(Connection connection, String tenantId, String sessionId)
            throws SQLException {
        try (var statement =
                connection.prepareStatement(
                        "SELECT tenant_id, session_id, parent_session_id, parent_child_run_id FROM"
                            + " ma_session WHERE tenant_id = ? AND session_id = ?")) {
            statement.setQueryTimeout(10);
            statement.setString(1, tenantId);
            statement.setString(2, sessionId);
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !tenantId.equals(rows.getString("tenant_id"))
                        || !sessionId.equals(rows.getString("session_id"))) {
                    return false;
                }
                // 【補足】判定:
                //   - 親も子実行 ID も無い → ルート Session なので子実行の確定待ちは無い（false）
                //   - 片方だけ有る → 系譜が壊れている／作成途中なので安全側に倒して保持（true）
                //   - 両方有る → 親 Session 側の child_run レコードが確定済み（settled）でなければ保持
                String parent = rows.getString("parent_session_id");
                String run = rows.getString("parent_child_run_id");
                if (parent == null && run == null) {
                    return false;
                }
                if (parent == null || run == null) {
                    return true;
                }
                // Lineage precedes warm; a canonical terminal run cannot reopen its identity repair
                // debt.
                // 系譜の確認をウォーム状態の確認より先に行う。正規の終端状態に達した実行には、識別情報の修復
                // 待ちが再び生じることはない。
                return !exists(connection, SETTLED_CHILD_RUN_SQL, tenantId, parent, run, run);
            }
        }
    }

    // 【補足】個々のツール実行記録が、出力キャプチャ（ma_output_capture）から参照されていれば保持する。
    @Override
    public boolean executionReferenced(Connection connection, String executionCallId)
            throws SQLException {
        return exists(
                connection,
                "SELECT 1 FROM ma_output_capture WHERE execution_call_id = ? LIMIT 1",
                executionCallId);
    }

    private static byte[] identity(String value) {
        return value == null ? null : value.getBytes(StandardCharsets.UTF_8);
    }

    // 【補足】SQL が 1 行でも返すかどうか。全クエリに 10 秒のタイムアウトを付け、保持処理が長時間ブロックされるのを防ぐ。
    private static boolean exists(Connection connection, String sql, Object... parameters)
            throws SQLException {
        try (var statement = connection.prepareStatement(sql)) {
            statement.setQueryTimeout(10);
            for (int index = 0; index < parameters.length; index++) {
                statement.setObject(index + 1, parameters[index]);
            }
            try (var rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }
}
