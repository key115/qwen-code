package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ネイティブジャーナルスナップショット（拡張機能の writer が公開する、ジャーナルの
// ある時点の状態を表すスナップショット。ManagedNativeJournalSnapshots）の所有参照が、セッションの恒久退役時に
// ManagedSessionRetirementStore.deleteOwnerBatch() で「上限付きのバッチ」で少しずつ解放されることを検証する。
class ManagedNativeSnapshotRetirementTest {
    // 【補足】retiring / protected の 2 セッションにスナップショットを 2 つずつ公開（retiring 側の参照は計 4 件になる）し、retiring だけ退役させる。
    // バッチサイズ 1 で実行すると、参照数が 4 → 3 → 2 → 1 → 0 と 1 件ずつ減ることを確認し、
    // 最後に protected のスナップショットは問題なく読めることを確認する（他セッションを巻き込まない）。
    @Test
    void permanentRetirementReleasesNativeOwnersInBoundedBatchesOnlyForItsSession() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:native-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var snapshots = new ManagedNativeJournalSnapshots(jdbc, sessions, new ObjectMapper());
        for (String session : java.util.List.of("retiring", "protected")) {
            tx.executeWithoutResult(status -> new ExtensionRecordJournal(sessions, "tenant", "workspace", session).open());
            for (String id : java.util.List.of("one", "two")) {
                tx.executeWithoutResult(status -> snapshots.publish("tenant", session, "extension-writer-token-0123456789",
                        new ManagedNativeJournalSnapshots.PublishRequest("workspace", "writer-extension", 1, id, 1, 0, null)));
            }
        }
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?", "tenant", "retiring");
        String scope = ManagedSessionStore.sessionScopeKey("tenant", "retiring");
        for (int remaining = 4; remaining > 0; remaining--) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                    + " AND owner_kind = 'NATIVE_SNAPSHOT'", Long.class, "tenant", "retiring")).isEqualTo(remaining);
            Boolean deleted = tx.execute(status -> ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, "tenant", "retiring", 1));
            assertThat(deleted).isTrue();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                + " AND owner_kind = 'NATIVE_SNAPSHOT'", Long.class, "tenant", "retiring")).isZero();
        assertThat(snapshots.read("tenant", "workspace", "protected", "extension-writer-token-0123456789", "two")
                .snapshot().coveredJournalRevision()).isEqualTo(1);
    }
}
