package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: セッションの恒久退役時の削除処理 ManagedSessionRetirementStore.deleteOwnerBatch() が、
// ホスト型モデルのコンテキスト使用量の観測記録（domain = hosted_context_usage のセッションレコード。
// 本人だけが見られる非公開の観測データ）も削除対象に含めていることを検証する単体テスト。
class ManagedModelContextRetentionTest {
    // 【補足】退役済みセッションに、使用量リソース（ma_resource）・それを指すセッションレコード・リソース参照（ma_resource_ref）を
    // 直接 INSERT しておき、1 バッチ実行すると、レコードと参照は消えるがリソース本体は残ることを確認する。
    // リソース本体は参照が外れた後に別の回収処理（GC）が消す設計のため、ここでは「参照を手放す」ところまでを検証している。
    @Test
    void existingRetirementReleasesThePrivateObservationAndItsResourceReference() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:model-context-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        byte[] body = "{}".getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                + " retired_at) VALUES ('tenant', 'session', 'qwen-code', 1, 1, 1)");
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id,"
                + " session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind,"
                + " inline_bytes, state, gmt_create) VALUES ('tenant', 'workspace', 'session',"
                + " 'resource', 'managed-hosted-model-usage', 1, 2, ?, 'MYSQL_INLINE', ?,"
                + " 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ")", "a".repeat(64), body);
        jdbc.update("INSERT INTO ma_session_record (record_kind,"
                + " tenant_id, workspace_id, session_id, domain, record_id, revision,"
                + " record_resource_id, gmt_create, settled_at, first_sequence) VALUES ('DOMAIN',"
                + " 'tenant', 'workspace', 'session', 'hosted_context_usage', 'latest', 2,"
                + " 'resource', 1, 2, 1)");
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref,"
                + " owner_revision, tenant_id, workspace_id, session_id, resource_id,"
                + " gmt_create) VALUES ('SESSION_RECORD', ?, 2, 'tenant', 'workspace',"
                + " 'session', 'resource', " + ManagedSchemaTime.SQL_NOW + ")",
                ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES,
                        "session", "hosted_context_usage", "latest"));

        var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        Boolean changed = transaction.execute(status -> ManagedSessionRetirementStore.deleteOwnerBatch(
                jdbc, "tenant", "session", 32));
        assertThat(changed).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind ="
                + " 'SESSION_RECORD'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(1);
    }
}
