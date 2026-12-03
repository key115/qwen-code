package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedSchemaSessionStoreTest（H2 版のセッションストアのテスト）を継承し、dataSource() を
// 実 MySQL の専用 DB に差し替えて同じテストを実 MySQL で実行する IT。継承したテスト群に加えて、
// MySQL の実行計画でしか確かめられない「履歴が増えてもメッセージ本文の読み取りコストが一定」という性能特性を検証する。
// jdbc / tx / store は親クラス（ManagedSchemaSessionStoreTest）の setup で用意されたものを使う。
public class ManagedSchemaSessionMySqlIT extends ManagedSchemaSessionStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void removeOwnedDatabase() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】手順:
    //   1. 70,000 文字のテキストを持つメッセージを作り具体化する（本文は別リソースとして ma_resource に保存される）
    //   2. 同じセッションに無関係な履歴（操作行とリソース行）を 1,000 件積み、本文リソースを読む SQL の実行計画を取る
    //   3. 履歴を 10,000 件まで増やしても、走査行数が変わらないことを確認する
    //   4. メッセージ一覧（前向き・後ろ向き）が対象の 1 件だけを正しく返すことも確認する
    @Test
    void tenfoldHistoryKeepsMessageBodyReadsBounded() {
        var session =
                jdbc.queryForMap(
                        "SELECT tenant_id, session_id FROM ma_session WHERE session_kind ="
                            + " 'PUBLIC'");
        String tenant = (String) session.get("tenant_id");
        String id = (String) session.get("session_id");
        tx.executeWithoutResult(
                status -> {
                    store.appendPublicEventIfAbsent(
                            tenant,
                            id,
                            "turn",
                            "item.output_text.delta",
                            Map.of("itemId", "item", "text", "x".repeat(70_000)),
                            false,
                            UUID.randomUUID().toString());
                    store.materializeNextBatch(tenant, id, 100);
                });
        String resource =
                jdbc.queryForObject(
                        "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND"
                            + " session_id = ?",
                        String.class,
                        tenant,
                        id);
        seedHistory(tenant, id, 0, 1000);
        String body =
                "SELECT inline_bytes, byte_length, sha256 FROM ma_resource WHERE tenant_id = ?"
                        + " AND session_id = ? AND resource_id = ?"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL";
        var reads = scanned(body, tenant, id, bodyResourceId(resource));
        seedHistory(tenant, id, 1000, 10_000);
        assertThat(scanned(body, tenant, id, bodyResourceId(resource)).scannedRows()).isEqualTo(reads.scannedRows());
        assertThat(tx.execute(status -> store.findMessagePage(tenant, id, null, 10, false)).items()).hasSize(1);
        var recent = tx.execute(status -> store.findMessagePage(tenant, id, null, 1, true));
        assertThat(recent.items()).hasSize(1);
        assertThat(recent.items().getFirst().itemId()).isEqualTo("item");
        assertThat(recent.hasMore()).isFalse();
        assertThat(recent.nextCursor()).isNull();
    }

    private static String bodyResourceId(String resourceRef) {
        return ManagedIdentityRef.decode(resourceRef.getBytes(StandardCharsets.US_ASCII)).get(2);
    }

    // 【補足】SQL の実行計画を取り、全表走査（table scan）でないこと、走査行数と実行前のページ読み取り数がともに 10 以下で、
    // かつどちらかは 0 より大きい（実際に何かを読んでいる＝計測が空振りしていない）ことを確認して返す。
    private ExecutedQueryPlan.Plan scanned(String sql, Object... arguments) {
        var plan = ExecutedQueryPlan.explain(jdbc, sql, arguments);
        assertThat(plan.tableScan()).as(plan.text()).isFalse();
        assertThat(plan.scannedRows()).as(plan.text()).isBetween(0L, 10L);
        assertThat(plan.preExecutionPageReads()).as(plan.text()).isBetween(0L, 10L);
        assertThat(plan.scannedRows() > 0 || plan.preExecutionPageReads() > 0)
                .as("Actual row or optimization-stage page reads: %s", plan.text()).isTrue();
        return plan;
    }

    // 【補足】[first, last) の範囲で、完了済みの RENAME 操作行と小さなコンテキストリソース行を 1 件ずつバッチ INSERT する。
    // 同じセッションに属する無関係なデータを大量に作り、本文の読み取りがそれに引きずられないかを試すための「ノイズ」。
    private void seedHistory(String tenant, String session, int first, int last) {
        List<Object[]> operations = new ArrayList<>();
        List<Object[]> resources = new ArrayList<>();
        byte[] bytes = "history".getBytes(StandardCharsets.UTF_8);
        String digest = WorkspaceEvidenceResources.digest(bytes);
        for (int i = first; i < last; i++) {
            String identity = "history-" + i;
            operations.add(
                    new Object[] {
                        ManagedIdentityRefs.operationRef("RENAME", tenant, "SESSION", session, session, identity),
                        "SESSION",
                        session,
                        identity,
                        tenant,
                        session,
                        session,
                        "digest",
                        "{}",
                        1,
                        1
                    });
            resources.add(
                    new Object[] {
                        tenant,
                        session,
                        identity,
                        bytes.length,
                        digest,
                        bytes,
                        identity
                    });
        }
        jdbc.batchUpdate(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                    + " operation_id, operation_kind, tenant_id, session_id, target_kind,"
                    + " target_id, request_digest, request_json, state, phase, delivery_state,"
                    + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, 'RENAME', ?, ?, 'SESSION', ?,"
                    + " ?, ?, 'COMPLETED', 'COMPLETED', 'COMPLETED', ?, ?)",
                operations);
        jdbc.batchUpdate(
                "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create) VALUES (?, ?, ?, 'managed-context', 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ")",
                resources);
    }
}
