package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/**
 * H4b: the JDBC side of the child result relay — its V54 ledger plus the small reads the worker
 * needs (pending child-agent rows over the delivery-pending index, launch bodies and envelopes from
 * the Session resource store, the child turn line, and the terminal result content). The ledger's
 * classifications (`orphaned`, `unknown`) are terminal: they never represent consumption and never
 * authorize re-execution, surviving worker restarts by construction.
 *
 * H4b の子の結果中継の JDBC 側。V54 の台帳に加え、ワーカーが必要とする情報を読む。
 * 配送待ち索引の子エージェント行、Session リソースストア内の起動本文とエンベロープ、子の Turn
 * の状態、終端結果の内容が対象である。台帳上の orphaned と unknown は終端の分類で、消費を意味せ
 * ず再実行も許さない。この状態はワーカーの再起動をまたいで保持される。
 */
@Repository
public class JdbcChildResultRelayStore
        implements ChildResultRelayStore {
    /** One child run the delivery-pending index surfaced. （配送待ち索引に見つかった子の実行1件。） */

    /** One relay ledger row. （中継台帳の1行。） */

    /** A child Session's Turn line (its latest, or its first), as the
     * relays read it —
     * with the G3 dispatch pair on board: a Turn whose admission never
     * landed (no submission mark, no harness epoch) is a pre-admission
     *
     * 中継処理が読む、子 Session の最新または最初の Turn の状態。G3 のディスパッチに使う2つの値を
     * 含む。受理が反映されなかった Turn（送信の印も Harness epoch もなし）は受理前の失敗であり、
     * Runtime バインディングが存在した証拠にはならない。
     * failure, never proof that a Runtime binding ever existed. */

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    private JdbcJournalPacks packs;

    public JdbcChildResultRelayStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
    }

    @Autowired(required = false)
    void setJournalPacks(JdbcJournalPacks packs) { this.packs = packs; }

    public List<PendingChild> findPendingChildren(String workerId, int limit) {
        return findPendingChildren(workerId, System.currentTimeMillis(),
                limit);
    }

    /** The owed-work page for one worker: either arm, not terminal, not
     * parked ahead, never leased to another worker — the scanning worker's
     *
     * ワーカー1つに対する未処理作業のページ。どちらの分岐でも終端でなく、将来に延期されておらず、
     * 別のワーカーにリースされていないものを選ぶ。走査中のワーカー自身の処理権は見えるままにし、
     * ハートビートを予定どおり実行できるようにする。
     * own claim stays visible, so the heartbeat can fire on time. */
    public List<PendingChild> findPendingChildren(String workerId, long now, int limit) {
        return jdbc.query(ChildResultRelayQueries.pendingSql(), (result, row) -> new PendingChild(
                result.getString("tenant_id"), result.getString("session_id"),
                result.getString("record_id"), result.getLong("revision"),
                result.getString("delivery_state"),
                result.getString("record_resource_id")), now, now, workerId, limit,
                now, now, workerId, limit, limit);
    }

    /** The record's delivery state as committed NOW, for the worker that
     * claimed its ledger row: the discovery page's own captured value can
     * be wholesale older than a settlement committed between the page
     *
     * 台帳行の処理権を取得したワーカーが読む、現在コミット済みの配送状態。探索ページで取得した値は、
     * 取得までの間に確定された内容より古い可能性がある。終了させてよいかは必ずここで読み直して判定
     * する。
     * and the claim — retirement authorization always reads it here. */
    public String deliveryState(String tenantId, String parentSessionId, String childRunId) {
        List<String> rows = jdbc.query(
                "SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND record_id = ?",
                (result, row) -> result.getString("delivery_state"),
                tenantId, parentSessionId, childRunId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The classification's read locks exactly the record row it mirrors:
     * a consumption commit that lands between this read and the mirror
     * write would otherwise leave the stale snapshot behind a row the
     * correction could not see yet. The parent's consuming revision
     * updates that same record row first, so the two commits serialize.
     * The lookup names the record's unique business key; matching only the
     *
     * 分類用の読み取りではミラーに対応する記録行だけをロックする。読み取りとミラー更新の間に消費
     * コミットが入ると、その補正時にはまだ見えなかった行に古いスナップショットを残してしまう。
     * 親の消費リビジョンもまず同じ記録行を更新するため、両コミットは直列化される。検索には記録の一意
     * な業務キーを使う。Session の範囲だけで一致させると MySQL が走査した全行をロックする。
     * session scope would make MySQL lock every row the scan touches. */
    private String lockedDeliveryState(String tenantId, String parentSessionId, String childRunId) {
        List<String> rows = jdbc.query(
                "SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND record_id = ?"
                        + " FOR UPDATE",
                (result, row) -> result.getString("delivery_state"),
                tenantId, parentSessionId, childRunId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The record's execution line as committed — the give-up's proof
     * of start. The `runtime_state` column is the Runtime projection
     * (`unbound`, `provisioning`, `ready`), never the execution enum, so
     * the proof reads the record's own body: the wire's transition
     * legality already says whether a dispatch ever attached (`intent →
     * dispatch_started → running_attached` only). A null answer means no
     * committed record row at all; a row whose body cannot prove its
     *
     * コミット済み記録にある実行状態。中継を打ち切る際に、開始済みかを証明する。runtime_state 列は
     * Runtime の投影（unbound、provisioning、ready）で、実行状態の列挙値ではない。記録本文を読み、
     * プロトコルが許す intent → dispatch_started → running_attached の遷移からディスパッチの接続
     * 有無を判断する。null はコミット済み記録行がまったくないことを示す。行は存在しても本文で状態を
     * 確定できなければ、推測で結論を出さず呼び出し元に上限付き再試行を求める。
     * line owes the caller a bounded retry, never a guessed verdict. */
    public String executionState(String tenantId, String parentSessionId, String childRunId) {
        List<String> rows = jdbc.query(
                "SELECT record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND record_id = ?",
                (result, row) -> result.getString("record_resource_id"),
                tenantId, parentSessionId, childRunId);
        if (rows.isEmpty()) {
            return null;
        }
        String text = readResource(tenantId, parentSessionId, rows.getFirst());
        JsonNode execution;
        try {
            execution = text == null ? null
                    : MAPPER.readTree(text).path("run").path("execution");
        } catch (IOException error) {
            throw new IllegalStateException("Child run " + childRunId
                    + "'s committed record is unreadable", error);
        }
        if (execution == null || !execution.isTextual()) {
            throw new IllegalStateException("Child run " + childRunId
                    + "'s committed record holds no execution line");
        }
        return execution.textValue();
    }

    /** The run's stop request and whether its run line has ended, as
     *
     * 最新のコミット済み本文にある実行の停止要求と、その実行が終了したかどうか（H4f）。
     * the latest committed body states them (H4f). */

    /** The committed stop state of one child run, or null when no record
     *
     * 子の実行1件のコミット済み停止状態。記録行がなければ null。本文が読めなければ呼び出し元が上限
     * 付きで再試行する。
     * row exists; an unreadable body owes the caller a bounded retry. */
    public StopState stopState(String tenantId, String parentSessionId, String childRunId) {
        // A primary-key read: the relay walks this on every heartbeat.
        // 各ハートビートで中継が利用する主キーによる読み取り。
        List<String> rows = jdbc.query(
                "SELECT record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND record_id = ?",
                (result, row) -> result.getString("record_resource_id"),
                tenantId, parentSessionId, childRunId);
        if (rows.isEmpty()) {
            return null;
        }
        String text = readResource(tenantId, parentSessionId, rows.getFirst());
        JsonNode body;
        try {
            body = text == null ? null : MAPPER.readTree(text);
        } catch (IOException error) {
            throw new IllegalStateException("Child run " + childRunId
                    + "'s committed record is unreadable", error);
        }
        if (body == null || !body.path("stopRequested").isBoolean()
                || !body.path("run").path("state").isTextual()) {
            throw new IllegalStateException("Child run " + childRunId
                    + "'s committed record holds no stop line");
        }
        return new StopState(body.path("stopRequested").booleanValue(),
                ManagedExtensionRecords.TERMINAL.contains(
                        body.path("run").path("state").textValue()));
    }

    /**
     * H4f: whether a cancel took effect on this Turn — the Turn moved to
     * CANCELLING and {@code turn.cancel.requested} was appended in the same
     * transaction. A cancel command admitted on a Turn that had already
     * ended appends nothing, so a natural end that raced ahead of the stop
     * is never read as the stop's outcome.
     *
     * H4f。この Turn の取消が実際に作用したかを確認する。該当するのは CANCELLING への遷移と
     * turn.cancel.requested の追記が同じトランザクションで行われた場合である。すでに終了した Turn
     * に対する取消コマンドの受理では何も追記しないため、停止より先に自然終了した結果を停止の成果と
     * 誤認しない。
     */
    public boolean turnCancelRequested(String tenantId, String sessionId, String turnId) {
        return !jdbc.query("SELECT sequence_id FROM ma_public_event"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' AND event_type = 'turn.cancel.requested'"
                        + " AND turn_id = ? LIMIT 1",
                (result, row) -> result.getLong("sequence_id"), tenantId,
                sessionId, turnId).isEmpty();
    }

    public String readResource(String tenantId, String sessionId, String resourceId) {
        byte[] bytes = readResourceBytes(tenantId, sessionId, resourceId);
        return bytes == null ? null : new String(bytes, StandardCharsets.UTF_8);
    }

    public byte[] readResourceBytes(String tenantId, String sessionId, String resourceId) {
        return jdbc.query("SELECT inline_bytes FROM ma_resource WHERE"
                        + " tenant_id = ? AND session_id = ? AND resource_id = ? AND storage_kind = 'MYSQL_INLINE'"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (row, index) -> row.getBytes(1), tenantId, sessionId, resourceId)
                .stream().findFirst().orElse(null);
    }

    public String readResource(String tenantId, String resourceId) {
        byte[] bytes = readResourceBytes(tenantId, resourceId);
        return bytes == null ? null : new String(bytes, StandardCharsets.UTF_8);
    }

    public byte[] readResourceBytes(String tenantId, String resourceId) {
        List<byte[]> rows = jdbc.query("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND resource_id = ?"
                        + " AND storage_kind = 'MYSQL_INLINE' AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (row, index) -> row.getBytes(1), tenantId, resourceId);
        if (rows.size() > 1) {
            throw new IllegalStateException("Resource identity requires its Session scope");
        }
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The newest settled Turn of a Session's own journal, with the
     *
     * Session 自身のジャーナルで最後に確定した Turn と、それを起動した入力のソース。
     * source of the input that started it. */

    /**
     * What a child Session's journal proves about the turns that decide its
     * result: how many messages it accepted still wait for the turn that
     * reads them, the input of every message it accepted, when it last
     * committed any event, and its newest settled API or message turn (null
     * while none settled). Other wake inputs — a Monitor's, an
     * automation's — neither hold nor decide.
     *
     * 子 Session の結果を決める Turn について、自身のジャーナルが証明する事項。受理済みメッセージの
     * うち読取用 Turn を待つ件数、受理した全メッセージの入力、最後に何らかのイベントをコミットした
     * 時刻、最後に確定した API またはメッセージの Turn（まだなければ null）を含む。Monitor
     * や自動処理など他ソースのウェイク入力は、確定を待たせる理由にも結果の決め手にもならない。
     */

    /** The messages on one parent–child edge, as committed now:
     * `receivedToChild` names the input of each of the parent's messages
     *
     * 1つの親子関係における、現在コミット済みのメッセージ。receivedToChild は、親がこの実行へ送った
     * メッセージのうち、すでに宛先が受領した各入力を示す。
     * to this run its target already received. */

    private static final String MESSAGES_SQL =
            "SELECT delivery_state, record_resource_id"
                    + " FROM ma_session_record"
                    + " WHERE tenant_id = ? AND session_id = ?"
                    + " AND domain = 'session_message'";

    // A child's own outbox entries still owing their handover, less those
    // the message relay gave up on: a child that can take no further
    // revision (a declined recovery) never lets the give-up's own sender
    // step land, so its ledger row past the bound — or classified — is the
    // only proof the entry will never move.
    // 子自身のアウトボックスで引き渡し待ちのものから、メッセージ中継が打ち切った分を除く。
    // 復旧を拒否されて改訂できない子では、打ち切り時の送信側更新も成立しない。今後その項目が進まないと
    // 証明できるのは、上限を超えた、または分類済みになった台帳行だけである。
    private static final String CHILD_OUTBOX_OWED_SQL =
            "SELECT COUNT(*) FROM ma_session_record r"
                    + " LEFT JOIN ma_delivery l"
                    + " ON l.delivery_kind = 'SESSION_MESSAGE' AND l.tenant_id = r.tenant_id"
                    + " AND l.source_scope_id = ?"
                    + " AND l.source_session_id = r.session_id"
                    + " AND l.delivery_id = r.record_id"
                    + " WHERE r.tenant_id = ? AND r.session_id = ?"
                    + " AND r.domain = 'session_message'"
                    + " AND r.delivery_state IN ('planned', 'accepting')"
                    + " AND " + JdbcSessionMessageRelayStore.LEDGER_OWES_WORK;

    /**
     * H4d-b: the messages on one parent–child edge. `undelivered` counts
     * those still owing their handover — the parent's to this run and every
     * one the child sent while it is active (a child's outbox entries all
     * go to its parent; a closed child's are orphaned by the message relay
     * and never move again); `toChild` counts every message the parent
     * sent this run, in any state, which the settlement names so the parent
     * can refuse it over a message opened after this read. An unreadable
     * body cannot prove which edge it is on and owes a retry.
     *
     * H4d-b。親子関係1つを流れるメッセージについて、undelivered は引き渡し待ちの件数を数える。
     * 親からこの実行への分と、子がアクティブな間に送ったすべての分が対象である。子のアウトボックスは
     * すべて親宛てで、閉じた子の項目は中継で孤立扱いとなり、二度と進まない。toChild は親からこの実行
     * 宛ての全状態のメッセージを数え、確定要求に含める。読み取り後に新たにメッセージが開かれた場合は
     * 親が確定を拒否できる。読めない本文は親子関係を証明できないので再試行する。
     */
    public EdgeMessages edgeMessages(String tenantId, String parentSessionId, String childRunId, String childSessionId) {
        int undelivered = 0;
        int toChild = 0;
        List<String> received = new ArrayList<>();
        for (Map<String, Object> row : jdbc.query(MESSAGES_SQL, (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                tenantId, parentSessionId)) {
            JsonNode body = body(tenantId, parentSessionId, row);
            if (!"outbound".equals(body.path("direction").asText())
                    || !"to_child".equals(body.path("route").asText())
                    || !childRunId.equals(body.path("childRunId").asText())) {
                continue;
            }
            toChild++;
            String state = (String) row.get("delivery_state");
            if (owesHandover(state)) {
                undelivered++;
            } else if (("accepted".equals(state) || "consumed".equals(state))
                    && body.path("inputId").isTextual()) {
                received.add(body.path("inputId").textValue());
            }
        }
        undelivered += childOutboxOwed(tenantId, childSessionId);
        return new EdgeMessages(undelivered, toChild, List.copyOf(received));
    }

    /** Whether an active child still owes its parent a handover: its
     *
     * アクティブな子から親へまだ引き渡すものがあるかを調べる。子 Session を閉じるのは、
     * 自分のメッセージがすべて送り出されたか打ち切られた後である。
     * Session closes only after its own messages left (or were given up). */
    public boolean childOwesHandover(String tenantId, String childSessionId) {
        return childOutboxOwed(tenantId, childSessionId) > 0;
    }

    private int childOutboxOwed(String tenantId, String childSessionId) {
        if (!"ACTIVE".equals(sessionStatus(tenantId, childSessionId))) {
            return 0;
        }
        Integer owed = jdbc.queryForObject(CHILD_OUTBOX_OWED_SQL,
                Integer.class, ManagedSchemaKeys.identity(childSessionId), tenantId, childSessionId);
        return owed == null ? 0 : owed;
    }

    /** Planned or being handed over: a receipt never reaches either. （計画済みまたは引き渡し中の状態。いずれの段階にも受領記録はまだ到達しない。） */
    private static boolean owesHandover(String deliveryState) {
        return "planned".equals(deliveryState)
                || "accepting".equals(deliveryState);
    }

    private JsonNode body(String tenantId, String sessionId, Map<String, Object> row) {
        JsonNode body = readTree(readResource(tenantId, sessionId,
                (String) row.get("record_resource_id")));
        if (body == null) {
            throw new IllegalStateException(
                    "a session message body is not readable yet");
        }
        return body;
    }

    /** Whether a Session's journal holds any session message at all.
     * Session のジャーナルに Session メッセージが1つでもあるかどうか。
     */
    public boolean hasSessionMessages(String tenantId, String sessionId) {
        return !jdbc.query("SELECT record_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'session_message' LIMIT 1",
                (result, row) -> result.getString("record_id"), tenantId,
                sessionId).isEmpty();
    }

    /**
     * H4d-b: the turns a child Session's own journal proves — the wake
     * turns that read its messages never become API Turns, so the journal
     * is their only record. A compacted journal cannot prove what it
     * dropped and answers by refusal, never by guess.
     *
     * H4d-b。子 Session が自身のジャーナルで証明できる Turn。メッセージを読むウェイク用 Turn は API
     * の Turn にならず、このジャーナルが唯一の記録である。圧縮で失った内容は証明できないので、
     * 推測せず拒否を返す。
     */
    public JournalTurns journalTurns(String tenantId, String sessionId) {
        Set<String> pending = new HashSet<>();
        Set<String> messages = new HashSet<>();
        Map<String, String> sources = new HashMap<>();
        SettledTurn[] last = {null};
        long[] activity = {0};
        forEachJournalEvent(tenantId, sessionId, event -> {
            JsonNode payload = event.path("payload");
            String turnId = payload.path("turnId").asText(null);
            String kind = event.path("kind").asText();
            // Any event is activity: a long turn commits its model
            // attempts, tool steps and messages as it goes. A resident
            // Session's lease renewals are not: they would keep a blocked
            // child alive forever.
            // すべてのイベントを活動と数える。長い Turn は進行につれてモデル試行、ツールの各段階、
            // メッセージをコミットする。一方、常駐 Session のリース更新は数えない。これを含めると処理不能
            // な子が永遠に生存扱いになり得る。
            if (!"activation.changed".equals(kind)) {
                activity[0] = Math.max(activity[0],
                        event.path("occurredAt").asLong(0));
            }
            if ("input.accepted".equals(kind)) {
                String source = payload.path("source").asText(null);
                sources.put(turnId, source);
                if ("session_message".equals(source)) {
                    pending.add(turnId);
                    messages.add(turnId);
                }
            } else if ("turn.settled".equals(kind)) {
                pending.remove(turnId);
                String source = sources.get(turnId);
                if ("session_message".equals(source)
                        || "hosted-harness".equals(source)) {
                    last[0] = new SettledTurn(turnId,
                            payload.path("outcome").asText(null), source,
                            event.path("occurredAt").asLong(0));
                }
            }
        });
        return new JournalTurns(pending.size(), Set.copyOf(messages),
                activity[0], last[0]);
    }

    /** The joined text of the newest assistant message one journal Turn
     *
     * ジャーナルのある Turn がコミットした最新のアシスタントメッセージのテキストを連結する。
     * まだメッセージがなければ null。
     * committed, or null while it committed none. */
    public String journalTurnText(String tenantId, String sessionId, String turnId) {
        List<JsonNode> refs = new ArrayList<>();
        forEachJournalEvent(tenantId, sessionId, event -> {
            if ("message.committed".equals(event.path("kind").asText())
                    && "assistant".equals(event.path("payload").path("role")
                            .asText())) {
                refs.add(event.path("payload").path("contentRef"));
            }
        });
        for (int index = refs.size() - 1; index >= 0; index--) {
            byte[] bytes = readMessageBody(tenantId, sessionId, refs.get(index));
            JsonNode record = bytes == null ? null
                    : readTree(new String(bytes, StandardCharsets.UTF_8));
            if (record == null) {
                throw new IllegalStateException("Session " + sessionId
                        + "'s assistant message is unreadable");
            }
            if (!turnId.equals(record.path("daemonPromptId").asText())) {
                continue;
            }
            // Text runs a thought separates join with a newline, the way the
            // API Turn's output_text parts do (terminalResultText).
            // 思考で分かれたテキストのまとまりは、API Turn の output_text 部分と同様に改行で連結する
            // （terminalResultText）。
            StringBuilder text = new StringBuilder();
            boolean separated = false;
            for (JsonNode part : record.path("message").path("parts")) {
                if (part.path("thought").asBoolean(false)) {
                    separated = !text.isEmpty();
                } else if (part.path("text").isTextual()
                        && !part.path("text").textValue().isEmpty()) {
                    if (separated) {
                        text.append('\n');
                        separated = false;
                    }
                    text.append(part.path("text").textValue());
                }
            }
            return text.isEmpty() ? null : text.toString();
        }
        return null;
    }

    /** The latest committed body of one child run, or null without one. （子の実行1件の最新のコミット済み本文。なければ null。） */
    public JsonNode childRunBody(String tenantId, String parentSessionId, String childRunId) {
        List<String> rows = jdbc.query(
                "SELECT record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND record_id = ?",
                (result, row) -> result.getString("record_resource_id"),
                tenantId, parentSessionId, childRunId);
        return rows.isEmpty() ? null
                : readTree(readResource(tenantId, parentSessionId, rows.getFirst()));
    }

    private void forEachJournalEvent(String tenantId, String sessionId, Consumer<JsonNode> visitor) {
        List<Long> heads = jdbc.query("SELECT compacted_through_revision"
                        + " FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'"
                        + " AND tenant_id = ? AND harness_session_id = ? AND session_id = ?",
                (result, row) -> result.getLong(1), tenantId, sessionId, sessionId);
        if (!heads.isEmpty() && heads.getFirst() != 0) {
            throw new IllegalStateException("Session " + sessionId
                    + "'s journal is compacted");
        }
        for (byte[] bytes : jdbc.query("SELECT record_bytes, journal_revision, record_digest,"
                        + " byte_length FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY journal_revision",
                (result, row) -> {
                    byte[] value = result.getBytes(1);
                    if (value == null && packs != null) {
                        value = packs.resolveBytes(tenantId, sessionId, result.getLong(2),
                                result.getString(3), result.getLong(4));
                    }
                    return value;
                }, tenantId, sessionId)) {
            if (bytes == null) {
                throw new IllegalStateException("Session " + sessionId
                        + "'s journal is unreadable");
            }
            for (String line : new String(bytes, StandardCharsets.UTF_8)
                    .split("\n")) {
                JsonNode record = line.isBlank() ? null : readTree(line);
                if (record == null) {
                    throw new IllegalStateException("Session " + sessionId
                            + "'s journal is unreadable");
                }
                JsonNode event = record.path("managedSession");
                if (event.isObject()) {
                    visitor.accept(event);
                }
            }
        }
    }

    /** A message body, joined from its parts when it was published in
     *
     * メッセージ本文。複数の断片に分けて公開された場合は連結し、インラインで保持していない部分が1つ
     * でもあれば null。
     * chunks; null while any part is not inline-held. */
    private byte[] readMessageBody(String tenantId, String sessionId, JsonNode ref) {
        byte[] bytes = readResourceBytes(tenantId, sessionId,
                ref.path("resourceId").asText());
        if (bytes == null
                || !"managed-message-chunks".equals(ref.path("kind").asText())) {
            return bytes;
        }
        JsonNode chunks = readTree(new String(bytes, StandardCharsets.UTF_8));
        if (chunks == null) {
            return null;
        }
        ByteArrayOutputStream joined = new ByteArrayOutputStream();
        for (JsonNode part : chunks.path("parts")) {
            byte[] chunk = readResourceBytes(tenantId, sessionId,
                    part.path("resourceId").asText());
            if (chunk == null) {
                return null;
            }
            joined.writeBytes(chunk);
        }
        return joined.toByteArray();
    }

    private static JsonNode readTree(String text) {
        if (text == null) {
            return null;
        }
        try {
            return MAPPER.readTree(text);
        } catch (Exception error) {
            return null;
        }
    }

    /** One non-terminal child run a closing Session still owns. （終了処理中の Session が今も所有する、終端に達していない子の実行1件。） */

    /**
     * The non-terminal child runs of one Session, for the close cascade:
     * task projections say what is still alive; the bodies name the child
     * Sessions (null when creation never attached). Like the relay's
     * discovery page, the cascade acts on both child Session kinds
     * (`child_agent` and `workflow`, #13803).
     *
     * 閉鎖の連鎖で扱う、1つの Session の未終了の子の実行。存続中のものはタスクの投影で判定し、子
     * Session は本文で特定する（作成時に接続できていなければ null）。中継の探索ページと同じく
     * child_agent と workflow の両方を扱う（#13803）。
     */
    public List<LiveScope> findLiveScopes(String tenantId, String parentSessionId) {
        return jdbc.query(
                "SELECT record_id, record_resource_id"
                        + " FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND delivery_state IS NOT NULL"
                        + " AND task_kind IN " + ChildResultRelayQueries.CHILD_SESSION_KINDS_SQL
                        + " AND task_state NOT IN ('completed', 'failed',"
                        + " 'cancelled')"
                        + " ORDER BY gmt_create, record_id",
                (result, row) -> new LiveScope(
                        result.getString("record_id"),
                        result.getString("record_resource_id")),
                tenantId, parentSessionId);
    }

    /** Whether a Session currently holds the acceptance of one child run. （Session が現在、特定の子の実行の受理記録を保持するかどうか。） */
    public boolean hasAcceptance(String tenantId, String sessionId, String childRunId) {
        return !jdbc.query(
                "SELECT record_id FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_acceptance'"
                        + " AND record_id = ?",
                (result, row) -> result.getString("record_id"), tenantId,
                sessionId, childRunId).isEmpty();
    }

    public String sessionStatus(String tenantId, String sessionId) {
        List<String> rows = jdbc.query(
                "SELECT status FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, row) -> result.getString("status"), tenantId,
                sessionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The child Session's newest Turn, or null while none exists. （子 Session の最新の Turn。まだなければ null。） */
    public TurnLine latestTurn(String tenantId, String sessionId) {
        return turnLine(tenantId, sessionId, "DESC");
    }

    /** H4d-b: the child Session's first Turn — the task its launch created
     *
     * H4d-b。子 Session の最初の Turn、すなわち起動時に一緒に作成したタスク。なければ null。
     * with it — or null while none exists. */
    public TurnLine firstTurn(String tenantId, String sessionId) {
        return turnLine(tenantId, sessionId, "ASC");
    }

    private TurnLine turnLine(String tenantId, String sessionId, String order) {
        List<TurnLine> rows = jdbc.query(
                "SELECT turn_id, status, completed_at, error_code,"
                        + " is_submission_attempted, harness_event_epoch"
                        + " FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY gmt_create " + order + ", turn_id "
                        + order + " LIMIT 1",
                (result, row) -> new TurnLine(result.getString("turn_id"),
                        result.getString("status"),
                        result.getObject("completed_at", Long.class),
                        result.getString("error_code"),
                        result.getBoolean("is_submission_attempted"),
                        result.getString("harness_event_epoch")),
                tenantId, sessionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The terminal result content: the completed Turn's newest assistant
     *
     * 終端結果の内容。完了した Turn の最新アシスタントメッセージのテキストを連結したもの。
     * まだなければ null。
     * message's joined text, or null while none exists. */
    public String terminalResultText(String tenantId, String sessionId, String turnId) {
        List<String[]> messages = jdbc.query(
                "SELECT parts_json, body_resource_ref FROM ma_message"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND item_type = 'message'"
                        + " AND item_role = 'assistant'"
                        + " ORDER BY last_sequence DESC, item_id DESC LIMIT 1",
                (result, row) -> new String[] {
                        result.getString("parts_json"), result.getString("body_resource_ref") },
                tenantId, sessionId, turnId);
        if (messages.isEmpty()) {
            return null;
        }
        // The body reference encodes (tenant, Session, resource id); the
        // resource row is keyed by that raw tuple, so decode the id and read
        // the body with the same integrity gate the join used to apply.
        // 本文参照はテナント、Session、リソース ID の組を符号化している。リソース行のキーは元の組
        // なので、ID を復号して、以前は結合時に適用していたのと同じ整合性検査で本文を読み取る。
        String body = messages.getFirst()[1] == null
                ? messages.getFirst()[0]
                : ChildMessageBodyText.read(jdbc, tenantId, sessionId, ManagedIdentityRef.decode(
                        messages.getFirst()[1].getBytes(StandardCharsets.US_ASCII)).get(2));
        try {
            JsonNode parts = MAPPER.readTree(body);
            if (!parts.isArray()) {
                throw new IllegalStateException("Message parts are not an ordered array");
            }
            List<JsonNode> text = new ArrayList<>();
            parts.forEach(part -> {
                if ("output_text".equals(part.path("type").asText())) {
                    text.add(part);
                }
            });
            text.sort(Comparator.comparingLong((JsonNode part) -> part.path("lastSequence").asLong())
                    .thenComparing(part -> part.path("partId").asText()));
            return text.isEmpty() ? null : String.join("\n", text.stream()
                    .map(part -> part.path("text").asText()).toList());
        } catch (IOException error) {
            throw new IllegalStateException("Message parts are invalid", error);
        }
    }

    private static String operationKey(String kind, String tenant, String parent, String run) {
        return ManagedIdentityRefs.operationRef(OperationKind.valueOf(kind).name(), tenant, "SESSION", parent, run, run);
    }

    public RelayRow claim(String tenantId, String parentSessionId, String childRunId, String creationKey, String owner, long leaseUntil, long now) {
        // The Harness supplies the run id under the converged child-run
        // identity contract (256). This ledger also mirrors it into
        // operation_id VARCHAR(128) under INSERT IGNORE, so the row write
        // keeps the tighter operation bound rather than letting MySQL
        // silently truncate a longer id into a duplicate.
        // Harness が統一された子実行識別子の契約（上限256）に従い実行 ID を渡す。この台帳では INSERT
        // IGNORE で operation_id VARCHAR(128) にも転記する。長い ID が MySQL で暗黙に切り詰められて重複
        // するのを防ぐため、行の書き込みには、より厳しい操作 ID の上限を適用する。
        BrokerValues.requireChildRunId(childRunId, "childRunId");
        BrokerValues.requireOperationId(childRunId, "childRunId");
        String request = MAPPER.createObjectNode().put("version", 1).put("creationKey", creationKey).toString();
        jdbc.update("INSERT IGNORE INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                        + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, ?, 'CHILD_SESSION_START', ?, ?, ?, 'CHILD_RUN', ?, ?, ?,"
                        + " 'creating', 'STARTING', ?, ?)",
                ManagedSchemaKeys.identity(operationKey("CHILD_SESSION_START", tenantId, parentSessionId, childRunId)),
                "SESSION", ManagedSchemaKeys.identity(parentSessionId),
                childRunId, tenantId, parentSessionId, ManagedSchemaKeys.identity(childRunId), ManagedSchemaKeys.key(request), request, now, now);
        RelayRow existing = find(tenantId, parentSessionId, childRunId);
        if (existing == null || !creationKey.equals(existing.creationKey())) {
            return null;
        }
        int claimed = jdbc.update("UPDATE ma_operation SET claim_owner = ?, claim_until = ?, claim_generation = claim_generation + 1, gmt_modified = ? WHERE operation_ref = ? AND state NOT IN ('done', 'orphaned', 'unknown') AND (claim_owner = ? OR claim_until IS NULL OR claim_until < ?)",
                owner, leaseUntil, now,
                ManagedSchemaKeys.identity(operationKey(existing.operationKind(), tenantId, parentSessionId, childRunId)), owner, now);
        return claimed == 1 ? find(tenantId, parentSessionId, childRunId) : null;
    }

    public RelayRow find(String tenantId, String parentSessionId, String childRunId) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch FROM ma_operation WHERE scope_kind = 'SESSION' AND scope_id = ? AND tenant_id = ? AND session_id = ? AND operation_id = ? AND operation_kind IN ('CHILD_SESSION_START', 'CHILD_SESSION_CLOSE') ORDER BY CASE WHEN operation_kind = 'CHILD_SESSION_CLOSE' THEN 0 ELSE 1 END LIMIT 1",
                (row, index) -> {
                    JsonNode request = readBody(row.getString("request_json"));
                    JsonNode result = readBody(row.getString("result_json"));
                    Long until = row.getObject("claim_until_epoch", Long.class);
                    String child = result.path("childSessionId").isTextual() ? result.path("childSessionId").asText() : null;
                    String error = result.path("lastError").isTextual() ? result.path("lastError").asText() : null;
                    return new RelayRow(row.getString("tenant_id"), row.getString("session_id"), row.getString("operation_id"),
                            request.path("creationKey").asText(), child, row.getString("state"), row.getString("claim_owner"),
                            until == null ? 0 : until, row.getInt("attempt_count"), row.getLong("available_at"),
                            error, row.getLong("gmt_create"), row.getLong("gmt_modified"), row.getLong("claim_generation"),
                            row.getString("operation_kind"));
                }, ManagedSchemaKeys.identity(parentSessionId), tenantId, parentSessionId, childRunId).stream().findFirst().orElse(null);
    }

    private static JsonNode readBody(String value) {
        return value == null ? MAPPER.createObjectNode() : JdbcManagedToolResultStore.parse(value);
    }

    private static String resultBody(String child, String error) {
        var body = MAPPER.createObjectNode().put("version", 1);
        if (child != null) {
            body.put("childSessionId", child);
        }
        if (error != null) {
            body.put("lastError", StringUtils.truncate(error, 1024));
        }
        return body.toString();
    }

    /**
     * The child Session the committed lineage names for one run, whatever
     * any ledger row remembers: createChildSession stamps the child's own
     * row before the relay records its answer, so a window where both the
     * parent body and the ledger lack the id still identifies the child
     * here — the disproving evidence for `not_started_proven`.
     *
     * ある実行のコミット済み系譜が示す子 Session。台帳に保存された値に依存しない。
     * createChildSession は中継が結果を記録する前に子自身の行へ系譜を記録するため、親の本文にも台帳
     * にも ID がまだない期間もここで子を特定できる。これは not_started_proven に対する反証である。
     */
    public String findLineageChild(String tenantId, String parentSessionId, String childRunId) {
        List<String> rows = jdbc.query("SELECT session_id FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND parent_session_id = ?"
                        + " AND parent_child_run_id = ?",
                (result, row) -> result.getString("session_id"), tenantId,
                parentSessionId, childRunId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    public void advance(RelayRow row, String owner, String state, String childSessionId, long nextRetryAt, String lastError, long leaseUntil, long now) {
        if (!Set.of("creating", "binding", "watching", "delivering", "close_debt").contains(state)) {
            throw new IllegalArgumentException("Unknown child operation state " + state);
        }
        if ("close_debt".equals(state) && !"CHILD_SESSION_CLOSE".equals(row.operationKind())) {
            retainCloseDebt(row, owner, "done", childSessionId, nextRetryAt, lastError, leaseUntil, now);
            return;
        }
        jdbc.update("UPDATE ma_operation SET state = ?, result_json = ?, available_at = ?, claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                state, resultBody(childSessionId, lastError), nextRetryAt, leaseUntil, now,
                ManagedSchemaKeys.identity(operationKey(row.operationKind(), row.tenantId(), row.parentSessionId(), row.childRunId())),
                owner, row.claimGeneration(), now);
    }

    /**
     * Retires the walk under its proven classification and parks the child close it still owes on
     * its own {@code CHILD_SESSION_CLOSE} row. The classification is the result's truth, never the
     * host's close capability: a run whose outcome was never witnessed stays {@code unknown} on
     * both the walk and its delivery row, exactly as when the close is admitted at once (#14165
     * FG10d found the debt arm writing {@code done}/{@code delivered} for such a run).
     *
     * 確認できた分類で中継の巡回を終了し、残っている子の閉鎖は独立した CHILD_SESSION_CLOSE
     * 行に保留する。分類が示すのは実行の結果であり、ホストに閉鎖能力があるかどうかではない。
     * 結果を観測できなかった実行は、ただちに閉鎖を受理する経路と同じく、巡回と配送行の双方で
     * unknown に保つ（#14165 FG10d で、残務経路がこの場合に done／delivered を書いていたことが判明
     * した）。
     */
    public void retainCloseDebt(RelayRow row, String owner, String classification, String childSessionId, long nextRetryAt, String lastError, long leaseUntil, long now) {
        if (!Set.of("done", "unknown").contains(classification)) {
            throw new IllegalArgumentException("Unknown close-debt classification " + classification);
        }
        if ("CHILD_SESSION_CLOSE".equals(row.operationKind())) {
            throw new IllegalArgumentException("A close-debt row cannot retain another close debt");
        }
        // The close-debt row mirrors the run id into operation_id
        // VARCHAR(128); keep the operation bound alongside the converged
        // child-run identity contract.
        // 閉鎖の残務行は実行 ID を operation_id VARCHAR(128) にも転記する。統一された子実行識別子の契約
        // とともに、操作 ID の上限も守る。
        BrokerValues.requireChildRunId(row.childRunId(), "childRunId");
        BrokerValues.requireOperationId(row.childRunId(), "childRunId");
        transactions.executeWithoutResult(status -> {
            int changed = jdbc.update("UPDATE ma_operation SET state = ?, claim_owner = NULL, claim_until = NULL, result_json = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                    classification, resultBody(childSessionId, lastError), now, ManagedSchemaKeys.identity(operationKey(row.operationKind(),
                            row.tenantId(), row.parentSessionId(), row.childRunId())), owner, row.claimGeneration(), now);
            if (changed != 1) {
                return;
            }
            String request = MAPPER.createObjectNode().put("version", 1).put("creationKey", row.creationKey()).toString();
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id, session_id, target_kind, target_id, request_digest, request_json, result_json, state, phase, claim_owner, claim_generation, claim_until, available_at, gmt_create, gmt_modified) VALUES (?, ?, ?, 'CHILD_SESSION_CLOSE', ?, ?, ?, 'CHILD_RUN', ?, ?, ?, ?, 'close_debt', 'CLOSING', ?, 1, ?, ?, ?, ?)",
                    ManagedSchemaKeys.identity(operationKey("CHILD_SESSION_CLOSE", row.tenantId(), row.parentSessionId(), row.childRunId())),
                    "SESSION", ManagedSchemaKeys.identity(row.parentSessionId()), row.childRunId(), row.tenantId(), row.parentSessionId(),
                    ManagedSchemaKeys.identity(row.childRunId()), ManagedSchemaKeys.key(request), request,
                    resultBody(childSessionId, lastError), owner, leaseUntil, nextRetryAt, now, now);
            recordDelivery(row, childSessionId, "done".equals(classification) ? "delivered" : classification, now);
        });
    }

    public void scheduleRetry(RelayRow row, String owner, long nextRetryAt, long leaseUntil, long now) {
        jdbc.update("UPDATE ma_operation SET available_at = ?, claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                nextRetryAt, leaseUntil, now, ManagedSchemaKeys.identity(operationKey(row.operationKind(), row.tenantId(),
                        row.parentSessionId(), row.childRunId())), owner, row.claimGeneration(), now);
    }

    public void defer(RelayRow row, String owner, long nextRetryAt, String lastError, long leaseUntil, long now) {
        jdbc.update("UPDATE ma_operation SET attempt_count = ?, available_at = ?, result_json = ?, claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                row.attempts() + 1, nextRetryAt, resultBody(row.childSessionId(), lastError), leaseUntil, now,
                ManagedSchemaKeys.identity(operationKey(row.operationKind(), row.tenantId(), row.parentSessionId(), row.childRunId())),
                owner, row.claimGeneration(), now);
    }

    public void classify(RelayRow row, String owner, String state, String lastError, long now) {
        if (!Set.of("done", "orphaned", "unknown").contains(state)) {
            throw new IllegalArgumentException("Unknown child result classification " + state);
        }
        transactions.executeWithoutResult(status -> {
            int changed = jdbc.update("UPDATE ma_operation SET state = ?, result_json = ?, claim_owner = NULL, claim_until = NULL, gmt_modified = ?, completed_at = ? WHERE operation_ref = ? AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                    state, resultBody(row.childSessionId(), lastError), now, now,
                    ManagedSchemaKeys.identity(operationKey(row.operationKind(), row.tenantId(), row.parentSessionId(), row.childRunId())),
                    owner, row.claimGeneration(), now);
            if (changed == 1 && !"CHILD_SESSION_CLOSE".equals(row.operationKind())) {
                recordDelivery(row, row.childSessionId(), "done".equals(state) ? "delivered" : state, now);
            }
        });
    }

    /**
     * The parent's consumption revision corrects the classification's
     * snapshot: classify may commit between acceptance and the wake Turn's
     * read, and a row left `pending` there would keep claiming a consumed
     * result never reached the parent. The parent's commit owns the fact,
     * so it amends the mirror in its own transaction; a row not written
     * yet is left to its classification, which reads the record's state.
     *
     * 親が消費をコミットしたリビジョンで、分類時のスナップショットを補正する。受理からウェイク用
     * Turn の読み取りまでの間に classify がコミットすることがあり、pending のままでは、消費済みの
     * 結果が親に届いていないと報告し続けてしまう。消費は親のコミットが確定させるので、
     * 同じトランザクションでミラーを更新する。まだ行がなければ、その後の分類が記録の状態を読み取って
     * 反映する。
     */
    public void markConsumed(String tenantId, String parentSessionId, String childRunId, long now) {
        jdbc.update("UPDATE ma_delivery SET consumption_state = 'consumed',"
                        + " gmt_modified = ? WHERE delivery_kind = 'CHILD_RESULT'"
                        + " AND tenant_id = ? AND source_scope_id = ?"
                        + " AND delivery_id = ?",
                now, tenantId, ManagedSchemaKeys.identity(parentSessionId), childRunId);
    }

    private void recordDelivery(RelayRow row, String child, String transport, long now) {
        String delivery = lockedDeliveryState(row.tenantId(), row.parentSessionId(), row.childRunId());
        String reception = Set.of("accepted", "consumed").contains(delivery == null ? "" : delivery) ? "accepted" : "pending";
        String consumption = "consumed".equals(delivery) ? "consumed" : "pending";
        jdbc.update("INSERT INTO ma_delivery (delivery_kind, tenant_id, source_scope_id, source_session_id,"
                        + " target_session_id, delivery_id, creation_key, payload_json, transport_state, reception_state,"
                        + " consumption_state, gmt_create, gmt_modified) VALUES ('CHILD_RESULT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                        + " ON DUPLICATE KEY UPDATE transport_state = VALUES(transport_state),"
                        + " reception_state = VALUES(reception_state), consumption_state = VALUES(consumption_state),"
                        + " gmt_modified = VALUES(gmt_modified)",
                row.tenantId(), ManagedSchemaKeys.identity(row.parentSessionId()), child == null ? row.parentSessionId() : child, row.parentSessionId(),
                row.childRunId(), row.creationKey(), resultBody(child, null), transport, reception, consumption, now, now);
    }
}
