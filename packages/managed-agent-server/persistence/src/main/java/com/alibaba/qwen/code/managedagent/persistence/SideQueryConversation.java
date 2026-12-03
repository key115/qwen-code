package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Prefix;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Objects;
import java.util.Set;

// 【補足】このファイルの役割: サイドクエリ（side query: メインの会話とは別に、会話履歴を前提に質問・要約する機能）が
// 参照する「検証済みの会話履歴の先頭部分（Prefix）」の状態を管理するユーティリティ。
// 状態は ma_session_record（domain/record_id = side_query_conversation, record_kind = CONVERSATION）の options_json に
// JSON で保存し、ジャーナル（ma_session_journal_tx）を前回の続きから差分で読み進めて更新する（増分投影）。
// 主な呼び出し元:
// - ManagedSideQueryStore: capture() で Prefix を作る / state() で mainInputBoundary を読む。
// - JdbcManagedUserMessageStore / AgentSessionAdmissions / ChildSessionAdmissions: mainInputAccepted() で入力数の境界を進める。
// 保存する主な項目: journalRevision（どこまで読んだか）, lastCommitDigest（ハッシュチェーンの末尾）,
// acceptedTurns（受付済みで未完了のターン → 実ユーザー入力か）, completedTurnSequence, completedUserTurnCount,
// contentVersion（完了ターンを積み上げたハッシュ）, mainInputBoundary（メイン会話に受け付けた入力数）。
final class SideQueryConversation {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DOMAIN = "side_query_conversation";

    private SideQueryConversation() {}

    // 【補足】メイン会話への入力が 1 件受け付けられたときに呼ばれる。状態がまだ無ければ何もしない（初回 capture 時に数え直すため）。
    // 既に境界があれば +1、無ければ DB 上のターン数＋キュー中のメッセージ数から初期化する。
    static void mainInputAccepted(JdbcTemplate jdbc, String tenant, String session) {
        ObjectNode state = state(jdbc, tenant, session);
        if (state.isEmpty()) {
            return;
        }
        state.put("mainInputBoundary", state.has("mainInputBoundary")
                ? state.path("mainInputBoundary").asLong() + 1 : admittedInputs(jdbc, tenant, session));
        save(jdbc, tenant, session, state);
    }

    // 【補足】状態 JSON を FOR UPDATE（行ロック）付きで読む。呼び出し側のトランザクション内で読み→更新を直列化するため。
    // 行が無ければ空の ObjectNode、壊れていれば 409 side_query_history_unavailable を投げる。
    static ObjectNode state(JdbcTemplate jdbc, String tenant, String session) {
        var rows = jdbc.query("SELECT options_json FROM ma_session_record WHERE tenant_id=? AND session_id=?"
                        + " AND domain=? AND record_id=? AND record_kind='CONVERSATION' FOR UPDATE",
                (row, index) -> row.getString(1), tenant, session, DOMAIN, DOMAIN);
        if (rows.isEmpty()) {
            return JSON.createObjectNode();
        }
        try {
            return (ObjectNode) JSON.readTree(rows.getFirst());
        } catch (IOException | ClassCastException error) {
            throw corrupt();
        }
    }

    // 【補足】ジャーナルの revision までを検証しながら読み、サイドクエリが使ってよい履歴の範囲（Prefix）を返す。
    // 手順:
    // 1) mainInputBoundary が無ければ初期化して保存。
    // 2) 前回読んだ位置 projected を取り出す。保存状態が不完全なら 0 から読み直す。revision より先なら不整合。
    // 3) projected != revision なら、ジャーナルを 32 件ずつ読み、各トランザクションについて
    //    - revision が連番か、SHA-256 が一致するか、previous_commit_digest が前のコミットと繋がるか（ハッシュチェーン）を検証。
    //    - 本体が無い（パックに移動済み）なら JdbcJournalPacks から復元。累計がモデル要求上限を超えたら打ち切り。
    //    - 各行の JSON イベントのうち input.accepted でターンを記録し、turn.settled（completed）で完了数とバージョンを更新。
    //      source が web_shell / cli / user / channel のものだけを「実ユーザー入力」として数える。
    // 4) 最後のコミットが digest と一致することを確認し、状態を保存。
    // 5) 保存した状態から Prefix を組み立てて返す。
    // 検証に失敗した場合はすべて corrupt()（409）にし、改ざん・欠落した履歴をサイドクエリに渡さない。
    static Prefix capture(JdbcTemplate jdbc, String tenant, String session,
            long revision, long sequence, String digest, JdbcJournalPacks packs) {
        ObjectNode state = state(jdbc, tenant, session);
        if (!state.has("mainInputBoundary")) {
            state.put("mainInputBoundary", admittedInputs(jdbc, tenant, session));
            save(jdbc, tenant, session, state);
        }
        long projected = state.path("journalRevision").asLong();
        if (projected > revision) {
            throw corrupt();
        }
        if (projected > 0 && (!state.has("lastCommitDigest") || !state.path("acceptedTurns").isObject())) {
            projected = 0;
        }
        if (projected > 0 && projected == revision
                && !Objects.equals(state.path("lastCommitDigest").asText(null), digest)) {
            throw corrupt();
        }
        if (projected != revision) {
            var accepted = new HashMap<String, Boolean>();
            if (projected > 0) {
                state.path("acceptedTurns").fields().forEachRemaining(entry -> {
                    if (!entry.getValue().isBoolean()) {
                        throw corrupt();
                    }
                    accepted.put(entry.getKey(), entry.getValue().booleanValue());
                });
            }
            String previous = projected == 0 ? null : state.path("lastCommitDigest").asText(null);
            long nextRevision = projected + 1;
            long completedSequence = projected == 0 ? 0 : state.path("completedTurnSequence").asLong();
            long users = projected == 0 ? 0 : state.path("completedUserTurnCount").asLong();
            String version = projected == 0 ? emptyVersion() : state.path("contentVersion").asText();
            long scannedBytes = 0;
            for (long after = projected; after < revision;) {
                var rows = jdbc.query("SELECT journal_revision,record_bytes,record_digest,previous_commit_digest,"
                                + "commit_digest,byte_length FROM ma_session_journal_tx WHERE tenant_id=? AND session_id=?"
                                + " AND journal_revision>? AND journal_revision<=? ORDER BY journal_revision LIMIT 32",
                        (row, index) -> {
                            byte[] bytes = row.getBytes(2);
                            if (bytes == null && packs != null) {
                                bytes = packs.resolveBytes(tenant, session, row.getLong(1),
                                        row.getString(3), row.getLong(6));
                            }
                            return new Transaction(row.getLong(1), bytes, row.getString(3),
                                    row.getString(4), row.getString(5));
                        }, tenant, session, after, revision);
                if (rows.isEmpty()) {
                    throw corrupt();
                }
                for (var row : rows) {
                    if (row.bytes() == null) {
                        throw corrupt();
                    }
                    scannedBytes += row.bytes().length;
                    if (scannedBytes > ManagedSessionStoreModels.MAX_MODEL_REQUEST_BYTES) {
                        throw corrupt();
                    }
                    if (row.revision() != nextRevision++ || !JournalStoreRows.sha256(row.bytes()).equals(row.digest())
                            || !Objects.equals(previous, row.previous())) {
                        throw corrupt();
                    }
                    previous = row.commit();
                    for (String line : new String(row.bytes(), StandardCharsets.UTF_8).split("\n")) {
                        JsonNode event;
                        try {
                            event = JSON.readTree(line);
                        } catch (IOException error) {
                            throw corrupt();
                        }
                        if (event == null) {
                            throw corrupt();
                        }
                        if (!"managed_session_event_v1".equals(event.path("subtype").asText())) {
                            continue;
                        }
                        event = event.path("managedSession");
                        JsonNode payload = event.path("payload");
                        String turn = payload.path("turnId").asText();
                        if ("input.accepted".equals(event.path("kind").asText())) {
                            accepted.put(turn, Set.of("web_shell", "cli", "user", "channel")
                                    .contains(payload.path("source").asText()));
                            // 【補足】未完了ターンが異常に溜まることへの上限（状態 JSON の肥大化防止）。
                            if (accepted.size() > 128) {
                                throw corrupt();
                            }
                        } else if ("turn.settled".equals(event.path("kind").asText())) {
                            Boolean realUser = accepted.remove(turn);
                            if (realUser != null && "completed".equals(payload.path("outcome").asText())) {
                                completedSequence = event.path("sequence").asLong();
                                version = ManagedSchemaKeys.key("side-query-content/1", version, turn,
                                        Long.toString(completedSequence));
                                if (realUser) {
                                    users++;
                                }
                            }
                        }
                    }
                    after = row.revision();
                }
            }
            if (!Objects.equals(previous, digest)) {
                throw corrupt();
            }
            state.put("journalRevision", revision);
            state.put("completedTurnSequence", completedSequence);
            state.put("completedUserTurnCount", users);
            state.put("contentVersion", version);
            state.put("lastCommitDigest", digest);
            state.set("acceptedTurns", JSON.valueToTree(accepted));
            save(jdbc, tenant, session, state);
        }
        return new Prefix(revision, sequence, digest, state.path("completedTurnSequence").asLong(),
                state.path("contentVersion").asText(emptyVersion()),
                state.path("completedUserTurnCount").asLong(), state.path("mainInputBoundary").asLong());
    }

    // 【補足】UPDATE を試み、行が無ければ INSERT する（簡易的な upsert）。revision は楽観的な更新回数のカウンター。
    private static void save(JdbcTemplate jdbc, String tenant, String session, ObjectNode state) {
        int updated = jdbc.update("UPDATE ma_session_record SET options_json=?, revision=revision+1"
                + " WHERE tenant_id=? AND session_id=? AND domain=? AND record_id=? AND record_kind='CONVERSATION'",
                state.toString(), tenant, session, DOMAIN, DOMAIN);
        if (updated == 0) {
            String workspace = jdbc.queryForObject("SELECT workspace_id FROM ma_session WHERE tenant_id=? AND session_id=?",
                    String.class, tenant, session);
            jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,workspace_id,domain,"
                            + "record_id,revision,record_kind,options_json,gmt_create) VALUES (?,?,?,?,?,1,'CONVERSATION',?,?)",
                    tenant, session, workspace, DOMAIN, DOMAIN, state.toString(), ToolPublicationRetentionStore.now(jdbc));
        }
    }

    // 【補足】これまでに受け付けたメイン入力の数 = 開始済みターン数 + まだターンに割り当てられていない待機メッセージ数。
    private static long admittedInputs(JdbcTemplate jdbc, String tenant, String session) {
        Long turns = jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session);
        Long queued = jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id=? AND session_id=? AND turn_id IS NULL",
                Long.class, tenant, session);
        return Objects.requireNonNull(turns) + Objects.requireNonNull(queued);
    }

    private static ManagedAgentException corrupt() {
        return new ManagedAgentException(409, "side_query_history_unavailable",
                "Verified original conversation history is unavailable.");
    }

    // 【補足】完了ターンが 0 件のときの contentVersion の初期値（空配列のハッシュ）。
    private static String emptyVersion() {
        return ManagedSchemaKeys.key("side-query-content/1", "[]");
    }

    private record Transaction(long revision, byte[] bytes, String digest, String previous, String commit) {}
}
