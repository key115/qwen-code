package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Map;

import static com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore.HARNESS_ACTION_PARKED;
import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: 「承認待ち（permission）でパーク（park＝一時退避）されたターン」の DB 上の状態を
// 読み取り・検証するテスト用ヘルパー。HostedExtensionsIT と HostedPublicWorkspaceIT から使われる。
// パークとは、ツール実行の承認を待つ間 Harness（エージェント実行プロセス）を解放し、
// ターンを RUNNING のまま DB に封印（SEALED）しておく仕組み。承認応答が来たら別の Harness で再開できる。
// record は Java 16+ の不変データクラス（フィールド・コンストラクター・equals 等が自動生成される）。
record HostedParkedAction(String promptId, String actionId, long writerGeneration) {
    // 【補足】ma_turn（ターン）・ma_session_head（セッションのジャーナル先頭）・ma_session_record（ACTION 行）を
    // 結合し、パーク状態の不変条件を確認してから、後の検証に使う ID と writer_generation を返す。
    // 主な条件: ターンは RUNNING かつ error_code=HARNESS_ACTION_PARKED、ディスパッチ所有者（lease）なし、
    // ヘッドは SEALED / released、封印時のリビジョンと再試行時刻がターン側と一致、アクションは requested のまま。
    // 呼び出し側は waitFor() で、この条件が成立するまで繰り返し呼ぶ。
    static HostedParkedAction read(JdbcTemplate jdbc, String tenant, String session, String turn) {
        var rows = jdbc.queryForList("""
                SELECT t.status, t.prompt_id, t.error_code, t.retry_count, t.retry_after,
                       t.dispatch_owner, t.dispatch_lease_until,
                       h.state, h.activation_phase, h.writer_generation, h.journal_revision,
                       h.wake_seal_revision, h.wake_seal_parked_prompt_id, h.wake_seal_parked_until,
                       a.action_id, a.state AS action_state
                FROM ma_turn t
                JOIN ma_session_head h ON h.tenant_id = t.tenant_id AND h.harness_session_id = t.session_id
                    AND h.head_kind = 'MANAGED_SESSION'
                JOIN ma_session_record a ON a.tenant_id = t.tenant_id AND a.session_id = t.session_id
                    AND a.prompt_id = t.prompt_id AND a.record_kind = 'ACTION'
                WHERE t.tenant_id = ? AND t.session_id = ? AND t.turn_id = ?
                """, tenant, session, turn);
        assertThat(rows).as("Turn with its journal head and original Action").hasSize(1);
        var row = rows.getFirst();
        assertThat(row).containsEntry("status", "RUNNING").containsEntry("error_code", HARNESS_ACTION_PARKED)
                .containsEntry("state", "SEALED").containsEntry("activation_phase", "released")
                .containsEntry("action_state", "requested")
                .containsEntry("dispatch_owner", null).containsEntry("dispatch_lease_until", null)
                .containsEntry("wake_seal_parked_prompt_id", row.get("prompt_id"));
        assertThat(row.get("journal_revision")).isEqualTo(row.get("wake_seal_revision"));
        assertThat(row.get("retry_after")).isEqualTo(row.get("wake_seal_parked_until"));
        assertThat(((Number) row.get("retry_after")).longValue()).isGreaterThan(System.currentTimeMillis());
        assertThat(((Number) row.get("retry_count")).intValue()).isZero();
        return new HostedParkedAction((String) row.get("prompt_id"), (String) row.get("action_id"),
                ((Number) row.get("writer_generation")).longValue());
    }

    // 【補足】API で取得したアクション JSON がパーク時と同じものか確かめ、
    // POST .../actions/{id}/responses に送る承認応答の本文を作る。
    // input_revision / policy_revision を返すのは、応答が「見た時点の内容」に対するものだと
    // サーバーが確認できるようにするため（古い表示への応答を弾く楽観的な整合性チェック）。
    Map<String, Object> response(JsonNode action, String option) {
        assertThat(action.path("id").asText()).isEqualTo(actionId);
        assertThat(action.path("kind").asText()).isEqualTo("permission");
        assertThat(action.path("state").asText()).isEqualTo("requested");
        return Map.of("kind", "permission", "option_id", option,
                "input_revision", action.path("input_revision").asLong(),
                "policy_revision", action.path("policy_revision").asText());
    }

    // 【補足】承認応答後、ターンが期待する終状態に落ち着いたことを確認する:
    // ターンは 1 件だけで同じ prompt_id のまま（新しいターンが作られていない）、アクションは requested 以外に決着、
    // 公開イベントの終端（turn.completed / failed / cancelled）はちょうど 1 つ、
    // writer_generation は 1 増えている（再開時に新しい書き手が 1 回だけ所有権を取った証拠）。
    void assertSettled(JdbcTemplate jdbc, String tenant, String session, String turn,
            String status, String terminalEvent) {
        var turns = jdbc.queryForList("""
                SELECT turn_id, status, prompt_id FROM ma_turn
                WHERE tenant_id = ? AND session_id = ?
                """, tenant, session);
        assertThat(turns).singleElement().satisfies(row ->
                assertThat(row).containsEntry("turn_id", turn).containsEntry("status", status)
                        .containsEntry("prompt_id", promptId));
        assertThat(jdbc.queryForList("""
                SELECT action_id, prompt_id, state FROM ma_session_record WHERE tenant_id = ? AND session_id = ?
                    AND record_kind = 'ACTION'
                """, tenant, session)).singleElement().satisfies(row -> {
                    assertThat(row).containsEntry("action_id", actionId).containsEntry("prompt_id", promptId);
                    assertThat(row.get("state")).isNotNull().isNotEqualTo("requested");
                });
        assertThat(jdbc.queryForList("""
                SELECT event_type FROM ma_public_event WHERE tenant_id = ? AND session_id = ? AND turn_id = ?
                    AND event_type IN ('turn.completed', 'turn.failed', 'turn.cancelled')
                """, String.class, tenant, session, turn)).containsExactly(terminalEvent);
        assertThat(jdbc.queryForObject("""
                SELECT writer_generation FROM ma_session_head
                WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'MANAGED_SESSION'
                """, Long.class, tenant, session)).isEqualTo(writerGeneration + 1);
    }
}
