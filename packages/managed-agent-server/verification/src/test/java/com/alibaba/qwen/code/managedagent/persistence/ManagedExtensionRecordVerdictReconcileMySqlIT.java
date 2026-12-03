package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import java.sql.Connection;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * The RR witness of the verdict/mint seam: under REPEATABLE READ the committing transaction's
 * snapshot is established by its ordinary reads long before the verdict's row lock, so a lineage
 * read must itself be a locking read to see a mint committed after that snapshot. A plain read
 * misses it on actual InnoDB (R23's production topology); READ COMMITTED and the H2 controls could
 * never show the miss. The race is driven with two live connections: no synthetic read the
 * production path lacks.
 *
 * 日本語
 * 「判定（verdict）」と「子セッションの作成（mint）」の境目を REPEATABLE READ（RR）で確かめる証人テスト。
 * RR では、コミットしようとするトランザクションのスナップショットは、判定が行ロックを取るよりずっと前の
 * 通常の読み取りの時点で確立してしまう。そのため、スナップショット確立後にコミットされた作成を見るには、
 * 系譜（lineage）の読み取り自体をロック付き読み取りにしなければならない。通常の読み取りでは実際の InnoDB
 * （R23 の本番構成）で見落とす。READ COMMITTED や H2 の対照実験ではこの見落としは決して再現できない。
 * 競合は 2 本の実接続で起こしており、本番経路に無い人工的な読み取りは入れていない。
 *
 * 【補足】このファイルの役割: 子エージェント実行（child_run）が「一度も開始されなかった」と判定して記録する
 * JdbcManagedExtensionRecordStore.reconcileNeverStartedVerdict() が、判定の直前に別接続で子セッションが
 * 作成（コミット）されていた場合に、それを見落とさず child_run_lineage_minted で拒否することを実 MySQL で検証する。
 * 見落とすと「実際には起動した子エージェント」を「未起動」と誤記録し、結果の取りこぼしや二重実行につながる。
 */
class ManagedExtensionRecordVerdictReconcileMySqlIT {
    private static final String TENANT = "tenant-rr";
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void theVerdictSeesAMintCommittedAfterTheSnapshotOnRepeatableRead() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            ManagedSchema.initialize(source);
            JdbcTemplate shared = new JdbcTemplate(source);
            String parent = UUID.randomUUID().toString();
            String runId = "run-" + UUID.randomUUID();
            try {
                shared.update(
                        "INSERT INTO ma_session (tenant_id,"
                                + " session_id, agent_id, status, gmt_create,"
                                + " gmt_modified) VALUES (?, ?, 'qwen-code',"
                                + " 'ACTIVE', 1, 1)",
                        TENANT,
                        parent);
                shared.update(
                        "INSERT INTO ma_session_record"
                                + " (tenant_id,"
                                + " workspace_id, session_id, domain, record_id,"
                                + " operation_id, revision,"
                                + " record_resource_id, task_kind, task_state,"
                                + " delivery_target, delivery_state, gmt_create)"
                                + " VALUES (?, 'workspace', ?, 'child_run',"
                                + " ?, 'h', 1, 'res-x', 'child_agent', 'running',"
                                + " 'session', 'planned', 1)",
                        TENANT,
                        parent,
                        runId);
                String childId = "child-" + UUID.randomUUID();
                // 【補足】gate = 判定を行う側の接続（RR・手動コミット）、mint = 子セッションを作る側の接続。
                // 手順: gate で通常読み取り（スナップショット確立）→ mint で子セッションを INSERT してコミット
                // → gate の通常読み取りでは子セッションが 0 件に見える（RR の性質）ことを確認
                // → それでも reconcileNeverStartedVerdict は（ロック付き読み取りで）子セッションを見つけて拒否する。
                try (Connection gate = source.getConnection();
                        Connection mint = source.getConnection()) {
                    gate.setAutoCommit(false);
                    gate.setTransactionIsolation(Connection.TRANSACTION_REPEATABLE_READ);
                    mint.setAutoCommit(false);
                    JdbcTemplate gateJdbc =
                            new JdbcTemplate(new SingleConnectionDataSource(gate, true));
                    JdbcTemplate mintJdbc =
                            new JdbcTemplate(new SingleConnectionDataSource(mint, true));
                    try {
                        JdbcManagedExtensionRecordStore records =
                                new JdbcManagedExtensionRecordStore(gateJdbc);
                        // The production ordinary reads ahead of the commit:
                        // the transaction snapshot is established here.
                        // コミット前の本番どおりの通常の読み取り。トランザクションのスナップショットはここで確立
                        // する。
                        gateJdbc.queryForObject(
                                "SELECT COUNT(*) FROM" + " ma_session_record", Long.class);
                        // The mint lands only after that snapshot.
                        // 新規作成がコミットされるのは、そのスナップショットの後である。
                        mintJdbc.update(
                                "INSERT INTO ma_session"
                                        + " (tenant_id, session_id, agent_id,"
                                        + " status, gmt_create, gmt_modified,"
                                        + " parent_session_id,"
                                        + " parent_child_run_id) VALUES (?, ?,"
                                        + " 'qwen-code', 'ACTIVE', 1, 1, ?, ?)",
                                TENANT,
                                childId,
                                parent,
                                runId);
                        mint.commit();
                        assertThat(
                                        gateJdbc.queryForObject(
                                                "SELECT COUNT(*) FROM ma_session WHERE tenant_id=?"
                                                    + " AND parent_session_id=? AND"
                                                    + " parent_child_run_id=?",
                                                Integer.class,
                                                TENANT,
                                                parent,
                                                runId))
                                .isZero();
                        assertThatThrownBy(
                                        () ->
                                                records.reconcileNeverStartedVerdict(
                                                        TENANT,
                                                        parent,
                                                        "child_run",
                                                        runId,
                                                        verdict(null)))
                                .isInstanceOfSatisfying(
                                        ManagedAgentException.class,
                                        error ->
                                                org.assertj.core.api.Assertions.assertThat(
                                                                error.getCode())
                                                        .isEqualTo("child_run_lineage_minted"));
                    } finally {
                        gate.rollback();
                        mint.rollback();
                    }
                }
            } finally {
                shared.update(
                        "DELETE FROM ma_session" + " WHERE tenant_id = ? AND session_id = ?",
                        TENANT,
                        parent);
                shared.update(
                        "DELETE FROM ma_session"
                                + " WHERE tenant_id = ? AND parent_session_id = ?"
                                + " AND parent_child_run_id = ?",
                        TENANT,
                        parent,
                        runId);
                shared.update(
                        "DELETE FROM ma_session_record"
                                + " WHERE tenant_id = ? AND session_id = ?"
                                + " AND domain = 'child_run' AND record_id = ?",
                        TENANT,
                        parent,
                        runId);
            }
        }
    }

    // 【補足】「子エージェントは失敗、実行は未開始が証明済み（not_started_proven）」という判定レコードを作る。
    // namedId を渡すと、判定に子セッション ID を明示する（このテストでは null で未指定）。
    private static JsonNode verdict(String namedId) {
        var record = JSON.createObjectNode();
        record.put("kind", "child_agent");
        if (namedId != null) {
            record.put("childSessionId", namedId);
        }
        record.putObject("run").put("state", "failed").put("execution", "not_started_proven");
        return record;
    }
}
