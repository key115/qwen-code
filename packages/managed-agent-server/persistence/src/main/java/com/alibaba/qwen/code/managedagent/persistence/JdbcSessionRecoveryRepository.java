package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.SessionRecoveryRepository;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.List;

// 【補足】このファイルの役割: SessionRecoveryRepository（contracts モジュールのインターフェース）の JDBC 実装。
// control-plane の SessionRecoveryService.inspect() から呼ばれ、セッションが「再開可能か／復旧中か／運用者対応が必要か」を
// 判断するための材料を MySQL のテーブル（ma_session_head, ma_turn, ma_session_record, ma_resource 等）から読む。
// 読み取り専用で、書き込みは一切しない。JdbcTemplate は Spring の JDBC ヘルパー（"managedJdbcTemplate" という名前の Bean を注入）。
@Repository
public class JdbcSessionRecoveryRepository implements SessionRecoveryRepository {
    private final JdbcTemplate jdbc;
    public JdbcSessionRecoveryRepository(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) { this.jdbc = jdbc; }

    // 【補足】MANAGED_SESSION 種別のヘッド行を HeadRecovery に変換して返す。
    // is_wake_pending 等は数値列なので != 0 で boolean 化し、wake_seal_parked_owner が "wake" なら
    // 「待機中のウェイクを含めて封印した」ことを表す。NULL を許す列は getObject(..., Long.class) で null のまま受け取る。
    @Override
    public List<HeadRecovery> heads(String tenantId, String sessionId) {
        return jdbc.query("SELECT recovery_status, recovery_detail_code, state,"
                        + " activation_phase, activation_head_revision, journal_revision,"
                        + " is_wake_pending, wake_head_revision, wake_seal_revision,"
                        + " wake_seal_background, wake_seal_parked_owner"
                        + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION'",
                (row, index) -> new HeadRecovery(row.getString("recovery_status"),
                        row.getString("recovery_detail_code"),
                        row.getString("state"),
                        row.getString("activation_phase"),
                        row.getObject("activation_head_revision", Long.class),
                        row.getObject("journal_revision", Long.class),
                        row.getInt("is_wake_pending") != 0,
                        row.getObject("wake_head_revision", Long.class),
                        row.getObject("wake_seal_revision", Long.class),
                        row.getInt("wake_seal_background") != 0,
                        "wake".equals(row.getString("wake_seal_parked_owner"))), tenantId, sessionId);
    }

    @Override
    public boolean hasUnsettledWork(String tenantId, String sessionId) {
        return hasUnsettledWork(tenantId, sessionId, false);
    }

    @Override
    public boolean hasUnsettledWork(String tenantId, String sessionId,
            boolean backgroundCertified) {
        // The cleanup arm is the debt scanner's own predicate: a REFERENCED
        // HOSTED_CLEANUP ref is an owed release whoever holds the writer.
        // runtime_state is non-null only while a projected run's Runtime
        // execution is live, so it names unsettled MCP, Hook, extension,
        // child and Monitor work without reading a record body.
        // The record and ref arms lead with (tenant_id, session_id), the prefix
        // of every index on those tables, and inspect() projects this onto
        // every ordinary read of a suspended Session.
        // 後処理の判定は未処理項目のスキャナーと同じ条件を使う。REFERENCED の HOSTED_CLEANUP 参照は、
        // 誰が書き込み権を持つかに関係なく未処理の解放を示す。runtime_state は投影された実行の Runtime
        // 処理が稼働中に限り非 null なので、本文を読まずに未確定の MCP、Hook、拡張機能、子、Monitor
        // の作業を見つけられる。記録・参照の両分岐で、各テーブルの全索引の先頭にある (tenant_id,
        // session_id) を使う。inspect() は中断した Session の通常の読み取りすべてにこの結果を投影する。
        // 【補足】判定の流れ:
        // 1) 確定していないターン（ACCEPTED / RUNNING / CANCELLING）があるか。
        // 2) backgroundCertified=true（封印時にバックグラウンド作業を証明済み）なら 1) だけで判定する。
        // 3) そうでなければ、実行中の Runtime 状態を持つ DOMAIN 記録、または未解放の HOSTED_CLEANUP 参照も OR で調べる。
        String turns = "SELECT EXISTS(SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING'))";
        if (backgroundCertified) {
            return Boolean.TRUE.equals(jdbc.queryForObject(turns, Boolean.class, tenantId, sessionId));
        }
        return Boolean.TRUE.equals(jdbc.queryForObject(
                turns
                        + " OR EXISTS(SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_kind = 'DOMAIN' AND runtime_state IS NOT NULL)"
                        + " OR EXISTS(SELECT 1 FROM ma_resource_ref r JOIN ma_resource m"
                        + " ON m.tenant_id = r.tenant_id AND m.session_id = r.session_id"
                        + " AND m.resource_id = r.resource_id WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.owner_kind = 'HOSTED_CLEANUP' AND m.state = 'REFERENCED')",
                Boolean.class, tenantId, sessionId, tenantId, sessionId, tenantId, sessionId));
    }

    // 【補足】Harness 由来（source_key あり）の終端イベントがあるかを調べる。コントロールプレーンが自分で書いた
    // 終端イベント（source_key が NULL）は除外される。
    @Override
    public boolean hasNativeTerminal(String tenantId, String sessionId, String turnId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND stream_kind = 'SESSION' AND is_terminal = 1"
                        + " AND source_key IS NOT NULL)",
                Boolean.class, tenantId, sessionId, turnId));
    }

    // 【補足】「初期ターンではない」ターン数。単に取り消されただけで送信も Harness 処理もされていないターンは数えない。
    @Override
    public long nonInitialTurns(String tenantId, String sessionId) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND (status <> 'CANCELLED' OR is_submission_attempted = TRUE OR harness_event_epoch IS NOT NULL)",
                Long.class, tenantId, sessionId);
    }
}
