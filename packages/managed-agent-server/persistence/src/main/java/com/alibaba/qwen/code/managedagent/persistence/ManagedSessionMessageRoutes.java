package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

import static com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ERROR_REJECTED;

// 【補足】このファイルの役割: Session 間メッセージ（親子 Session やピア Session への送信）の経路を
// 検証する小さなヘルパー。JdbcManagedExtensionRecordStore のメッセージ送信処理から呼ばれる。
// - lineage(): Session の親 Session ID と親側の子実行（child run）ID を取得する。
// - requirePrivateRoute(): 「本人専用（owner_only）」の Session から、別の所有者の Session や
//   共有 Session へ文脈が漏れないようにする。
final class ManagedSessionMessageRoutes {
    private ManagedSessionMessageRoutes() {
    }

    // 【補足】戻り値は {parent_session_id, parent_child_run_id} の 2 要素配列。Session が存在しなければ null。
    // 親を持たないルート Session の場合は要素が null になる。getFirst() は Java 21 の SequencedCollection の API。
    static String[] lineage(JdbcTemplate jdbc, String tenantId, String sessionId) {
        List<String[]> lineage = jdbc.query("SELECT parent_session_id,"
                        + " parent_child_run_id FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, row) -> new String[] {
                        result.getString("parent_session_id"),
                        result.getString("parent_child_run_id") },
                tenantId, sessionId);
        return lineage.isEmpty() ? null : lineage.getFirst();
    }

    static void requirePrivateRoute(JdbcTemplate jdbc, String tenantId, String sender, String target) {
        // 【補足】宛先がない（ブロードキャスト等）場合は検査不要。
        if (target == null) {
            return;
        }
        // 【補足】送信元 s が owner_only で、かつ宛先 t が「owner_only でしかも同じ所有者」でない場合に禁止する。
        // 所有者は owner_actor_key を優先し、未設定なら作成者（creator_actor_key）で比較する。
        // 送信元が owner_only でなければ行が返らず forbidden = false になる。
        boolean forbidden = !jdbc.queryForList("SELECT 1 FROM ma_session s WHERE s.tenant_id = ?"
                        + " AND s.session_id = ? AND s.owner_only = 1 AND NOT EXISTS (SELECT 1 FROM ma_session t"
                        + " WHERE t.tenant_id = s.tenant_id AND t.session_id = ? AND t.owner_only = 1"
                        + " AND COALESCE(t.owner_actor_key, t.creator_actor_key) = COALESCE(s.owner_actor_key, s.creator_actor_key))",
                Integer.class, tenantId, sender, target).isEmpty();
        if (forbidden) {
            throw new ManagedAgentException(409, ERROR_REJECTED,
                    "Personal Session context must remain with the same owner's private Sessions.");
        }
    }
}
