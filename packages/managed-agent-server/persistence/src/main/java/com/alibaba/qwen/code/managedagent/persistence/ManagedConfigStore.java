package com.alibaba.qwen.code.managedagent.persistence;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.springframework.jdbc.core.JdbcTemplate;
// 【補足】このファイルの役割: Session の「設定インストール（config_install）」操作が未決着のまま
// 残っていないかを確認するガード。ホスト型 MCP 設定（ManagedMcpSettings.RECORD_ID = "hosted-mcp-settings"）
// の DOMAIN レコードが ma_session_record に settled_at = NULL で残っている間は、設定の整合を取る
// （reconcile）までその Session への他操作を止める。
// 主な呼び出し元: AgentSessionCommands、ManagedExtensionAgentLaunch、JournalLifecycleAuthorization、
// JdbcWakeRecoveryStore（起床・復旧の対象から外す判定）。
// 【補足】private コンストラクタだけを持つ final クラスで、Java のユーティリティクラスと同じく static メソッド専用。
final class ManagedConfigStore {
    private ManagedConfigStore() { }
    // 【補足】未決着の設定操作があれば HTTP 409（session_config_recovery_required）を投げる。
    // blocked() の SELECT ... FOR UPDATE は呼び出し元のトランザクション内で行ロックを取るため、
    // 確認から後続の書き込みまでの間に設定操作の状態が変わらない。
    public static void requireOpen(JdbcTemplate jdbc, String tenantId, String sessionId) {
        if (blocked(jdbc, tenantId, sessionId)) {
            throw new ManagedAgentException(409,
                    "session_config_recovery_required", "The Session configuration operation must be reconciled first.");
        }
    }

    // 【補足】例外を投げずに真偽値で返す版。true = 未決着（settled_at IS NULL）の config_install レコードがある。
    // FOR UPDATE なので、トランザクション外で呼ぶとロックがすぐ解放され意味が薄い点に注意。
    public static boolean blocked(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return !jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id=?"
                + " AND session_id=? AND record_kind='DOMAIN' AND domain='config_install' AND record_id=?"
                + " AND settled_at IS NULL LIMIT 1 FOR UPDATE", tenantId, sessionId, ManagedMcpSettings.RECORD_ID).isEmpty();
    }
}
