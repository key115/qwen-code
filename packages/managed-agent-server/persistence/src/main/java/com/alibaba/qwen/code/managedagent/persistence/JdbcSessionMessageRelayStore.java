package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.SessionMessageRelayStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

/**
 * H4d-b: the JDBC side of the session message relay — its V64 ledger plus the reads its worker
 * needs beyond the child result relay's: outbox entries over the delivery-pending index, one
 * record's committed delivery state in either journal, and a child Session's recorded lineage. The
 * ledger's classifications (`orphaned`, `unknown`) are terminal: they never represent delivery and
 * never authorize a second one.
 *
 * H4d-b の Session メッセージ中継の JDBC 側。V64 の台帳と、子の結果中継で使うものに加えて
 * ワーカーが必要とする読み取りを扱う。配送待ち索引のアウトボックス項目、どちらのジャーナルにも
 * あり得る記録のコミット済み配送状態、子 Session に記録された系譜を読む。台帳の分類 orphaned と
 * unknown は終端で、配送済みとみなさず2回目の配送も許可しない。
 */
@Repository
public class JdbcSessionMessageRelayStore
        implements SessionMessageRelayStore {
    /** The failed steps after which the relay gives an entry up. （中継が1項目の処理を打ち切るまでの段階の失敗回数。） */

    /** Over a ledger row `l` joined to its entry: the row still owes work —
     * none opened yet, or one neither classified nor past the attempt
     * bound. A sender that takes no further revision never lets the
     * give-up's own step land, so the bound is the only proof the entry
     * stops; the relay then owes it nothing but that give-up. The child
     * relay's hold on a child's own outbox and the send-order hold on a
     *
     * 台帳行 l とその項目を結合し、残務があるかを判定する。まだ行がない場合、または未分類で試行上限
     * を超えていない場合が該当する。以後改訂できない送信元では打ち切り時の更新も成立しないため、
     * 項目が進まないことを示す唯一の証拠は上限到達で、以降の中継の責務は打ち切りだけとなる。
     * この時点で子自身のアウトボックスに対する子中継の待機と、新しいメッセージの送信順待ちがともに
     * 終わる。
     * younger message both end here. */

    /** One outbox entry the delivery-pending index surfaced. H4e-b3 adds
     * the domain: command entries share every field and never collide
     *
     * 配送待ち索引で見つかったアウトボックス項目1件。H4e-b3 でドメインを追加した。コマンドの項目も全
     * フィールドを共有し、台帳全体で重複することのないようメッセージの ID と衝突しない。
     * with message ids, which would duplicate across the ledger. */

    /** One relay ledger row. （中継台帳の1行。） */

    /** A child Session's recorded lineage edge. （子 Session に記録された系譜上の親子関係。） */

    /** One outbox entry as committed now: its delivery and its body. （現在コミット済みのアウトボックス項目1件の配送状態と本文。） */

    /** The domains this ledger drives: H4d-b's channel and H4e-b3's.
     * この台帳が進めるドメイン。H4d-b のチャネルと H4e-b3 のチャネルである。
     */
    private static final List<String> DOMAINS = List.of("session_message",
            "session_command");

    // The entries still owing a handover. Only outbox entries reach these
    // states (a receipt opens accepted; a command receipt opens consumed),
    // and a terminal ledger row means the relay already finished with the
    // entry. The query's domain binds one channel: session_message, or
    // H4e-b3's session_command, which discovery drives independently.
    // まだ引き渡しを必要とする項目。これらの状態に達するのはアウトボックスの項目だけである。
    // 受領記録は accepted、コマンドの受領記録は consumed で始まる。台帳行が終端なら中継の作業は完了し
    // ている。クエリのドメインは、独立に探索する session_message または H4e-b3 の session_command
    // の一方に固定する。
    private static final String HANDOVER_SQL =
            "SELECT r.tenant_id, r.session_id, r.record_id, r.domain, r.delivery_state,"
                    + " r.record_resource_id"
                    + " FROM ma_session_record r"
                    + " LEFT JOIN ma_delivery l"
                    + " ON l.delivery_kind = 'SESSION_MESSAGE'"
                    + " AND l.tenant_id = r.tenant_id AND l.source_session_id = r.session_id"
                    + " AND l.delivery_id = r.record_id"
                    + " WHERE r.domain = ?"
                    + " AND r.delivery_state IN ('planned', 'accepting',"
                    + " 'unknown')"
                    + " AND (l.transport_state IS NULL OR l.transport_state NOT IN ('done',"
                    + " 'orphaned', 'unknown'))"
                    + " AND (l.available_at IS NULL OR l.available_at <= ?)"
                    + " AND (l.claim_until IS NULL OR l.claim_until <= ?"
                    + " OR l.claim_owner = ?)"
                    + " ORDER BY r.gmt_create, r.session_id, r.first_sequence,"
                    + " r.record_id LIMIT ?";

    // The entries handed over and waiting for their target to read them,
    // driven from the ledger's own (state, next_retry_at) index, so the
    // accepted entries that will never move again cost the scan nothing
    // and the waiting ones never crowd a new handover off the page. A row
    // still `relaying` over an accepted entry lost its advance after the
    // sender's step committed; it waits like a `delivered` one.
    // 引き渡しが済み、宛先が読むのを待つ項目。台帳自身の (state, next_retry_at) 索引から取得する。
    // 動かなくなった accepted 行は走査コストを生まず、待機中の行が新しい引き渡しをページから追い出さ
    // ない。accepted 項目に対して台帳が relaying のままなら、送信側の段階がコミットされた後に台帳更新
    // を失っているため delivered と同じように待つ。
    private static final String AWAITING_SQL =
            "SELECT r.tenant_id, r.session_id, r.record_id, r.domain, r.delivery_state,"
                    + " r.record_resource_id"
                    + " FROM ma_delivery l"
                    + " JOIN ma_session_record r"
                    + " ON r.tenant_id = l.tenant_id"
                    + " AND r.session_id = l.source_session_id"
                    + " AND r.domain = 'session_message'"
                    + " AND r.record_id = l.delivery_id"
                    + " WHERE l.delivery_kind = 'SESSION_MESSAGE' AND l.transport_state IN ('relaying', 'delivered')"
                    + " AND l.available_at <= ?"
                    + " AND (l.claim_until IS NULL OR l.claim_until <= ?"
                    + " OR l.claim_owner = ?)"
                    + " AND r.delivery_state = 'accepted'"
                    + " ORDER BY l.available_at, l.source_session_id,"
                    + " l.delivery_id LIMIT ?";

    private final JdbcTemplate jdbc;

    public JdbcSessionMessageRelayStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    /** The owed-work page for one worker: due, not terminal, and never
     * leased to another worker. Messages take their accepted reads from
     *
     * ワーカー1つの未処理作業ページ。期限到来済みで、終端でなく、他のワーカーにリースされていない
     * ものを対象とする。メッセージは受理済みの読み取りを待機キューから行う。コマンドは answered
     * で終了し、この読み取りを行わない。
     * the awaiting queue; commands never — their pass ends at answered. */
    public List<PendingMessage> findPendingMessages(String workerId, long now,
            int limit) {
        List<PendingMessage> page = new ArrayList<>(jdbc.query(
                HANDOVER_SQL, this::pending, "session_message", now, now,
                workerId, limit));
        page.addAll(jdbc.query(AWAITING_SQL, this::pending, now, now,
                workerId, limit));
        page.addAll(jdbc.query(HANDOVER_SQL, this::pending,
                "session_command", now, now, workerId, limit));
        return page;
    }

    private PendingMessage pending(ResultSet result, int row)
            throws SQLException {
        return new PendingMessage(result.getString("tenant_id"),
                result.getString("session_id"), result.getString("record_id"),
                result.getString("domain"),
                result.getString("delivery_state"),
                result.getString("record_resource_id"));
    }

    /** One outbox entry's delivery and body as committed now, for the
     * worker that claimed it: the page's own snapshot can be a revision
     *
     * 処理権を取ったワーカー用に、現在コミット済みのアウトボックス項目の配送状態と本文を読む。
     * ページのスナップショットは1リビジョン遅れていることがあり、そこに固定された宛先がまだなければ
     * 誤った本文を読むことになる。
     * behind, and a body without the target it fixed reads wrong. */
    public CurrentRecord currentRecord(String tenantId, String sessionId,
            String domain, String messageId) {
        List<CurrentRecord> rows = jdbc.query(
                "SELECT delivery_state, record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND record_id = ?",
                (result, row) -> new CurrentRecord(
                        result.getString("delivery_state"),
                        result.getString("record_resource_id")),
                tenantId, sessionId, domain, messageId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** One record's delivery state as committed now, in any journal. （いずれかのジャーナルにある記録1件の現在のコミット済み配送状態。） */
    public String deliveryState(String tenantId, String sessionId,
            String domain, String messageId) {
        List<String> rows = jdbc.query(
                "SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND record_id = ?",
                (result, row) -> result.getString("delivery_state"),
                tenantId, sessionId, domain, messageId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The lineage a child Session was created with, or null for a root. （子 Session の作成時の系譜。ルートなら null。） */
    public Lineage lineage(String tenantId, String sessionId) {
        List<Lineage> rows = jdbc.query("SELECT parent_session_id,"
                        + " parent_child_run_id FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND parent_session_id IS NOT NULL",
                (result, row) -> new Lineage(
                        result.getString("parent_session_id"),
                        result.getString("parent_child_run_id")),
                tenantId, sessionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** Whether an older command of the same sender is still unclassified:
     * one sender's commands pass strictly in order. Older is the sender's
     * own commit order — each outbound's first_sequence in its journal,
     * never its hashed id. The open window is the outbound's
     * planned/accepting span, on an unclassified row or before discovery
     * has opened one — a terminal record never blocks again, whatever row
     * state its last step left, and a terminal row never blocks again,
     *
     * 同じ送信元の先行コマンドに未分類のものがあるかを調べ、必ず送信順どおりに進める。
     * 順序はハッシュ ID でなく、各送信コマンドのジャーナル上の first_sequence、すなわち送信元の
     * コミット順に基づく。対象は planned から accepting までの間で、台帳行がまだないか未分類の場合で
     * ある。記録が終端なら最後の段階で台帳行がどの状態になったかを問わず妨げにならず、台帳行が終端
     * でも記録の内容によらず妨げにならない。
     * whatever the record says. */
    public boolean olderOpenCommand(String tenantId, String senderSessionId,
            String commandId) {
        return !jdbc.query("SELECT 1 FROM"
                        + " ma_session_record r"
                        + " JOIN ma_session_record c"
                        + " ON c.tenant_id = r.tenant_id"
                        + " AND c.session_id = r.session_id"
                        + " AND c.domain = r.domain"
                        + " AND c.record_id = ?"
                        + " LEFT JOIN ma_delivery l"
                        + " ON l.delivery_kind = 'SESSION_MESSAGE' AND l.source_scope_id = ? AND l.tenant_id = r.tenant_id"
                        + " AND l.source_session_id = r.session_id"
                        + " AND l.delivery_id = r.record_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.domain = 'session_command'"
                        + " AND r.first_sequence < c.first_sequence"
                        + " AND r.delivery_state IN ('planned', 'accepting')"
                        + " AND (l.transport_state IS NULL"
                        + " OR l.transport_state NOT IN ('done', 'unknown', 'orphaned'))"
                        + " LIMIT 1",
                (result, row) -> result.getInt(1), commandId, ManagedSchemaKeys.identity(senderSessionId), tenantId,
                senderSessionId).isEmpty();
    }

    /** The record resource ids of a sender's messages older than this one,
     * by its own commit order, that still owe their handover or receipt:
     * planned, accepting or unknown, on a ledger row still owing work
     * ({@link #LEDGER_OWES_WORK}). The relay keeps the ones to the same run
     *
     * 送信元のコミット順でこのメッセージより古く、なお引き渡しまたは受領待ちのメッセージの記録
     * リソース ID。状態が planned、accepting または unknown で、台帳行にも作業が残るもの
     * （LEDGER_OWES_WORK）が対象である。うち同じ実行に宛てたものを中継が優先する。
     * ahead of it. */
    public List<String> olderOwedMessages(String tenantId,
            String senderSessionId, String messageId) {
        return jdbc.query("SELECT r.record_resource_id FROM"
                        + " ma_session_record r"
                        + " JOIN ma_session_record c"
                        + " ON c.tenant_id = r.tenant_id"
                        + " AND c.session_id = r.session_id"
                        + " AND c.domain = r.domain"
                        + " AND c.record_id = ?"
                        + " LEFT JOIN ma_delivery l"
                        + " ON l.delivery_kind = 'SESSION_MESSAGE' AND l.source_scope_id = ? AND l.tenant_id = r.tenant_id"
                        + " AND l.source_session_id = r.session_id"
                        + " AND l.delivery_id = r.record_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.domain = 'session_message'"
                        + " AND r.first_sequence < c.first_sequence"
                        + " AND r.delivery_state IN ('planned', 'accepting', 'unknown')"
                        + " AND " + LEDGER_OWES_WORK,
                (result, row) -> result.getString("record_resource_id"), messageId,
                ManagedSchemaKeys.identity(senderSessionId), tenantId, senderSessionId);
    }

    /** Insert-or-claim: returns the row this worker now owns, or null when
     *
     * 行を挿入または取得し、このワーカーが所有するようになった行を返す。有効な別の処理権があれば
     * null。
     * another live claim holds it. */
    public MessageRow claim(String tenantId, String senderSessionId,
            String messageId, String owner, long leaseUntil, long now) {
        jdbc.update("INSERT IGNORE INTO ma_delivery (delivery_kind, tenant_id, source_scope_id,"
                        + " source_session_id, delivery_id, payload_json, transport_state, reception_state,"
                        + " consumption_state, claim_owner, claim_until, available_at, gmt_create, gmt_modified)"
                        + " VALUES ('SESSION_MESSAGE', ?, ?, ?, ?, '{\"version\":1}', 'relaying', 'pending',"
                        + " 'pending', ?, ?, ?, ?, ?)",
                tenantId, ManagedSchemaKeys.identity(senderSessionId), senderSessionId, messageId, owner, leaseUntil, now, now, now);
        int claimed = jdbc.update("UPDATE ma_delivery SET claim_owner = ?, claim_until = ?,"
                        + " claim_generation = claim_generation + 1, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND (claim_owner = ? OR claim_until < ?)",
                owner, leaseUntil, now, tenantId, ManagedSchemaKeys.identity(senderSessionId), messageId, owner, now);
        return claimed == 1 ? find(tenantId, senderSessionId, messageId) : null;
    }

    public MessageRow find(String tenantId, String senderSessionId, String messageId) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.DELIVERY.columns() + " FROM ma_delivery WHERE source_scope_id = ?"
                        + " AND delivery_kind = 'SESSION_MESSAGE' AND tenant_id = ? AND source_session_id = ?"
                        + " AND delivery_id = ?",
                (result, index) -> new MessageRow(result.getString("tenant_id"), result.getString("source_session_id"),
                        result.getString("delivery_id"), result.getString("target_session_id"),
                        result.getString("transport_state"), result.getString("claim_owner"),
                        result.getLong("claim_until"), result.getInt("attempt_count"), result.getLong("available_at"),
                        result.getString("last_error"), result.getLong("claim_generation")),
                ManagedSchemaKeys.identity(senderSessionId), tenantId, senderSessionId, messageId)
                .stream().findFirst().orElse(null);
    }

    public void advance(MessageRow row, String owner, String state, String targetSessionId,
            long nextRetryAt, long leaseUntil, long now) {
        if (!List.of("relaying", "delivered").contains(state)) {
            throw new IllegalArgumentException("Unknown message delivery state " + state);
        }
        jdbc.update("UPDATE ma_delivery SET transport_state = ?, target_session_id = ?, attempt_count = ?,"
                        + " reception_state = CASE WHEN ? = 'delivered' THEN 'accepted' ELSE reception_state END,"
                        + " available_at = ?, claim_until = ?, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                state, targetSessionId, Math.max(row.attempts(), 0), state, nextRetryAt, leaseUntil, now,
                row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()), row.messageId(), owner, row.claimGeneration(), now);
    }

    public void scheduleRetry(MessageRow row, String owner, long nextRetryAt, long leaseUntil, long now) {
        jdbc.update("UPDATE ma_delivery SET available_at = ?, claim_until = ?, gmt_modified = ?"
                        + " WHERE delivery_kind = 'SESSION_MESSAGE' AND tenant_id = ? AND source_scope_id = ?"
                        + " AND delivery_id = ? AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                nextRetryAt, leaseUntil, now, row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()),
                row.messageId(), owner, row.claimGeneration(), now);
    }

    public void defer(MessageRow row, String owner, long nextRetryAt, String lastError, long leaseUntil, long now) {
        jdbc.update("UPDATE ma_delivery SET attempt_count = ?, available_at = ?, last_error = ?,"
                        + " claim_until = ?, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                row.attempts() + 1, nextRetryAt, StringUtils.truncate(lastError, 1024), leaseUntil, now,
                row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()), row.messageId(), owner, row.claimGeneration(), now);
    }

    public void classify(MessageRow row, String owner, String state, String lastError, long now) {
        if (!List.of("done", "orphaned", "unknown").contains(state)) {
            throw new IllegalArgumentException("Unknown message delivery classification " + state);
        }
        jdbc.update("UPDATE ma_delivery SET transport_state = ?, claim_owner = NULL, claim_until = NULL,"
                        + " consumption_state = CASE WHEN ? = 'done' THEN 'consumed' ELSE consumption_state END,"
                        + " last_error = ?, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                state, state, StringUtils.truncate(lastError, 1024), now, row.tenantId(),
                ManagedSchemaKeys.identity(row.senderSessionId()), row.messageId(), owner, row.claimGeneration(), now);
    }
}
