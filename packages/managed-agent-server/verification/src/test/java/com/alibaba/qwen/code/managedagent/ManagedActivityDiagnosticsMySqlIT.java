package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedActivityDiagnosticsTest の全テストを、H2 ではなく実 MySQL で再実行する統合テスト（IT）。
// 親クラスの dataSource() をオーバーライドし、テストごとに分離されたスキーマを持つ
// IsolatedManagedSchemaMySqlTestDatabase を使う。JUnit は親クラスの @Test も継承して実行するため、
// 同じ検証を DB 製品ごとに二重に回せる（H2 の MySQL 互換モードでは再現しない差異を拾うため）。
// 加えて MySQL 固有の検証として、アクティビティ一覧の SQL が想定インデックスを使うかを EXPLAIN で確認する。
class ManagedActivityDiagnosticsMySqlIT extends ManagedActivityDiagnosticsTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】キーセットページング（keyset pagination: 「前ページ最後の (gmt_create, record_id) より前」で
    // 次ページを取る方式）の読み取りクエリが、idx_ma_record_session_delivery インデックスで並び順まで
    // 満たせることを検証する。filesort（メモリ/ディスク上での並べ替え）が発生すると、記録が増えるほど遅くなる。
    @Test
    void activityIndexSupportsSessionDomainKeysetReads() {
        var jdbc = new org.springframework.jdbc.core.JdbcTemplate(database.source());
        var plan = jdbc.queryForList("EXPLAIN SELECT record_resource_id, gmt_create, record_id FROM ma_session_record"
                + " WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = ? AND delivery_state IS NULL"
                + " ORDER BY gmt_create DESC, record_id DESC LIMIT 512", "tenant", "session",
                "hosted_tool_diagnostic");
        assertThat(plan).hasSize(1);
        // possible_keys still lists the index even when the planner chooses
        // another one plus a filesort, so pin the chosen key and the absence
        // of a filesort instead.
        // プランナーが別のインデックスと filesort を選んでも、possible_keys には対象インデックスが残る。
        // そのため、実際に選択したキーと filesort がないことを確認する。
        assertThat(String.valueOf(plan.getFirst().get("key"))).isEqualTo("idx_ma_record_session_delivery");
        assertThat(String.valueOf(plan.getFirst().get("Extra"))).doesNotContain("Using filesort");
    }
}
