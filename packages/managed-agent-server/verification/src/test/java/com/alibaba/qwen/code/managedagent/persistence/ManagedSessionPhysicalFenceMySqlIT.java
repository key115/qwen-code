package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ManagedSessionPhysicalFenceTest（物理フェンス = セッションの書き込み凍結）の
// テストを本物の MySQL で再実行し、さらに MySQL 固有の挙動に依存する 2 ケースを追加する結合テスト。
// - REPEATABLE READ（MySQL InnoDB の既定分離レベル）のスナップショット越しに並行フェンスを見逃さないこと
// - 不正な Unicode（孤立サロゲート）が utf8mb4 変換で別のワークスペース ID に化けないこと
class ManagedSessionPhysicalFenceMySqlIT extends ManagedSessionPhysicalFenceTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】親クラスの rejectsAConcurrentFenceAfterRepeatableReadSnapshot() を MySQL 上で実行する。
    // 既に読み取りビュー（read view）を開いたトランザクションでも、後から別トランザクションが付けた
    // 凍結を「古いスナップショットのせいで見えない」まま書き込んでしまわないことを確認する。
    @Test
    void existingReadViewCannotHideAConcurrentPhysicalFreeze() {
        rejectsAConcurrentFenceAfterRepeatableReadSnapshot();
    }

    // 【補足】"\ud800" は対になる下位サロゲートがない不正な UTF-16 文字。MySQL が変換時に "?" などへ
    // 置き換えると、別のワークスペース名と同一視される恐れがある。acquireWriter() が例外で拒否し、
    // ma_session_head に行が 1 件も作られない（= 中途半端なデータが残らない）ことを確認する。
    @Test
    void malformedUnicodeCannotCollapseIntoAnotherWorkspaceIdentity() {
        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.acquireWriter(
                                                        "unicode-tenant",
                                                        "unicode-session",
                                                        "unicode-writer-token-0123456789abcdef",
                                                        new ManagedSessionStoreModels
                                                                .AcquireWriterRequest(
                                                                "\ud800", "writer", 60_000L))))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        org.assertj.core.api.Assertions.assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = ?",
                                Integer.class,
                                "unicode-tenant"))
                .isZero();
    }

    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }
}
