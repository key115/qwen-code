package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ma_session テーブルの tool_profile 列（セッションが使えるツール群の
// 版付きプロファイル名、例: "hosted-workspace-files/1"）について、スキーマ初期化
// （ManagedSchema.initialize、runtime-broker 側の managedschema パッケージ）が
// 既定値をどう埋めるかを検証する単体テスト。
// 実 MySQL ではなく H2 インメモリ DB を MySQL 互換モード（MODE=MySQL）で使うため、外部 DB なしで高速に動く。
// ここで保証している性質が崩れると、既存セッションのツール権限が勝手に変わる（例: シェル実行を
// 許可したセッションがファイル操作のみに戻る）おそれがある。
class ManagedSessionToolProfileMigrationTest {
    // 【補足】検証内容:
    //   1. tool_profile 未指定で作ったセッションは、ワークスペース紐付けの有無（bound / unbound）に
    //      関わらず既定値 "hosted-workspace-files/1" が入る（＝既定値が行に固定される）。
    //   2. 明示的に設定した "hosted-workspace-shell/1" はそのまま保持される。
    //   3. approval_mode（ツール実行の承認モード）の既定値は "yolo"（承認なしで実行）である。
    //   4. ManagedSchema.initialize を 2 回目に呼んでも（サーバー再起動に相当）明示値は上書きされない
    //      ＝初期化処理が冪等（idempotent）であること。
    @Test
    void freshSessionsPinTheDefaultAndKeepExplicitProfiles() {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:tool-profile-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        // 【補足】テストごとに UUID 付きの別 DB 名を使い、他テストとデータが混ざらないようにする。
        // DB_CLOSE_DELAY=-1 は最後の接続が閉じても DB を破棄しない指定、DATABASE_TO_LOWER は
        // MySQL と同様に識別子を小文字扱いにする指定。
        ManagedSchema.initialize(source);
        var jdbc = new JdbcTemplate(source);
        for (String id : new String[] {"bound", "unbound", "explicit"}) {
            jdbc.update(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                        + " VALUES (?,?,?,?,?)",
                    "tenant",
                    id,
                    "qwen-code",
                    1,
                    1);
        }
        // 【補足】"bound" だけをワークスペースに紐付けた状態にする（紐付き有無で既定値が変わらないことの確認用）。
        jdbc.update(
                "UPDATE ma_session SET workspace_id=?, workspace_generation=1, workspace_storage_id=?,"
                        + " cwd_relative='.', context_config_ref=?, context_revision=1,"
                        + " workspace_config_ref=?, workspace_policy_ref=? WHERE session_id=?",
                "workspace", "storage", "context-profile", "workspace-config", "workspace-policy", "bound");
        jdbc.update(
                "UPDATE ma_session SET tool_profile=? WHERE session_id=?",
                "hosted-workspace-shell/1",
                "explicit");
        assertThat(profile(jdbc, "bound")).isEqualTo("hosted-workspace-files/1");
        assertThat(profile(jdbc, "unbound")).isEqualTo("hosted-workspace-files/1");
        assertThat(profile(jdbc, "explicit")).isEqualTo("hosted-workspace-shell/1");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT approval_mode FROM ma_session WHERE session_id=?",
                                String.class,
                                "bound"))
                .isEqualTo("yolo");
        // 【補足】再初期化（マイグレーションの再実行）でも明示値が既定値に戻されないことを確認する。
        ManagedSchema.initialize(source);
        assertThat(profile(jdbc, "explicit")).isEqualTo("hosted-workspace-shell/1");
    }

    // 【補足】指定セッションの tool_profile 列を読むだけの小さなヘルパー。
    private static String profile(JdbcTemplate jdbc, String id) {
        return jdbc.queryForObject(
                "SELECT tool_profile FROM ma_session WHERE session_id=?", String.class, id);
    }
}
