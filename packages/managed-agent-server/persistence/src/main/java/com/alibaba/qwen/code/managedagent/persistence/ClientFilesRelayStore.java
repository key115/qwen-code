package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.RegisterOutcome;
import com.alibaba.qwen.code.managedagent.repository.ClientFilesRelay;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

// 【補足】このファイルの役割: 「クライアントファイル中継（client files relay）」の永続化を担う ClientFilesRelay の JDBC 実装。
// クライアント（ブラウザー等）側のファイルシステムを、サーバー上で動く Runtime/Harness から JSON-RPC 経由で
// 読み書きできるようにする仕組みで、その接続状態と要求キューを DB に保存する。
// - ma_client_files_binding: セッションごとに 1 行の「接続の紐付け（Binding）」。再登録のたびに generation（世代）を +1 し、
//   古い接続からの遅れた応答を世代で弾く（フェンシング）。
// - ma_client_files_request: Runtime からクライアントへの要求キュー。QUEUED → ANSWERED / FAILED / EXPIRED と状態遷移し、
//   有効期限（expires_at）付き。定期処理で期限切れ化・古い行の削除が行われる。
// 主な呼び出し元: control-plane の ClientFilesRelayService、SessionLifecycleCoordinator。
// @Transactional をクラスに付けているので、すべての public メソッドが 1 つのトランザクションで実行される
// （FOR UPDATE のロックはコミットまで保持される）。
@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class ClientFilesRelayStore implements ClientFilesRelay {
    private static final String BINDING_COLUMNS =
            "tenant_id,session_id,actor_id,generation,state,server_id,token_hash,"
                    + "connection_id,expires_at,gmt_create,gmt_modified";
    private static final String REQUEST_COLUMNS =
            "request_id,binding_generation,payload_json,state,response_json,error_code,"
                    + "expires_at,gmt_create,gmt_modified";
    // 【補足】tenant_id / session_id / actor_id はバイナリ列の可能性があるため、text() で UTF-8 文字列に変換して読む【推測】。
    private static final RowMapper<Binding> BINDING_MAPPER = (rs, rowNum) -> new Binding(
            text(rs, "tenant_id"), text(rs, "session_id"), text(rs, "actor_id"),
            rs.getLong("generation"), rs.getString("state"), rs.getString("server_id"),
            rs.getString("token_hash"), rs.getLong("expires_at"),
            rs.getLong("gmt_create"), rs.getLong("gmt_modified"), rs.getString("connection_id"));
    private static final RowMapper<QueuedRequest> REQUEST_MAPPER = (rs, rowNum) -> new QueuedRequest(
            rs.getString("request_id"), rs.getLong("binding_generation"),
            rs.getString("payload_json"), rs.getString("state"),
            rs.getString("response_json"), rs.getString("error_code"),
            rs.getLong("expires_at"), rs.getLong("gmt_create"), rs.getLong("gmt_modified"));

    private final JdbcTemplate jdbc;

    public ClientFilesRelayStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    // 【補足】接続の登録（または再登録）。手順:
    // 1) セッション行をロックして、同じセッションの登録処理を直列化する。
    // 2) 既存の紐付けをロック付きで読む。
    // 3) 無ければ世代 1 で INSERT（同時挿入に負けたら読み直して 4 へ）。
    // 4) あれば世代を +1 して UPDATE し、置き換えた以前の紐付け（previous）も一緒に返す。
    //    呼び出し側は、後続処理が失敗したときに previous を使って restore() で元に戻せる（補償処理）。
    @Override
    public RegisterOutcome registerCapturingPrevious(String tenantId, String sessionId,
            String actorId, String serverId, String tokenHash, long expiresAt, long now,
            String connectionId) {
        // Lock the Session root first so concurrent first registrations queue
        // on a record lock. Without it both readers take non-conflicting gap
        // locks on the absent binding row and their INSERTs deadlock on InnoDB
        // (error 1213), surfacing as a 500 instead of a registration. The
        // service only registers sessions it has already resolved, so the root
        // row exists in production.
        // 最初に Session のルートをロックし、同時の初回登録を既存行のレコードロックで順番に処理する。
        // 存在しないバインディング行に複数のギャップロックを取ると InnoDB の挿入がデッドロックし、
        // 登録がエラー 1213 を経て 500 になり得る。サービスが登録するのは解決済み Session だけなので、
        // 本番にはルート行が存在する。
        jdbc.query("SELECT session_id FROM ma_session WHERE tenant_id=? AND session_id=? FOR UPDATE",
                rs -> {}, tenantId, sessionId);
        // The read is locked so concurrent registrations serialize their
        // generation increments instead of losing an update. The snapshot read
        // here is returned as the compensation target: a caller that read the
        // binding earlier, outside this lock, may hold a snapshot a concurrent
        // registration has already replaced.
        // ロック付きで読み取り、並行する登録による世代の増分が失われないよう直列化する。
        // この時点のスナップショットを補償対象として返す。呼び出し元がロック外で以前読んだものは、
        // 別の登録ですでに置換されている可能性がある。
        Binding previous = findForUpdate(tenantId, sessionId);
        if (previous == null) {
            try {
                jdbc.update("INSERT INTO ma_client_files_binding ("
                                + BINDING_COLUMNS + ") VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        ManagedSchemaKeys.identity(tenantId),
                        ManagedSchemaKeys.identity(sessionId), actorId,
                        1L, ClientFilesModels.STATE_ACTIVE, serverId, tokenHash, connectionId,
                        expiresAt, now, now);
                return new RegisterOutcome(new Binding(tenantId, sessionId, actorId, 1L,
                        ClientFilesModels.STATE_ACTIVE, serverId, tokenHash, expiresAt, now, now,
                        connectionId), null);
            } catch (DuplicateKeyException raced) {
                // A concurrent first registration won the insert; advance it.
                // 先に成功した並行の初回登録があるので、その登録の世代を進める。
                previous = findForUpdate(tenantId, sessionId);
            }
        }
        long generation = previous.generation() + 1;
        jdbc.update("UPDATE ma_client_files_binding SET actor_id=?,generation=?,state=?,"
                        + "server_id=?,token_hash=?,connection_id=?,expires_at=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=?",
                actorId, generation, ClientFilesModels.STATE_ACTIVE,
                serverId, tokenHash, connectionId, expiresAt, now, tenantId, sessionId);
        return new RegisterOutcome(new Binding(tenantId, sessionId, actorId, generation,
                ClientFilesModels.STATE_ACTIVE, serverId, tokenHash, expiresAt, previous.createdAt(),
                now, connectionId), previous);
    }

    // 【補足】登録の補償（ロールバック相当）。失敗した世代がまだ有効な場合に限り、以前の紐付けの内容に戻す。
    // 戻した場合は true。
    @Override
    public boolean restore(String tenantId, String sessionId, long failedGeneration,
            Binding previous, long now) {
        // Locked, and fenced on the failed attempt still owning the active
        // binding: a newer registration or an unregister that already committed
        // must not be clobbered or reopened by a late compensation.
        // ロックの下で、失敗した試行が今も有効なバインディングを所有していることを条件とする。
        // 遅れて来た補償で新しい登録を上書きしたり、コミット済みの解除を元に戻したりしない。
        Binding current = findForUpdate(tenantId, sessionId);
        if (current == null || current.generation() != failedGeneration || !current.active()) {
            return false;
        }
        // Rewind to the generation the previous client's downlink was opened
        // with, so that client keeps draining instead of being refused 409.
        // The next registration re-allocates the failed attempt's generation,
        // so drop the failed attempt's retained request rows first — otherwise
        // a fresh client's restarted JSON-RPC ids would attach to them.
        // 以前のクライアントが受信経路を開いた世代に戻し、409 で拒否されずキューを処理し続けられるように
        // する。次回の登録では失敗した試行の世代を再度割り当てるため、まずその試行の残存要求行を削除
        // する。新クライアントが最初から振り直す JSON-RPC ID が古い要求に結び付くのを防ぐ。
        jdbc.update("DELETE FROM ma_client_files_request WHERE tenant_id=? AND session_id=?"
                + " AND binding_generation=?", tenantId, sessionId, failedGeneration);
        jdbc.update("UPDATE ma_client_files_binding SET actor_id=?,generation=?,state=?,"
                        + "server_id=?,token_hash=?,connection_id=?,expires_at=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=?",
                previous.actorId(), previous.generation(),
                ClientFilesModels.STATE_ACTIVE, previous.serverId(), previous.tokenHash(),
                previous.connectionId(), previous.expiresAt(), now, tenantId, sessionId);
        return true;
    }

    @Override
    public Binding find(String tenantId, String sessionId) {
        List<Binding> rows = jdbc.query("SELECT " + BINDING_COLUMNS
                + " FROM ma_client_files_binding WHERE tenant_id=? AND session_id=?", BINDING_MAPPER,
                tenantId, sessionId);
        return rows.isEmpty() ? null : rows.get(0);
    }

    // 【補足】テナント ID が分からない状況（接続からの逆引きなど）でセッション ID だけで紐付けを探す【推測】。
    @Override
    public Binding findBySession(String sessionId) {
        List<Binding> rows = jdbc.query("SELECT " + BINDING_COLUMNS
                + " FROM ma_client_files_binding WHERE session_id=?", BINDING_MAPPER,
                ManagedSchemaKeys.identity(sessionId));
        return rows.isEmpty() ? null : rows.get(0);
    }

    // 【補足】期待する世代かつ ACTIVE の場合だけ CLOSED にする（楽観的な条件付き更新）。更新できたら true。
    @Override
    public boolean close(String tenantId, String sessionId, long expectedGeneration, long now) {
        return jdbc.update("UPDATE ma_client_files_binding SET state=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND generation=? AND state=?",
                ClientFilesModels.STATE_CLOSED, now, tenantId, sessionId,
                expectedGeneration, ClientFilesModels.STATE_ACTIVE) > 0;
    }

    @Override
    public void enqueue(String tenantId, String sessionId, long generation, String requestId,
            String payloadJson, long expiresAt, long now) {
        // The key includes the generation: a re-registered Harness restarts
        // its JSON-RPC ids, which must not attach to the old generation's
        // rows (the poll reads by generation).
        // キーには世代を含める。再登録後の Harness は JSON-RPC ID を振り直すため、旧世代の行に結び付いて
        // はならない。ポーリングも世代単位で読む。
        jdbc.update("INSERT INTO ma_client_files_request ("
                        + "tenant_id,session_id,binding_generation,request_id,payload_json,state,"
                        + "expires_at,gmt_create,gmt_modified) VALUES (?,?,?,?,?,?,?,?,?)",
                ManagedSchemaKeys.identity(tenantId), ManagedSchemaKeys.identity(sessionId),
                generation, requestId, payloadJson, ClientFilesModels.REQUEST_QUEUED,
                expiresAt, now, now);
    }

    @Override
    public boolean enqueueBounded(String tenantId, String sessionId, long generation,
            String requestId, String payloadJson, long expiresAt, long now, int queueDepth) {
        // Lock the binding row so concurrent admissions serialize: a bare
        // count-then-insert lets every caller read the same count and insert,
        // over-admitting the depth bound. The lock is held to commit (the store
        // is transactional), so the count and the insert are one atomic step.
        // バインディング行をロックし、並行する受け入れを直列化する。単に件数を読んでから挿入すると同じ
        // 件数を読んだ複数の呼び出しで容量上限を超え得る。トランザクションをコミットするまでロックを保持
        // し、件数の確認と挿入をアトミックにする。
        findForUpdate(tenantId, sessionId);
        if (queuedCount(tenantId, sessionId, generation, now) >= queueDepth) {
            return false;
        }
        enqueue(tenantId, sessionId, generation, requestId, payloadJson, expiresAt, now);
        return true;
    }

    @Override
    public int queuedCount(String tenantId, String sessionId, long generation, long now) {
        // An expired-but-unwalked row must not occupy a queue slot, so the
        // depth check excludes rows past their deadline as well as settled ones.
        // 期限切れでまだ走査されていない行にキューの枠を占有させない。深さの検査では、確定済みの行に加え
        // 期限を過ぎた行も除く。
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND state=?"
                        + " AND expires_at>?",
                Integer.class, tenantId, sessionId, generation,
                ClientFilesModels.REQUEST_QUEUED, now);
        return count == null ? 0 : count;
    }

    @Override
    public List<QueuedRequest> queued(String tenantId, String sessionId, long generation, int limit,
            long now) {
        // Enforce the deadline at delivery, not only at the periodic sweep: a
        // downlink resuming after a request expired must not execute work the
        // Runtime has already been told failed.
        // 定期走査だけでなく配送時にも期限を検証する。要求の期限切れ後に受信経路が復旧しても、Runtime
        // に失敗と通知済みの作業を実行しない。
        return jdbc.query("SELECT " + REQUEST_COLUMNS + " FROM ma_client_files_request"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND state=?"
                        + " AND expires_at>? ORDER BY id LIMIT ?",
                REQUEST_MAPPER, tenantId, sessionId, generation,
                ClientFilesModels.REQUEST_QUEUED, now, limit);
    }

    @Override
    public QueuedRequest request(String tenantId, String sessionId, long generation, String requestId) {
        // Resolve by the full business key so the waiter poller hits the unique
        // index instead of scanning the Session's whole request history on every tick.
        // 業務キー全体で解決し、待機用ポーラーが毎周期 Session の要求履歴全体を走査することなく一意索引
        // を利用できるようにする。
        List<QueuedRequest> rows = jdbc.query("SELECT " + REQUEST_COLUMNS
                        + " FROM ma_client_files_request WHERE tenant_id=? AND session_id=?"
                        + " AND binding_generation=? AND request_id=?",
                REQUEST_MAPPER, tenantId, sessionId, generation, requestId);
        return rows.isEmpty() ? null : rows.get(0);
    }

    // 【補足】クライアントからの応答で要求を ANSWERED に確定する。条件（QUEUED・期限内・接続 ID が現行の ACTIVE 紐付けと一致）を
    // すべて満たしたときだけ更新され、true を返す。
    @Override
    public boolean answer(String tenantId, String sessionId, long generation, String connectionId,
            String requestId, String responseJson, long now) {
        // A late answer after the deadline must not settle work the Runtime has
        // already been told failed. The settlement is also fenced on the live
        // registration identity, atomically with the update: a restore may rewind
        // the generation and a new connection may reuse it, so an old connection's
        // in-flight response must not settle the new connection's request.
        // 期限後に届く応答で、Runtime に失敗を通知済みの作業を確定しない。現行登録の識別情報も更新と
        // アトミックに照合する。復元で世代が戻り、新接続が同じ世代を使う場合があるので、旧接続から遅れて
        // 来た応答で新接続の要求を確定しないようにする。
        return jdbc.update("UPDATE ma_client_files_request SET state=?,response_json=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND request_id=?"
                        + " AND state=? AND expires_at>?"
                        + " AND EXISTS (SELECT 1 FROM ma_client_files_binding b"
                        + " WHERE b.tenant_id=ma_client_files_request.tenant_id"
                        + " AND b.session_id=ma_client_files_request.session_id"
                        + " AND b.connection_id=? AND b.state=?)",
                ClientFilesModels.REQUEST_ANSWERED, responseJson, now,
                tenantId, sessionId, generation, requestId,
                ClientFilesModels.REQUEST_QUEUED, now, connectionId, ClientFilesModels.STATE_ACTIVE) > 0;
    }

    // 【補足】answer() と同じ条件で、要求を FAILED（エラーコード付き）に確定する。
    @Override
    public boolean fail(String tenantId, String sessionId, long generation, String connectionId,
            String requestId, String errorCode, long now) {
        return jdbc.update("UPDATE ma_client_files_request SET state=?,error_code=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND request_id=?"
                        + " AND state=? AND expires_at>?"
                        + " AND EXISTS (SELECT 1 FROM ma_client_files_binding b"
                        + " WHERE b.tenant_id=ma_client_files_request.tenant_id"
                        + " AND b.session_id=ma_client_files_request.session_id"
                        + " AND b.connection_id=? AND b.state=?)",
                ClientFilesModels.REQUEST_FAILED, errorCode, now,
                tenantId, sessionId, generation, requestId,
                ClientFilesModels.REQUEST_QUEUED, now, connectionId, ClientFilesModels.STATE_ACTIVE) > 0;
    }

    // 【補足】ある世代の待機中の要求をまとめて FAILED にする（接続切断時などの一括失敗）。更新件数を返す。
    @Override
    public int failQueued(String tenantId, String sessionId, long generation, String errorCode, long now) {
        return jdbc.update("UPDATE ma_client_files_request SET state=?,error_code=?,gmt_modified=?"
                        + " WHERE tenant_id=? AND session_id=? AND binding_generation=? AND state=?",
                ClientFilesModels.REQUEST_FAILED, errorCode, now,
                tenantId, sessionId, generation,
                ClientFilesModels.REQUEST_QUEUED);
    }

    // 【補足】定期処理用: 期限切れの待機中要求を最大 limit 件 EXPIRED にする。
    @Override
    public int expireBefore(long now, int limit) {
        return jdbc.update("UPDATE ma_client_files_request SET state=?,gmt_modified=?"
                        + " WHERE state=? AND expires_at<=? LIMIT ?",
                ClientFilesModels.REQUEST_EXPIRED, now, ClientFilesModels.REQUEST_QUEUED, now, limit);
    }

    // 【補足】定期処理用: 期限切れの ACTIVE な紐付けを閉じ、実際に閉じたものの一覧を返す。
    @Override
    public List<Binding> closeExpiredBindings(long now, int limit) {
        List<Binding> expired = jdbc.query("SELECT " + BINDING_COLUMNS
                        + " FROM ma_client_files_binding WHERE state=? AND expires_at<=? LIMIT ?",
                BINDING_MAPPER, ClientFilesModels.STATE_ACTIVE, now, limit);
        List<Binding> closed = new ArrayList<>();
        for (Binding binding : expired) {
            // Fence on the generation so a concurrent re-registration that
            // already advanced it is not closed by this sweep.
            // 世代を照合し、別の再登録ですでに次世代へ進んだバインディングをこの走査で閉じない。
            if (close(binding.tenantId(), binding.sessionId(), binding.generation(), now)) {
                closed.add(binding);
            }
        }
        return closed;
    }

    // 【補足】定期処理用: 確定済み（ANSWERED / FAILED / EXPIRED）で cutoff より古い要求行を削除し、テーブル肥大を防ぐ。
    @Override
    public int deleteSettledBefore(long cutoff, int limit) {
        return jdbc.update("DELETE FROM ma_client_files_request WHERE state IN (?,?,?)"
                        + " AND gmt_modified<? LIMIT ?",
                ClientFilesModels.REQUEST_ANSWERED, ClientFilesModels.REQUEST_FAILED,
                ClientFilesModels.REQUEST_EXPIRED, cutoff, limit);
    }

    // 【補足】紐付け行を FOR UPDATE（行ロック）付きで読む。無ければ null。
    private Binding findForUpdate(String tenantId, String sessionId) {
        List<Binding> rows = jdbc.query("SELECT " + BINDING_COLUMNS
                + " FROM ma_client_files_binding WHERE tenant_id=? AND session_id=? FOR UPDATE",
                BINDING_MAPPER, tenantId, sessionId);
        return rows.isEmpty() ? null : rows.get(0);
    }

    private static String text(ResultSet rs, String column) throws SQLException {
        byte[] value = rs.getBytes(column);
        return value == null ? null : new String(value, StandardCharsets.UTF_8);
    }
}
