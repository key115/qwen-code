package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.Body;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHistoryMaintenanceRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedMcpRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedTeamRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.ManagedCheckpointHistory;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import com.fasterxml.jackson.databind.node.TextNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * The Stage H records of each Managed Session, kept by the Session store in the transaction that
 * commits them: the latest revision of every record, its SessionTaskView projection and its
 * delivery line, which is the outbox. A revision the shared contract refuses fails the whole
 * commit, so the control plane never holds a record that the Session authority could not have
 * committed.
 *
 * 各 Managed Session の Stage H 記録を、Session ストアがそのコミットのトランザクション内で保持
 * する。各記録の最新リビジョン、その SessionTaskView 投影、アウトボックスをなす配送状態を含む。
 * 共有契約が拒否するリビジョンではコミット全体を失敗させ、Session の管理元がコミットできない記録
 * を制御プレーンが保持しないようにする。
 */
@Repository
public class JdbcManagedExtensionRecordStore
        implements ManagedExtensionRecordStore {
    private static final ObjectMapper JSON = JsonMapper.builder(JsonFactory
                    .builder().streamReadConstraints(StreamReadConstraints
                            .builder().maxNestingDepth(ManagedSessionStoreModels
                                    .MAX_JSON_DEPTH).build()).build())
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
    public JsonNode currentMcpSettings(String tenant, String session) { return ManagedMcpSettings.find(jdbc, tenant, session); }

    public static final String OPENING_COMMAND_QUERY = "SELECT COUNT(*) FROM"
            + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
            + " tenant_id = ? AND session_id = ? AND operation_id = ?";

    private static final Logger LOG = LoggerFactory.getLogger(
            JdbcManagedExtensionRecordStore.class);

    /**
     * A session message its Session's lineage refuses (H4d): only this store holds a child's
     * lineage, so it is a rollbackable non-commit.
     *
     * Session 自身の系譜が拒否する Session メッセージ（H4d）。子の系譜を保持するのはこのストアだけ
     * なので、ロールバック可能な未コミットとして扱う。
     */

    /**
     * A session command its Session's lineage refuses (H4e-b3): the same carve-out as the message
     * channel's, under its own code.
     *
     * Session 自身の系譜が拒否する Session コマンド（H4e-b3）。メッセージ経路と同じ例外扱いだが、
     * 固有のコードを使う。
     */

    private static final String EVENT_SUBTYPE = "managed_session_event_v1";
    private static final String HEADER_SUBTYPE = "managed_session_header_v1";
    private static final String COMMIT_SUBTYPE = "managed_session_commit_v1";
    private static final Set<String> EVENT_FIELDS = Set.of("v", "sequence",
            "eventId", "sessionKey", "kind", "occurredAt", "payload");
    private static final Set<String> EVENT_FIELDS_WITH_SUBJECT = Set.of("v",
            "sequence", "eventId", "sessionKey", "kind", "occurredAt",
            "subject", "payload");
    /** The event ids commitExtensionRecord assigns, {@code <domain>:<n>}.
     * commitExtensionRecord がイベントに付与する ID。ドメイン名と番号をコロンでつなぐ。
     */
    private static final Pattern RESERVED_EVENT_ID = Pattern.compile("^(?:"
            + String.join("|", ManagedExtensionProjection.RECORD_BODIES
                    .keySet().stream().sorted().toList())
            + "):[0-9]+$");
    private static final Pattern TASK_ID = Pattern.compile(
            "^task_([0-9a-f]{64})$");
    /** The task kinds a child Session of their own runs (H4b, H4c). （専用の子 Session が実行するタスクの種別（H4b、H4c）。） */
    private static final Set<String> CHILD_SESSION_TASK_KINDS = Set.of(
            "child_agent", "workflow");
    private static final Set<String> SESSION_KEY_FIELDS = Set.of("tenantId",
            "workspaceId", "sessionId");
    private static final Set<String> PAYLOAD_FIELDS = Set.of("domain",
            "version", "operationId", "recordRef");
    private static final String MODEL_CONTEXT_DOMAIN = "hosted_context_usage";
    private static final String MODEL_CONTEXT_ID = "latest";
    private static final String MODEL_USAGE_KIND = "managed-hosted-model-usage";
    // Parses as strictly as the Session authority's reader: no duplicate
    // keys, no trailing content, no deeper nesting, and, checked after
    // parsing, only finite numbers. The store never accepts a line or a body
    // that the authority could not read back.
    // 解析の厳格さを Session 管理元の読み取り側とそろえる。重複キー、末尾の余分な内容、深すぎるネスト
    // を許さず、解析後に数値がすべて有限であることも検査する。管理元が読み戻せない行や本文をストアが
    // 受理することはない。

    private final JdbcTemplate jdbc;
    private final AgentStateStore sessions;
    private final JdbcManagedTaskEventStore taskEvents;
    private final ManagedModelDiagnosticProjection modelDiagnostics;
    private final ManagedActivityDiagnosticProjection activityDiagnostics;
    private final ManagedMcpSettingsProjection mcpSettingsProjection;
    private JdbcJournalPacks packs;

    @Autowired(required = false)
    void setJournalPacks(JdbcJournalPacks packs) { this.packs = packs; }

    JdbcJournalPacks journalPacks() { return packs; }

    @Autowired
    public JdbcManagedExtensionRecordStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            AgentStateStore sessions, JdbcManagedTaskEventStore taskEvents) {
        this.jdbc = jdbc;
        this.sessions = sessions;
        this.taskEvents = taskEvents;
        this.modelDiagnostics = new ManagedModelDiagnosticProjection(jdbc, this);
        this.activityDiagnostics = new ManagedActivityDiagnosticProjection(jdbc, this);
        this.mcpSettingsProjection = new ManagedMcpSettingsProjection(jdbc, sessions);
    }

    /** A store beside no public Session table, which announces nothing. （公開 Session テーブルを伴わず、通知を出さないストア。） */
    public JdbcManagedExtensionRecordStore(JdbcTemplate jdbc) {
        this(jdbc, (AgentStateStore) null);
    }

    /** A store that journals its own task events beside the table. （テーブルと併せて自身のタスクイベントをジャーナルに記録するストア。） */
    public JdbcManagedExtensionRecordStore(JdbcTemplate jdbc,
            AgentStateStore sessions) {
        this(jdbc, sessions, new JdbcManagedTaskEventStore(jdbc));
    }

    /** A task's projection row and the resource holding its record's latest committed body.
     * タスクの投影行と、その記録の最新コミット済み本文を保持するリソース。
     */

    /**
     * H4f: the record a task id names and its latest committed body, which a task cancel reconciles
     * against — the authority's own durable statement, mirrored in the transaction that committed
     * it.
     *
     * H4f。タスク ID が指す記録と最新のコミット済み本文。タスク取消はこれを照合する。
     * 管理元自身の永続的な表明が、そのコミットと同じトランザクションでミラーに反映される。
     */

    public Optional<JsonNode> findRecord(String tenantId, String sessionId, String domain, String recordId) {
        Body body = ManagedExtensionProjection.RECORD_BODIES.get(domain);
        require(body != null, "Unknown extension record domain.");
        JsonNode record = recordBody(tenantId, sessionId,
                domain, recordId, id -> readResource(tenantId, sessionId, id));
        if (record != null) {
            body.require().accept(record);
        }
        return Optional.ofNullable(record);
    }

    public List<JsonNode> listRecords(String tenantId, String sessionId,
            String domain) {
        return ManagedExtensionQueries.records(jdbc, this, tenantId, sessionId, domain);
    }

    public String diagnosticReadRevision(String tenantId, String sessionId) {
        return ManagedExtensionQueries.readRevision(jdbc, tenantId, sessionId);
    }

    public Optional<JsonNode> diagnosticConfigRef(String tenantId, String sessionId) {
        return ManagedExtensionQueries.configRef(jdbc, tenantId, sessionId);
    }

    public List<JsonNode> diagnosticMcpRecordRefs(String tenantId, String sessionId, int limit) {
        return ManagedExtensionQueries.mcpRefs(jdbc, tenantId, sessionId, limit);
    }

    public JsonNode readExtensionContributions(String tenantId, String sessionId, JsonNode ref) {
        return ManagedExtensionAgentLaunch.readContributions(this, tenantId, sessionId, ref);
    }

    public Map<String, WebShellModelContext> findModelContexts(
            String tenantId, List<String> sessionIds) {
        return findModelContexts(jdbc, tenantId, sessionIds);
    }

    public ModelDiagnostics findModelDiagnostics(String tenantId, String sessionId) {
        return modelDiagnostics.findModelDiagnostics(tenantId, sessionId);
    }

    public JsonNode findActivityStatistics(String tenantId, String sessionId) {
        return activityDiagnostics.find(tenantId, sessionId,
                ManagedActivityDiagnostics.STATS, "latest");
    }

    boolean rebuildActivityBatch(String tenant, String workspace, String session, boolean hasActivityDiagnostics, long revision, long sequence, String digest,
            Function<String, StoredResource> resources) {
        return activityDiagnostics.rebuildBatch(tenant, workspace, session, hasActivityDiagnostics, revision, sequence, digest, resources);
    }

    public String diagnosticCommittedSequence(String tenantId, String sessionId) {
        return jdbc.queryForList("SELECT committed_sequence FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?"
                + " AND session_id = ? AND head_kind = 'MANAGED_SESSION'", Long.class,
                tenantId, sessionId, sessionId).stream()
                .findFirst().map(Object::toString).orElse(null);
    }

    public ActivityPage listActivity(String tenantId, String sessionId, String domain, long upperSequence,
            Long beforeCreatedAt, String beforeKey, int limit) {
        require(Set.of(ManagedActivityDiagnostics.TOOLS,
                ManagedActivityDiagnostics.FILES,
                ManagedActivityDiagnostics.SKILLS).contains(domain),
                "Invalid activity domain.");
        return activityDiagnostics.page(tenantId, sessionId, domain, upperSequence, beforeCreatedAt, beforeKey, limit);
    }

    static Map<String, WebShellModelContext> findModelContexts(JdbcTemplate jdbc,
            String tenantId, List<String> sessionIds) {
        if (sessionIds.isEmpty()) {
            return Map.of();
        }
        List<String> keys = new ArrayList<>();
        List<Object> arguments = new ArrayList<>();
        arguments.add(tenantId);
        for (String sessionId : sessionIds) {
            keys.add("(r.session_id = ?)");
            arguments.add(sessionId);
        }
        arguments.add(MODEL_CONTEXT_ID);
        arguments.add(MODEL_USAGE_KIND);
        arguments.add(ManagedModelDiagnostics.MAIN_KIND);
        Map<String, WebShellModelContext> contexts = new HashMap<>();
        jdbc.query("SELECT r.session_id, r.settled_at, u.kind, u.byte_length, u.sha256, u.inline_bytes"
                        + " FROM ma_session_record r JOIN ma_resource u ON"
                        + " u.resource_id = r.record_resource_id AND"
                        + " u.tenant_id = r.tenant_id AND u.session_id = r.session_id AND"
                        + " u.workspace_id = r.workspace_id JOIN ma_session s ON s.tenant_id ="
                        + " r.tenant_id AND s.session_id = r.session_id AND s.workspace_id ="
                        + " r.workspace_id WHERE r.tenant_id = ? AND (" + String.join(" OR ", keys)
                        + ") AND r.record_kind = 'DOMAIN' AND r.domain = 'hosted_context_usage'"
                        + " AND r.record_id = ? AND r.settled_at IS NOT NULL AND"
                        + " s.session_kind = 'PUBLIC' AND s.workspace_storage_id IS NOT NULL AND"
                        + " u.state = 'REFERENCED' AND u.kind IN (?, ?) AND"
                        + " u.schema_version = 1 AND u.storage_kind = 'MYSQL_INLINE' AND"
                        + " u.object_key IS NULL AND u.object_version_id IS NULL AND"
                        + " u.encryption_key_id IS NULL AND NOT EXISTS (SELECT 1 FROM ma_session_record c"
                        + " WHERE c.tenant_id = r.tenant_id AND c.session_id = r.session_id AND c.record_kind = 'DOMAIN'"
                        + " AND c.domain = 'hosted_context_compaction' AND c.revision > r.revision)"
                        + " AND u.byte_length BETWEEN 0 AND 65536"
                        + " AND OCTET_LENGTH(u.inline_bytes) <= 65536",
                row -> {
                    byte[] bytes = row.getBytes("inline_bytes");
                    if (bytes != null && bytes.length == row.getLong("byte_length")
                            && sha256(bytes).equals(row.getString("sha256"))) {
                        WebShellModelContext context = ManagedModelDiagnosticProjection.modelContext(bytes,
                                row.getLong("settled_at"), row.getString("kind"));
                        if (context != null) {
                            contexts.put(row.getString("session_id"), context);
                        }
                    }
                }, arguments.toArray());
        return contexts;
    }

    public Optional<JsonNode> latestHookRegistration(String tenantId, String sessionId) {
        return ManagedExtensionQueries.latestHook(jdbc, this, tenantId, sessionId);
    }

    /**
     * H4f: the task's record identity and latest committed body, or empty when the id names no task
     * of the Session.
     *
     * H4f。タスク記録の識別情報と最新コミット済み本文。その ID がこの Session のタスクを指さなければ
     * 空。
     */
    public Optional<TaskTarget> findTaskTarget(String tenantId,
            String sessionId, String taskId) {
        return ManagedExtensionQueries.target(jdbc, this, tenantId, sessionId, recordKey(taskId),
                (result, row) -> taskRow(result, tenantId, sessionId));
    }

    @Override
    public Optional<TaskTarget> findTaskTargetByRecord(String tenantId,
            String sessionId, String domain, String recordId) {
        return ManagedExtensionQueries.targetByRecord(jdbc, this, tenantId, sessionId, domain, recordId,
                (result, row) -> taskRow(result, tenantId, sessionId));
    }

    /** Reads only a committed resource in this Session's scope. （この Session のスコープにあるコミット済みリソースだけを読む。） */
    public JsonNode readRecordResource(String tenantId, String sessionId,
            JsonNode ref) {
        return readBody(readCommittedResource(tenantId, sessionId, ref));
    }

    public StoredResource readCommittedResource(String tenantId, String sessionId,
            JsonNode ref) {
        ManagedExtensionRecords.durableRef(ref, "recordResource");
        StoredResource resource = readResource(tenantId, sessionId,
                ref.get("resourceId").textValue());
        requireReference(resource, ref);
        return resource;
    }

    StoredResource readResource(String tenantId, String sessionId,
            String resourceId) {
        // Agent configuration and inherited extension packages are published once and stay
        // PUBLISHED for the Session's whole life: JournalResourceWrites.publishAgentResource
        // writes that state and no writer ever promotes those kinds to REFERENCED. The
        // transaction reader already treats PUBLISHED as their committed terminal state
        // (JournalStoreRows.storedResource / verifyStoredResource), so this record reader must
        // answer the same question the same way -- it asks that reader's own predicate,
        // JournalStoreRows.settledPublishedConfiguration, instead of restating the kind
        // whitelist and its per-kind byte bounds in SQL where the two copies could drift.
        // Every other kind still has to be REFERENCED.
        // The capture guards mirror that reader too: a deletion intent is refused outright, and a
        // non-NULL capture_state is refused unless it is VERIFIED. VERIFIED must stay readable --
        // ToolPublicationAdmissionStore.referenceCapturedResource promotes a captured receipt to
        // REFERENCED and MYSQL_INLINE without clearing it, while quarantine later sets QUARANTINED
        // on that same row and both readers refuse it.
        // エージェント設定と継承した拡張パッケージは一度だけ公開し、Session の存続中は PUBLISHED
        // のままである。JournalResourceWrites.publishAgentResource がこの状態を書き、これらの種別を
        // REFERENCED に昇格させる書き込み主体はいない。トランザクションの読み取り側
        // （JournalStoreRows.storedResource／verifyStoredResource）は PUBLISHED をこれらのコミット済み
        // 終端としてすでに扱うため、記録の読み取り側も同じ結論を返す。許可する種別と種別ごとのバイト制限
        // を SQL に二重定義せず、同じ判定 JournalStoreRows.settledPublishedConfiguration に委ねる。
        // 他の種別には引き続き REFERENCED が必要である。キャプチャの検査も共通で、削除意図があれば拒否
        // し、capture_state が非 NULL なら VERIFIED のときだけ許す。VERIFIED は読み取り可能なままに
        // する。ToolPublicationAdmissionStore.referenceCapturedResource は値を消さずに受領記録を
        // REFERENCED と MYSQL_INLINE に昇格させるためである。その後、隔離によって同じ行が QUARANTINED
        // になればどちらの読み取り側も拒否する。
        JournalStoreRows.ResourceRow resource = jdbc.query(
                                "SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND (state = 'REFERENCED' OR state = 'PUBLISHED') AND storage_kind = 'MYSQL_INLINE' AND object_key IS NULL AND object_version_id IS NULL AND encryption_key_id IS NULL AND (capture_state IS NULL OR capture_state = 'VERIFIED') AND deletion_operation_ref IS NULL",
                (result, row) -> JournalStoreRows.resourceRow(result),
                tenantId, sessionId, resourceId).stream()
                .filter(candidate -> "REFERENCED".equals(candidate.state())
                        || JournalStoreRows.settledPublishedConfiguration(candidate))
                .findFirst()
                .orElseThrow(() -> rejected("Missing committed MCP resource."));
        require(resource.bytes() != null
                && resource.bytes().length == resource.byteLength()
                && sha256(resource.bytes()).equals(resource.digest()),
                "The committed MCP resource is corrupt.");
        return new StoredResource(resource.resourceId(), resource.kind(),
                resource.schemaVersion(), resource.byteLength(),
                resource.digest(), resource.bytes());
    }

    /**
     * Collects the parsed records in the same pass; the head projection uses the last activation
     * payload.
     *
     * 同じ走査中に解析済み記録も集める。ヘッドの投影は最後の起動ペイロードを使う。
     */
    record ApplyResult(List<JsonNode> receipts, JsonNode lastActivation, List<JsonNode> records) {}

    /**
     * Applies the Stage H revisions that one journal transaction carries. It runs inside the
     * Session store's commit, after the transaction's resources are stored, so {@code resources}
     * reads each body verified. Every record line must be one the authority's reader can parse, and
     * every event line one its reader can read back: a line the authority would refuse at the next
     * open is refused here, so no commit can brick the Session it writes. A Stage H event must hold
     * its declared place among the transaction's {@code eventCount} events, and its transaction
     * must hold only those events and then its commit marker, as the authority writes it.
     *
     * 1つのジャーナルトランザクションが運ぶ Stage H リビジョンを適用する。Session ストアのコミット内
     * でトランザクションのリソースを保存した後に動くため、resources は検証済みの本文を読む。
     * すべての記録行は管理元が解析でき、イベント行も読み戻せる必要がある。管理元が次のオープンで拒否
     * する行はここで拒否して、コミットにより Session を開けなくなる事態を防ぐ。Stage H イベントは
     * トランザクションの eventCount 件の中で宣言した位置にあり、管理元が書くとおり、
     * そのトランザクションにはそれらのイベントと末尾のコミットマーカーだけが入る。
     */
    ApplyResult apply(String tenantId, String workspaceId, String sessionId,
            long firstSequence, int eventCount, byte[] recordBytes,
            Function<String, StoredResource> resources, long committedAt) {
        return apply(
                tenantId,
                workspaceId,
                sessionId,
                firstSequence,
                eventCount,
                recordBytes,
                resources,
                committedAt,
                null);
    }

    ApplyResult applyNative(
            String tenantId,
            String workspaceId,
            String sessionId,
            long firstSequence,
            int eventCount,
            byte[] recordBytes,
            Function<String, StoredResource> resources,
            long committedAt) {
        return apply(
                tenantId,
                workspaceId,
                sessionId,
                firstSequence,
                eventCount,
                recordBytes,
                resources,
                committedAt,
                ManagedCheckpointHistory.records(recordBytes));
    }

    private ApplyResult apply(
            String tenantId,
            String workspaceId,
            String sessionId,
            long firstSequence,
            int eventCount,
            byte[] recordBytes,
            Function<String, StoredResource> resources,
            long committedAt,
            List<JsonNode> nativeRecords) {
        String[] lines = new String(recordBytes, StandardCharsets.UTF_8)
                .split("\n");
        List<JsonNode> receipts = new ArrayList<>();
        List<JsonNode> records = new ArrayList<>();
        int applied = 0;
        JsonNode lastActivation = null;
        boolean shaped = true;
        boolean managed = false;
        String lastSubtype = null;
        for (int index = 0; index < lines.length; index++) {
            JsonNode record =
                    nativeRecords == null ? ManagedExtensionRecordStore.parse(lines[index]) : nativeRecords.get(index);
            if (record == null) {
                throw new ManagedAgentException(400,
                        ManagedSessionStoreModels.ERROR_INVALID_REQUEST,
                        "Record line " + (index + 1) + " is not a JSON object"
                                + " the Session authority can read.");
            }
            records.add(record);
            String subtype = record.path("subtype").textValue();
            lastSubtype = subtype;
            if (!EVENT_SUBTYPE.equals(subtype)) {
                if (HEADER_SUBTYPE.equals(subtype)
                        || COMMIT_SUBTYPE.equals(subtype)) {
                    managed = true;
                } else {
                    // The authority's reader tolerates a line of a subtype
                    // it does not know only before the Managed header.
                    // 管理元の読み取り側は未知のサブタイプの行を Managed ヘッダーより前に限り許容する。
                    require(!managed, "Record line " + (index + 1)
                            + " has the unknown subtype " + subtype
                            + " after the Managed header.");
                }
                // Every line inside the transaction's event range is an
                // event line: the reader refuses any other record there.
                // トランザクションのイベント範囲に入る行はすべてイベント行でなければならず、他の記録は
                // 読み取り時に拒否する。
                require(index >= eventCount, "Record line " + (index + 1)
                        + " is not an event line, yet it sits among the"
                        + " transaction's events.");
                shaped &= index >= eventCount;
                requireLineBytes(lines[index], index,
                        COMMIT_SUBTYPE.equals(subtype)
                                ? ManagedSessionStoreModels
                                        .MAX_COMMIT_MARKER_BYTES
                                : ManagedSessionStoreModels.MAX_EVENT_BYTES);
                continue;
            }
            managed = true;
            requireLineBytes(lines[index], index,
                    ManagedSessionStoreModels.MAX_EVENT_BYTES);
            require(index < eventCount, "The event of record line "
                    + (index + 1) + " is not one of the transaction's"
                    + " events.");
            JsonNode event = record.path("managedSession");
            JsonNode payload = event.path("payload");
            String kind = event.path("kind").textValue();
            String domain = "domain.committed".equals(kind)
                    ? payload.path("domain").textValue() : null;
            Body body = domain == null ? null
                    : ManagedExtensionProjection.RECORD_BODIES.get(domain);
            long occurredAt = requireEvent(event, tenantId, workspaceId,
                    sessionId, firstSequence + index, body == null);
            String eventId = event.path("eventId").textValue();
            if (body == null) {
                require(!RESERVED_EVENT_ID.matcher(eventId).matches(),
                        "event id " + eventId
                                + " is reserved for Stage H records.");
            } else {
                // A Stage H line carries its own domain's reserved id;
                // holding another domain's would collide with that domain's
                // next record, which could then never commit.
                // Stage H 行には自身のドメインの予約 ID を付ける。他のドメインの ID を使うとそちらの次の記録
                // と衝突し、その記録をコミットできなくなる。
                require(ownReservedId(eventId, domain),
                        "The Stage H record's event id " + eventId
                                + " is not its domain's reserved " + domain
                                + ":<n> id.");
            }
            if ("activation.changed".equals(kind)) {
                require(payload.path("activationId").isTextual()
                        && !payload.path("activationId").textValue().isEmpty()
                        && payload.path("activationId").textValue().length()
                                <= ManagedSessionStoreModels.MAX_ACTIVATION_ID_CHARS,
                        "Activation id must fit the journal head.");
                require(payload.path("phase").isTextual()
                        && !payload.path("phase").textValue().isEmpty()
                        && payload.path("phase").textValue().length()
                                <= ManagedSessionStoreModels.MAX_ACTIVATION_PHASE_CHARS,
                        "Activation phase must fit the journal head.");
                lastActivation = payload;
            }
            if ("tool.receipt".equals(kind)) {
                receipts.add(event);
            }
            activityDiagnostics.apply(tenantId, workspaceId, sessionId, event, resources);
            if ("context.compacted".equals(kind)) {
                projectContextCompaction(tenantId, workspaceId, sessionId, event, resources, occurredAt);
            }
            if (ManagedModelDiagnostics.KINDS.contains(payload.path("usageRef").path("kind").asText())) {
                require(List.of("model.attempt", "turn.settled").contains(kind), "Invalid model statistics carrier.");
                modelDiagnostics.projectModelStatistics(tenantId, workspaceId, sessionId, event,
                        payload.path("usageRef"), resources, occurredAt);
            }
            if ("history_maintenance".equals(domain)) {
                JsonNode maintenance = readBody(resources.apply(payload.path("recordRef").path("resourceId").asText()));
                ManagedHistoryMaintenanceRecords.requireRecord(maintenance);
                if (maintenance.path("schemaVersion").asInt() == 2 && !maintenance.path("modelStatsRef").isNull()) {
                    modelDiagnostics.projectModelStatistics(tenantId, workspaceId, sessionId, event,
                            maintenance.path("modelStatsRef"), resources, occurredAt);
                }
                if ("compressed".equals(maintenance.path("outcome").asText())) {
                    long compaction = maintenance.path("compactionRevision").longValue();
                    boolean sameTransaction = Arrays.stream(lines).map(ManagedExtensionRecordStore::parse)
                            .filter(Objects::nonNull).map(line -> line.path("managedSession"))
                            .anyMatch(candidate -> "context.compacted".equals(candidate.path("kind").asText())
                                    && candidate.path("sequence").longValue() == compaction
                                    && maintenance.path("operationId").asText().equals(
                                            candidate.path("payload").path("compactionId").asText()));
                    require(sameTransaction, "A compressed outcome commits atomically with its context snapshot.");
                }
            }
            if ("model.attempt".equals(kind)) {
                projectModelContext(tenantId, workspaceId, sessionId, event,
                        resources, occurredAt);
            }
            if (ManagedModelDiagnosticProjection.invalidatesContext(kind, domain)) {
                ManagedModelDiagnosticProjection.invalidateModelContext(jdbc, tenantId, sessionId);
            }
            if (!"domain.committed".equals(kind)) {
                continue;
            }
            // Run the payload checks for every domain.committed event, not
            // only ones with a parseable domain — a line without a textual
            // domain must not skip into the journal the reader refuses.
            // 解析可能な domain があるイベントに限らず、すべての domain.committed のペイロードを検証する。
            // 文字列の domain がない行が検査を通り、読み戻せないジャーナルに入るのを防ぐ。
            requireDomainCommitted(payload, domain, body != null);
            if (ManagedMcpSettings.DOMAIN.equals(domain)) {
                mcpSettingsProjection.project(tenantId, workspaceId, sessionId, payload, resources,
                        firstSequence + index, occurredAt, lines);
            }
            if (body != null) {
                require(applied == 0, "A transaction carries at most one"
                        + " Stage H record.");
                applyRevision(tenantId, workspaceId, sessionId, domain, body,
                        payload.get("operationId").textValue(),
                        payload.get("recordRef"),
                        firstSequence + index, occurredAt, resources,
                        () -> transactionInputIds(lines, eventCount), committedAt);
                applied++;
            }
        }
        require(applied == 0 || shaped && COMMIT_SUBTYPE.equals(lastSubtype),
                "A transaction with a Stage H record holds only its events,"
                        + " then its commit marker.");
        return new ApplyResult(List.copyOf(receipts), lastActivation, List.copyOf(records));
    }

    private void projectContextCompaction(String tenantId, String workspaceId, String sessionId,
            JsonNode event, Function<String, StoredResource> resources, long occurredAt) {
        if (sessions != null) {
            sessions.requireContextCompressionCommit(tenantId, sessionId,
                    event.path("payload").path("compactionId").asText());
        }
        JsonNode ref = event.path("payload").path("summaryRef");
        ManagedExtensionRecords.durableRef(ref, "compaction.summaryRef");
        StoredResource resource = resources.apply(ref.get("resourceId").textValue());
        requireReference(resource, ref);
        String ownerRef = sessionRecordOwnerRef(sessionId, "hosted_context_compaction", "latest");
        long sequence = event.get("sequence").longValue();
        int inserted = jdbc.update("INSERT IGNORE INTO ma_session_record (record_kind, tenant_id,"
                + " workspace_id, session_id, domain, record_id, revision, record_resource_id, gmt_create,"
                + " settled_at, first_sequence) VALUES ('DOMAIN', ?, ?, ?, 'hosted_context_compaction',"
                + " ?, ?, ?, ?, ?, ?)", tenantId, workspaceId, sessionId, "latest", sequence,
                resource.resourceId(), occurredAt, occurredAt, sequence);
        if (inserted == 0 && jdbc.update("UPDATE ma_session_record SET revision = ?, record_resource_id = ?, settled_at = ?"
                + " WHERE tenant_id = ? AND session_id = ? AND domain = 'hosted_context_compaction'"
                + " AND record_id = 'latest' AND revision < ?", sequence,
                resource.resourceId(), occurredAt, tenantId, sessionId, sequence) == 0) {
            return;
        }
        jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ? AND owner_kind = 'SESSION_RECORD'"
                + " AND owner_ref = ?", tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
        for (StoredResource referenced : historyResources(ref, resources)) {
            referenceProjectionResource(jdbc, ownerRef, sequence, tenantId, workspaceId, sessionId, referenced.resourceId());
        }
        ManagedModelDiagnosticProjection.clearLegacyModelContext(jdbc, tenantId, sessionId);
        ManagedModelDiagnosticProjection.invalidateModelContext(jdbc, tenantId, sessionId);
    }

    private static List<StoredResource> historyResources(JsonNode ref, Function<String, StoredResource> resources) {
        ManagedExtensionRecords.durableRef(ref, "history resource");
        StoredResource resource = resources.apply(ref.get("resourceId").textValue());
        requireReference(resource, ref);
        List<StoredResource> closure = new ArrayList<>();
        closure.add(resource);
        if ("managed-message-chunks".equals(resource.kind())) {
            JsonNode parts = readBody(resource).path("parts");
            require(parts.isArray() && !parts.isEmpty(), "A history chunk manifest must contain parts.");
            for (JsonNode part : parts) {
                ManagedExtensionRecords.durableRef(part, "history chunk part");
                require("managed-message-part".equals(part.path("kind").asText()),
                        "A history manifest must reference message parts.");
                StoredResource chunk = resources.apply(part.get("resourceId").textValue());
                requireReference(chunk, part);
                closure.add(chunk);
            }
        }
        return closure;
    }

    /** The SESSION_RECORD owner reference: the record's raw (Session, domain, record id) tuple.
     * SESSION_RECORD の所有者参照。記録の元の (Session, domain, record id) の組である。
     */
    static String sessionRecordOwnerRef(String sessionId, String domain, String recordId) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, sessionId, domain, recordId);
    }

    static void referenceProjectionResource(JdbcTemplate jdbc, String ownerRef, long revision,
            String tenantId, String workspaceId, String sessionId, String resourceId) {
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision,"
                + " tenant_id, workspace_id, session_id, resource_id, gmt_create) VALUES"
                + " ('SESSION_RECORD', ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSchemaKeys.identity(ownerRef), revision, tenantId, workspaceId, sessionId, resourceId);
    }

    private void projectModelContext(String tenantId, String workspaceId,
            String sessionId, JsonNode event,
            Function<String, StoredResource> resources, long occurredAt) {
        JsonNode payload = event.path("payload");
        JsonNode ref = payload.path("usageRef");
        if (!jdbc.queryForList("SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND record_kind = 'DOMAIN' AND domain = 'history_maintenance' AND settled_at IS NULL LIMIT 1",
                tenantId, sessionId).isEmpty()) {
            return;
        }
        if (!"output_committed".equals(payload.path("state").textValue())
                || !Set.of(MODEL_USAGE_KIND, ManagedModelDiagnostics.MAIN_KIND).contains(ref.path("kind").asText())
                || !ref.path("schemaVersion").isIntegralNumber()
                || !ref.path("schemaVersion").canConvertToLong()
                || ref.path("schemaVersion").longValue() != 1
                || jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?"
                        + " AND session_id = ? AND session_kind = 'PUBLIC' AND workspace_id = ?"
                        + " AND workspace_storage_id IS NOT NULL", Integer.class,
                        tenantId, sessionId, workspaceId) == 0) {
            return;
        }
        try {
            ManagedExtensionRecords.durableRef(ref, "Hosted model usage");
        } catch (InvalidRecordException error) {
            throw rejected(error.getMessage());
        }
        StoredResource resource = resources.apply(ref.get("resourceId").textValue());
        requireReference(resource, ref);
        require(resource.byteLength() <= ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES,
                "Hosted model usage exceeds the inline resource limit.");
        if (ManagedModelDiagnostics.MAIN_KIND.equals(resource.kind())) {
            JsonNode usage = readBody(resource);
            ManagedModelDiagnostics.requireBody(resource.kind(), usage);
            require(usage.get("context").isNull() || payload.path("attemptId").equals(usage.get("context").get("attemptId")),
                    "Context belongs to another model attempt.");
        }
        String ownerRef = sessionRecordOwnerRef(sessionId, MODEL_CONTEXT_DOMAIN, MODEL_CONTEXT_ID);
        long sequence = event.get("sequence").longValue();
        List<Long> previous = jdbc.queryForList("SELECT revision FROM ma_session_record"
                + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?", Long.class,
                tenantId, sessionId, MODEL_CONTEXT_DOMAIN, MODEL_CONTEXT_ID);
        if (!previous.isEmpty() && previous.getFirst() >= sequence) {
            return;
        }
        if (previous.isEmpty()) {
            jdbc.update("INSERT INTO ma_session_record (record_kind,"
                    + " tenant_id, workspace_id, session_id, domain, record_id, revision,"
                    + " record_resource_id, gmt_create, settled_at, first_sequence) VALUES"
                    + " ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", tenantId,
                    workspaceId, sessionId, MODEL_CONTEXT_DOMAIN, MODEL_CONTEXT_ID, sequence,
                    resource.resourceId(), occurredAt, occurredAt, sequence);
        } else {
            jdbc.update("UPDATE ma_session_record SET revision = ?, record_resource_id = ?,"
                    + " settled_at = ? WHERE tenant_id = ? AND session_id = ? AND domain = ?"
                    + " AND record_id = ? AND revision < ?", sequence, resource.resourceId(), occurredAt,
                    tenantId, sessionId, MODEL_CONTEXT_DOMAIN, MODEL_CONTEXT_ID, sequence);
        }
        jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                + " AND owner_kind = 'SESSION_RECORD' AND owner_ref = ?", tenantId, sessionId,
                ManagedSchemaKeys.identity(ownerRef));
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref,"
                + " owner_revision, tenant_id, workspace_id, session_id,"
                + " resource_id, gmt_create) VALUES ('SESSION_RECORD', ?, ?, ?, ?, ?, ?,"
                + " " + ManagedSchemaTime.SQL_NOW + ")", ManagedSchemaKeys.identity(ownerRef), sequence,
                tenantId, workspaceId, sessionId, resource.resourceId());
    }

    /**
     * A never-started verdict and the creation mint share one seam: this lock is the same row the
     * creation fence reads FOR UPDATE, so the mint's lineage write and the verdict's name serialize
     * against each other. The verdict must name exactly the Session the lineage proves minted —
     * unnamed orphans the mint, mismatched forges one — and null exactly when no lineage exists.
     * Package-visible for its H2 decision-table pin; the row lock it rides only binds inside the
     * commit transaction that calls it.
     *
     * 未開始という判定と子 Session の作成には共通の同期点がある。ここで取るのは作成時のフェンスが
     * FOR UPDATE で読む行と同じロックで、系譜の書き込みと判定での子の指定を直列化する。
     * 判定には作成済みと系譜が証明する Session を正確に記す。省略すると作成済み Session が孤立し、
     * 不一致なら誤った Session を作成済みとしてしまう。系譜が存在しないときだけ null とする。
     * H2 の判定表テスト用にパッケージ可視とする。行ロックが有効なのはここを呼ぶコミットの
     * トランザクション内だけである。
     */
    void reconcileNeverStartedVerdict(String tenantId, String sessionId,
            String domain, String recordId, JsonNode record) {
        jdbc.query("SELECT record_id FROM"
                        + " ma_session_record"
                        + " WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND record_id = ? FOR UPDATE",
                (result, rowNum) -> result.getString(1),
                tenantId, sessionId, domain, recordId);
        // The lineage read must be a locking read on purpose: under
        // REPEATABLE READ the transaction's snapshot was established by
        // the ordinary reads ahead of this gate, so a plain SELECT would
        // miss a mint committed after that snapshot even while the row
        // lock above serializes against the mint's own fence. A locking
        // read always sees the latest committed data on both InnoDB
        // isolation defaults — and takes the same extension-then-session
        // lock order the mint uses, so the seam never cycles.
        // 系譜の読み取りは意図してロック付きにする。REPEATABLE READ では先行の通常読み取りですでに
        // スナップショットができており、上の行ロックと作成フェンスが同期していても、普通の SELECT
        // はその後にコミットされた作成を見落とす。ロック付き読み取りは InnoDB のどちらの既定分離設定でも
        // 最新コミットを確認できる。作成側と同じ拡張記録 → Session のロック順のため、循環待ちも生じ
        // ない。
        List<String> lineage = jdbc.query(
                        "SELECT session_id FROM ma_session WHERE session_kind = 'PUBLIC' AND"
                            + " tenant_id = ? AND parent_session_id = ? AND parent_child_run_id = ?"
                            + " FOR UPDATE",
                (result, rowNum) -> result.getString(1), tenantId,
                sessionId, recordId);
        JsonNode named = record.get("childSessionId");
        String namedId = named == null || named.isNull() ? null
                : named.textValue();
        boolean lawfullyNamed = lineage.isEmpty() ? namedId == null
                : lineage.size() == 1 && lineage.getFirst().equals(namedId);
        if (!lawfullyNamed) {
            // Its own refusal code, not the generic record rejection:
            // the Hosted writer must classify this as a rollbackable
            // non-commit (an authority kept alive for the corrected
            // retry), never as a write failure that latches the parent's
            // Session log shut behind it.
            // 汎用の記録拒否でなく固有の拒否コードを返す。Hosted 側の書き込み主体はこれをロールバック可能
            // な未コミットと分類し、修正した要求を再試行できるよう管理主体を維持する。親の Session
            // ログを以後書き込み不能にする書き込み障害とは扱わない。
            throw new ManagedAgentException(409,
                    "child_run_lineage_minted",
                    "Child run " + recordId + "'s never-started verdict does"
                            + " not name the Session its creation minted.");
        }
    }

    boolean hasNewLifecycleDispatch(String tenantId, String sessionId, byte[] bytes,
            Function<String, StoredResource> resources) {
        return hasNewLifecycleDispatch(tenantId, sessionId, bytes, resources, false, false);
    }

    boolean hasNewLifecycleDispatch(String tenantId, String sessionId, byte[] bytes,
            Function<String, StoredResource> resources, boolean v2, boolean resourcePhase) {
        boolean dispatch = false;
        var revisions = new HashMap<String, JsonNode>();
        for (String line : new String(bytes, StandardCharsets.UTF_8).split("\n")) {
            JsonNode parsed = ManagedExtensionRecordStore.parse(line);
            if (parsed == null) {
                throw new ManagedAgentException(400,
                        ManagedSessionStoreModels.ERROR_INVALID_REQUEST,
                        "Record line is not a JSON object the Session authority can read.");
            }
            JsonNode event = parsed.path("managedSession");
            JsonNode payload = event.path("payload");
            if ("input.accepted".equals(event.path("kind").asText())
                    || "tool.intent".equals(event.path("kind").asText())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
            if ("model.attempt".equals(event.path("kind").asText())
                    && "started".equals(payload.path("state").asText())) {
                if (v2) {
                    throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
                }
                dispatch = true;
            }
            if (!"domain.committed".equals(event.path("kind").asText())) {
                continue;
            }
            String domain = payload.path("domain").asText();
            // A lifecycle-claimed owner also owes its own child-cleanup
            // records (dispatch, attach, cancel, close_scope): they are
            // lifecycle work, never new ordinary work — but they never
            // enter the hook dispatch analysis or its network re-verify.
            // ライフサイクル処理権を取得済みの所有者には、自身の子の後処理記録（dispatch、attach、cancel、
            // close_scope）も必要である。これらは新規の通常作業でなくライフサイクル作業であり、
            // フックのディスパッチ解析やそのネットワーク再検証には含めない。
            boolean hookDomain = "hook_execution".equals(domain)
                    || "hook_registration".equals(domain);
            if (v2 && (resourcePhase || List.of("monitor_run", "mcp_configuration", "mcp_operation",
                    "schedule", "automation_run", "session_message", "channel_delivery", "tool_stage").contains(domain))) {
                if (!List.of("monitor_run", "child_run", "child_acceptance", "mcp_configuration", "mcp_operation",
                        "hook_execution", "hook_registration", "schedule", "automation_run", "session_message", "channel_delivery", "tool_stage").contains(domain)) {
                    throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
                }
                JsonNode next = readBody(resources.apply(payload.path("recordRef").path("resourceId").asText()));
                JsonNode previous = previousLifecycleRecord(tenantId, sessionId, domain, next, revisions);
                if (previous == null || requiresLifecycleDispatch(previous, next)
                        || !ManagedExtensionProjection.RECORD_BODIES.get(domain).isSuccessor().test(previous, next)) {
                    throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
                }
                continue;
            }
            if (!hookDomain
                    && !"child_run".equals(domain)
                    && !"child_acceptance".equals(domain)) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
            if (hookDomain) {
                JsonNode next = readBody(resources.apply(
                        payload.path("recordRef").path("resourceId").asText()));
                JsonNode previous = previousLifecycleRecord(tenantId,
                        sessionId, domain, next, revisions);
                if (requiresLifecycleDispatch(previous, next)) {
                    dispatch = true;
                }
            }
        }
        return dispatch;
    }

    void requireLifecycleSettlement(String tenantId, String sessionId, byte[] bytes,
            Function<String, StoredResource> resources) {
        var revisions = new HashMap<String, JsonNode>();
        for (String line : new String(bytes, StandardCharsets.UTF_8).split("\n")) {
            JsonNode parsed = ManagedExtensionRecordStore.parse(line);
            if (parsed == null) {
                throw new ManagedAgentException(400,
                        ManagedSessionStoreModels.ERROR_INVALID_REQUEST,
                        "Record line is not a JSON object the Session authority can read.");
            }
            JsonNode event = parsed.path("managedSession");
            String kind = event.path("kind").asText();
            JsonNode payload = event.path("payload");
            if ("input.accepted".equals(kind) || "tool.intent".equals(kind)
                    || "model.attempt".equals(kind) && "started".equals(payload.path("state").asText())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
            if (!"domain.committed".equals(kind)) {
                continue;
            }
            String domain = payload.path("domain").asText();
            if (!List.of("hook_execution", "hook_registration").contains(domain)) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
            JsonNode next = readBody(resources.apply(payload.path("recordRef").path("resourceId").asText()));
            JsonNode previous = previousLifecycleRecord(tenantId, sessionId, domain, next, revisions);
            if (previous == null || requiresLifecycleDispatch(previous, next)) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
        }
    }

    private JsonNode previousLifecycleRecord(String tenantId, String sessionId, String domain, JsonNode next,
            Map<String, JsonNode> revisions) {
        String id = ManagedExtensionProjection.RECORD_BODIES.get(domain).recordId().apply(next);
        String key = domain + ":" + id;
        JsonNode previous = revisions.get(key);
        if (previous == null) {
            previous = jdbc.queryForList(
                                    "SELECT record_resource_id FROM ma_session_record WHERE"
                                        + " record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND"
                                        + " domain = ? AND record_id = ?",
                String.class, tenantId, sessionId, domain, id).stream().map(resource -> {
                    JsonNode record = readBody(readResource(tenantId, sessionId, resource));
                    ManagedExtensionProjection.RECORD_BODIES.get(domain).require().accept(record);
                    return record;
                }).findFirst().orElse(null);
        }
        revisions.put(key, next);
        return previous;
    }

    private boolean requiresLifecycleDispatch(JsonNode previous, JsonNode next) {
        if (previous == null) {
            return "dispatch_started".equals(next.path("run").path("execution").asText());
        }
        JsonNode before = previous.path("run");
        JsonNode after = next.path("run");
        String execution = before.path("execution").asText();
        if (!List.of("", "intent").contains(execution) && !before.path("runtime").equals(after.path("runtime"))) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
        }
        return "intent".equals(execution) && !List.of("intent", "not_started_proven").contains(after.path("execution").asText());
    }

    public TaskPage listTasks(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTaskId, int limit) {
        return ManagedExtensionQueries.tasks(jdbc, tenantId, sessionId, beforeCreatedAt, recordKey(beforeTaskId), limit, false,
                (result, row) -> taskRow(result, tenantId, sessionId));
    }

    public TaskPage listChildTasks(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTaskId, int limit) {
        return ManagedExtensionQueries.tasks(jdbc, tenantId, sessionId, beforeCreatedAt, recordKey(beforeTaskId), limit, true,
                (result, row) -> taskRow(result, tenantId, sessionId));
    }

    public Optional<TaskRow> findTask(String tenantId, String sessionId,
            String taskId) {
        return ManagedExtensionQueries.task(jdbc, tenantId, sessionId, recordKey(taskId),
                (result, row) -> taskRow(result, tenantId, sessionId));
    }

    @Override
    public Map<String, TaskRow> findTasks(String tenantId, String sessionId,
            List<String> taskIds) {
        Set<String> recordKeys = new HashSet<>();
        for (String taskId : taskIds) {
            String key = recordKey(taskId);
            if (key != null) {
                recordKeys.add(key);
            }
        }
        Map<String, TaskRow> byKey = ManagedExtensionQueries.tasksByRecordKeys(jdbc, tenantId, sessionId,
                recordKeys, (result, row) -> taskRow(result, tenantId, sessionId));
        Map<String, TaskRow> byTaskId = new HashMap<>();
        for (var entry : byKey.entrySet()) {
            byTaskId.put(ManagedExtensionProjection
                    .taskId(entry.getKey()), entry.getValue());
        }
        return byTaskId;
    }

    /**
     * #13746 F2: the child Session that runs a child agent or workflow task, once the run's
     * committed record names it (the attach, or a verdict that names a minted child), else null.
     * The record body is the only place that fact lives; no other kind has a child Session.
     *
     * #13746 F2。子エージェントまたはワークフローのタスクを実行する子 Session。接続または作成済みの
     * 子を示す判定で、実行のコミット済み記録に子の名前が載った後に返し、それ以前は null。
     * その情報は記録本文にだけ存在し、他種のタスクには子 Session がない。
     */

    public Long activeChildCount(String tenantId, String sessionId) {
        if (sessions == null || sessions.requireSession(tenantId, sessionId).publicChildAgentsVersion() != 1) {
            return null;
        }
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE"
                        + " record_kind = 'DOMAIN' AND tenant_id = ?"
                        + " AND session_id = ? AND task_kind = 'child_agent'"
                        + " AND task_state NOT IN ('completed', 'failed', 'cancelled')",
                Long.class, tenantId, sessionId);
    }

    public String childSessionId(String tenantId, String sessionId, TaskRow task) {
        return childTaskDetails(tenantId, sessionId, task).sessionId();
    }

    public ChildTaskDetails childTaskDetails(String tenantId, String sessionId, TaskRow task) {
        if (!CHILD_SESSION_TASK_KINDS.contains(task.kind())) {
            return new ChildTaskDetails(null, null, null);
        }
        JsonNode record = readBody(readResource(tenantId, sessionId, task.resourceId()));
        JsonNode named = record.get("childSessionId");
        String childId = named == null || named.isNull() ? null : named.textValue();
        boolean publicParent = sessions != null
                && sessions.requireSession(tenantId, sessionId).publicChildAgentsVersion() == 1;
        var child = !publicParent || childId == null ? null : sessions.requireSession(tenantId, childId);
        boolean publicChild = child != null && child.publicChildAgentsVersion() == 1;
        return new ChildTaskDetails(childId,
                publicParent && "child_agent".equals(task.kind()) ? record.path("stopRequested").booleanValue() : null,
                publicChild ? child.approvalMode() : null);
    }

    /**
     * The event-level checks the Session authority's reader runs on every event line: a closed
     * envelope with an optional subject, version 1, the sequence of the line's place among the
     * transaction's events, a well-formed id, this Session's closed key, and a valid time and kind.
     * The authority never gives a Stage H record event a subject, so only the other event lines may
     * carry one. Returns the event's time.
     *
     * Session の管理元が全イベント行で行うイベント単位の検査。エンベロープのキーを限定し subject
     * は任意、バージョンは1とする。トランザクション内のイベント位置に対応するシーケンス、正しい形式
     * の ID、この Session に固有のキー一式、有効な時刻と種別を要求する。管理元は Stage H
     * の記録イベントには subject を付けないので、他のイベント行だけが subject を持てる。
     * イベントの時刻を返す。
     */
    private static long requireEvent(JsonNode event, String tenantId,
            String workspaceId, String sessionId, long sequence,
            boolean allowSubject) {
        Set<String> allowed = allowSubject
                ? EVENT_FIELDS_WITH_SUBJECT : EVENT_FIELDS;
        boolean closed = event != null && event.isObject()
                && EVENT_FIELDS.stream().allMatch(event::has)
                && event.size() <= allowed.size()
                && (!event.has("subject") || event.get("subject").isObject());
        if (closed) {
            for (Iterator<String> names = event.fieldNames();
                    names.hasNext();) {
                if (!allowed.contains(names.next())) {
                    closed = false;
                    break;
                }
            }
        }
        require(event == null || !event.isObject() || !event.has("subject")
                || event.get("subject").isObject(),
                "event.subject must be a JSON object");
        require(closed, "event must be an object with exactly "
                + EVENT_FIELDS
                + (allowSubject ? " and an optional subject" : ""));
        // The reader checks the payload's value shape for every kind,
        // before any per-kind schema.
        // 読み取り側は種類別のスキーマの前に、どの種類でもペイロードの値の形状を検査する。
        require(event.get("payload").isObject(),
                "event.payload must be a JSON object");
        long occurredAt;
        try {
            ManagedExtensionRecords.count(event.get("v"), 1, 1, "event.v");
            ManagedExtensionRecords.count(event.get("sequence"), sequence,
                    sequence, "event.sequence");
            ManagedExtensionRecords.id(event.get("eventId"), "event.eventId");
            occurredAt = ManagedExtensionRecords.count(event.get(
                    "occurredAt"), 0, ManagedExtensionRecords.MAX_TIME,
                    "event.occurredAt");
            ManagedExtensionRecords.closed(event.get("sessionKey"),
                    SESSION_KEY_FIELDS, "event.sessionKey");
            ManagedExtensionRecords.oneOf(event.get("kind"),
                    ManagedExtensionRecords.EVENT_KINDS, "event.kind");
        } catch (InvalidRecordException error) {
            throw rejected(error.getMessage());
        }
        JsonNode key = event.get("sessionKey");
        require(tenantId.equals(key.get("tenantId").textValue())
                && workspaceId.equals(key.get("workspaceId").textValue())
                && sessionId.equals(key.get("sessionId").textValue()),
                "The event names another Session.");
        return occurredAt;
    }

    /**
     * The payload checks the Session authority's reader runs on every domain.committed event: a
     * closed payload whose domain is in the v1 index, of version 1, whose operation is an id and
     * whose reference names a version 1 record of the domain, whether or not the domain has a
     * record body here.
     *
     * Session の管理元がすべての domain.committed イベントに行うペイロード検査。キーは所定の集合に
     * 限り、ドメインは v1 索引に含まれ、バージョンは1、operation は ID、参照先はそのドメインの
     * バージョン1の記録であることを求める。ここにそのドメインの記録本文があるかどうかは問わない。
     */
    private static void requireDomainCommitted(JsonNode payload,
            String domain, boolean stageH) {
        require(!JdbcHarnessPlacementStore.RELEASE_DOMAIN.equals(domain),
                "Harness release receipts can only be written by the ownership release transaction.");
        try {
            ManagedExtensionRecords.closed(payload, PAYLOAD_FIELDS,
                    "event.payload");
            ManagedExtensionRecords.oneOf(payload.get("domain"),
                    ManagedExtensionRecords.DOMAINS, "event.payload.domain");
            ManagedExtensionRecords.count(payload.get("version"), 1, 1,
                    "event.payload.version");
            ManagedExtensionRecords.id(payload.get("operationId"),
                    "event.payload.operationId");
            ManagedExtensionRecords.durableRef(payload.get("recordRef"),
                    "event.payload.recordRef");
        } catch (InvalidRecordException error) {
            throw rejected(error.getMessage());
        }
        JsonNode recordRef = payload.get("recordRef");
        require(("managed-" + domain).equals(recordRef.get("kind")
                .textValue()) && recordRef.get("schemaVersion")
                        .longValue() == 1,
                (stageH ? "The Stage H record" : "The record event")
                        + " must reference managed-" + domain + " version"
                        + " 1.");
    }

    private static void requireLineBytes(String line, int index,
            int maximum) {
        require(line.getBytes(StandardCharsets.UTF_8).length <= maximum,
                "Record line " + (index + 1) + " exceeds " + maximum
                        + " UTF-8 bytes, which the Session authority cannot"
                        + " read back.");
    }

    /**
     * The resource of one committed record that an indexed Hook projection matches, if any.
     * Admission keeps the records under one key in agreement, so comparing with one of them decides
     * as all would.
     *
     * 索引付きの Hook 投影に合致するコミット済み記録1件のリソース。該当するものがある場合に返す。
     * 同じキーの記録は受け入れ時に一致を保証しているため、1件との照合で全件と同じ判定になる。
     */
    private Optional<String> hookRecordResource(String where,
            Object... arguments) {
        return jdbc.query("SELECT record_resource_id FROM"
                        + " ma_session_record WHERE record_kind = 'DOMAIN' AND "
                        + where + " LIMIT 1",
                (result, row) -> result.getString("record_resource_id"),
                arguments).stream().findFirst();
    }

    /**
     * The ids of the inputs a transaction accepts, one per input event (a repeated id stays
     * repeated), read only when a record must bind to them.
     *
     * トランザクションの各入力イベントが受理する入力 ID。イベントごとに1件で、同じ ID の繰り返しも
     * 残す。記録を入力に結び付ける必要がある場合だけ読む。
     */
    private static List<String> transactionInputIds(String[] lines,
            int eventCount) {
        List<String> inputs = new ArrayList<>();
        for (int index = 0; index < Math.min(eventCount, lines.length);
                index++) {
            JsonNode event = ManagedExtensionRecordStore.parse(lines[index]);
            if (event != null && EVENT_SUBTYPE.equals(event.path("subtype")
                    .textValue()) && "input.accepted".equals(event
                            .path("managedSession").path("kind").textValue())) {
                inputs.add(event.path("managedSession").path("payload")
                        .path("inputId").textValue());
            }
        }
        return inputs;
    }

    private void applyRevision(String tenantId, String workspaceId,
            String sessionId, String domain, Body body, String operationId,
            JsonNode recordRef, long sequence, long occurredAt,
            Function<String, StoredResource> resources,
            Supplier<List<String>> inputIds, long committedAt) {
        String resourceId = recordRef.get("resourceId").textValue();
        StoredResource resource = resources.apply(resourceId);
        require(resource.kind().equals(recordRef.get("kind").textValue())
                && resource.schemaVersion() == 1
                && resource.byteLength() == recordRef.get("byteLength")
                        .longValue()
                && resource.digest().equals(recordRef.get("digest")
                        .textValue()),
                "The Stage H record does not match its resource.");
        JsonNode record = readBody(resource);
        try {
            body.require().accept(record);
        } catch (InvalidRecordException error) {
            throw rejected(error.getMessage());
        }
        if (List.of("mcp_configuration", "mcp_operation", "hook_registration", "hook_execution", "tool_stage").contains(domain)) {
            for (String field : List.of("catalogRef", "argsRef", "resultRef", "planRef", "inputRef", "permissionRef")) {
                JsonNode ref = record.get(field);
                if (ref != null && !ref.isNull()) {
                    requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
                }
            }
        }
        if (domain.equals("history_maintenance")) {
            for (String field : List.of("requestRef", "candidateRef")) {
                JsonNode ref = record.get(field);
                if (ref != null && !ref.isNull()) {
                    historyResources(ref, resources);
                }
            }
        }
        if (domain.equals("child_run")) {
            for (String field : List.of("commandRef", "startReceiptRef", "outputRef",
                    "inputRef", "resultRef", "terminalReceiptRef")) {
                JsonNode ref = record.get(field);
                if (ref != null && !ref.isNull()) {
                    requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
                }
            }
            require(!ManagedExtensionRecords.isChildSessionRun(record)
                    || record.get("depth").longValue() != 1
                    || record.get("rootSessionId").textValue()
                            .equals(sessionId),
                    "Child run rootSessionId must be this Session for a"
                            + " first-level child.");
            JsonNode stopReasonNode = record.get("stopReason");
            JsonNode executionNode = record.get("run").get("execution");
            if (stopReasonNode != null && !stopReasonNode.isNull()
                    && executionNode != null && "not_started_proven"
                            .equals(executionNode.textValue())) {
                reconcileNeverStartedVerdict(tenantId, sessionId, domain,
                        body.recordId().apply(record), record);
            }
        }
        if (domain.equals("child_acceptance")) {
            for (String field : List.of("contentRef", "terminalReceiptRef")) {
                JsonNode ref = record.get(field);
                if (ref != null && !ref.isNull()) {
                    requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
                }
            }
        }
        if (domain.equals("session_message")) {
            JsonNode ref = record.get("contentRef");
            requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
        }
        if (domain.equals("session_command")) {
            JsonNode argsRef = record.get("argsRef");
            requireReference(resources.apply(argsRef.get("resourceId").textValue()), argsRef);
            JsonNode replyRef = record.get("replyRef");
            if (replyRef != null && !replyRef.isNull()) {
                requireReference(resources.apply(replyRef.get("resourceId").textValue()), replyRef);
            }
        }
        if (List.of("team_task", "team_message", "team_plan").contains(domain)) {
            for (String field : List.of("descriptionRef", "metadataRef", "contentRef",
                    "planRef", "feedbackRef")) {
                JsonNode ref = record.get(field);
                if (ref != null && !ref.isNull()) {
                    requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
                }
            }
        }
        if (domain.equals("automation_run")) {
            // The gate probe output a claim recorded, closed over the Session's
            // resources like every other reference a body names.
            // 取得した処理権が記録したゲートのプローブ出力。本文にある他の参照と同じく、この Session
            // のリソース内に限定する。
            JsonNode gateOutputRef = record.get("gateOutputRef");
            if (gateOutputRef != null && !gateOutputRef.isNull()) {
                requireReference(resources.apply(gateOutputRef.get("resourceId").textValue()),
                        gateOutputRef);
            }
        }
        if (domain.equals("schedule")) {
            JsonNode ref = record.get("promptRef");
            requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
            // H6b: a persistent definition lives in its target Session.
            // H6b。永続的な定義は対象 Session に属する。
            require(!"persistent".equals(record.get("sessionMode").textValue())
                    || sessionId.equals(record.get("targetSessionId").textValue()),
                    "Schedule targetSessionId must be this Session for a"
                            + " persistent definition.");
        }
        if (domain.equals("monitor_run")) {
            for (String field : List.of("commandRef", "startReceiptRef", "outputRef",
                    "lastObservationRef")) {
                JsonNode ref = record.get(field);
                if (ref != null && !ref.isNull()) {
                    requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
                }
            }
        }
        if (domain.equals("channel_route")) {
            JsonNode ref = record.get("policyRef");
            requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
        }
        if (domain.equals("channel_delivery")) {
            JdbcChannelInstanceStore.requireReconciliationFence(jdbc, tenantId, sessionId,
                    record.get("deliveryId").textValue(), operationId);
            JsonNode ref = record.get("contentRef");
            requireReference(resources.apply(ref.get("resourceId").textValue()), ref);
            for (JsonNode segment : record.get("segments")) {
                JsonNode segmentRef = segment.get("contentRef");
                requireReference(resources.apply(segmentRef.get("resourceId").textValue()),
                        segmentRef);
                JsonNode proofRef = segment.get("receipt").get("proofRef");
                if (proofRef != null && !proofRef.isNull()) {
                    requireReference(resources.apply(proofRef.get("resourceId").textValue()),
                            proofRef);
                }
            }
        }
        if (domain.equals("hook_execution")) {
            StoredResource plan = resources.apply(record.get("planRef").get("resourceId").textValue());
            if (plan.kind().equals("managed-hook-plan")) {
                JsonNode messagesRef = readBody(plan).get("messagesRef");
                if (messagesRef != null && !messagesRef.isNull()) {
                    try {
                        ManagedExtensionRecords.durableRef(messagesRef, "plan.messagesRef");
                        StoredResource messages = resources.apply(messagesRef.get("resourceId").textValue());
                        requireReference(messages, messagesRef);
                        require(List.of("managed-hook-messages", "managed-hook-message-chunks").contains(messages.kind()),
                                "The Hook plan must reference a messages snapshot or chunk"
                                        + " manifest.");
                        if (messages.kind().equals("managed-hook-message-chunks")) {
                            JsonNode parts = readBody(messages).get("parts");
                            require(parts != null && parts.isArray(), "The Hook messages manifest must contain parts.");
                            for (JsonNode part : parts) {
                                ManagedExtensionRecords.durableRef(part, "messages.parts");
                                require("managed-hook-message-part".equals(part.get("kind").textValue()),
                                        "The Hook messages manifest must reference message parts.");
                                requireReference(resources.apply(part.get("resourceId").textValue()), part);
                            }
                        }
                    } catch (InvalidRecordException error) {
                        throw rejected(error.getMessage());
                    }
                }
            }
        }
        String recordId = body.recordId().apply(record);
        try {
            ManagedExtensionRecords.id(TextNode.valueOf(recordId), "recordId", 256);
        } catch (InvalidRecordException error) {
            throw rejected(error.getMessage());
        }
        String recordKey = ManagedExtensionProjection.recordKey(sessionId,
                domain, recordId);
        String ownerRef = sessionRecordOwnerRef(sessionId, domain, recordId);
        // The raw Hook admission identities the indexed columns keep unique; they
        // never change across a record's revisions, so the first revision's
        // projection holds for every later one.
        // 索引列で一意性を保証する元の Hook 受け入れ識別情報。記録を改訂しても変わらないため、
        // 最初のリビジョンの投影が以後のすべてに当てはまる。
        String onceKey = null;
        String occurrenceId = null;
        Long ordinal = null;
        String definitionId = null;
        Long definitionRevision = null;
        if (domain.equals("hook_execution")) {
            onceKey = record.get("onceKey").isNull() ? null
                    : record.get("onceKey").textValue();
            occurrenceId = record.get("occurrenceId").textValue();
            ordinal = record.get("ordinal").longValue();
        } else if (domain.equals("hook_registration")) {
            JsonNode definition = record.get("run").get("definition");
            definitionId = definition.get("definitionId").textValue();
            definitionRevision = definition.get("definitionRevision").longValue();
        }
        if (domain.equals("hook_registration")) {
            hookRecordResource("tenant_id = ? AND session_id = ? AND hook_definition_id = ?"
                    + " AND hook_definition_revision = ?",
                    tenantId, sessionId, definitionId, definitionRevision).ifPresent(registration ->
                    require(ManagedExtensionRecords.isDefinitionPinConsistent(
                            readBody(resources.apply(registration)).get("run").get("definition"),
                            record.get("run").get("definition")),
                                            "A Hook catalog revision cannot name two definition"
                                                    + " digests."));
        }
        if (domain.equals("mcp_configuration")) {
            List<String> configurations = jdbc.query("SELECT record_resource_id FROM"
                            + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                            + " tenant_id = ? AND session_id = ? AND domain = 'mcp_configuration'",
                    (result, row) -> result.getString("record_resource_id"), tenantId, sessionId);
            for (String configuration : configurations) {
                require(ManagedExtensionRecords.isDefinitionPinConsistent(
                        readBody(resources.apply(configuration)).get("run").get("definition"),
                        record.get("run").get("definition")),
                        "An MCP server revision cannot name two definition digests.");
            }
        }
        if (domain.equals("child_acceptance")) {
            String childRunResource = jdbc.query("SELECT record_resource_id FROM"
                            + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                            + " tenant_id = ? AND session_id = ? AND domain = 'child_run' AND record_id = ?",
                    (result, row) -> result.getString("record_resource_id"),
                    tenantId, sessionId, record.get("childRunId").textValue()).stream().findFirst().orElse(null);
            require(childRunResource != null,
                    "Child acceptance must name a child Session run of this Session.");
            JsonNode child = readBody(resources.apply(childRunResource));
            require(ManagedExtensionRecords.isChildSessionRun(child),
                    "Child acceptance must name a child Session run of this Session.");
            require("settled".equals(child.get("run").get("state").textValue())
                    && "completed".equals(child.get("stopReason").textValue()),
                    "Child acceptance must name a run that ended with its"
                            + " result committed.");
            require(child.get("ownerScopeId").textValue().equals(
                    record.get("parentScopeId").textValue())
                    && child.get("resultVersion").decimalValue().compareTo(
                            record.get("resultVersion").decimalValue()) == 0,
                    "Child acceptance must match its child run scope and"
                            + " result version.");
            String expectedCall = "tool".equals(child.get("completion")
                    .textValue())
                    ? child.get("run").get("executionCallId").textValue() : null;
            String actualCall = record.get("parentExecutionCallId").isNull()
                    ? null : record.get("parentExecutionCallId").textValue();
            require(Objects.equals(expectedCall, actualCall),
                    "Child acceptance must attach the completion call its"
                            + " child run names.");
            require(!child.get("resultRef").isNull()
                    && record.get("contentDigest").textValue().equals(
                            child.get("resultRef").get("digest").textValue())
                    && !child.get("terminalReceiptRef").isNull()
                    && record.get("terminalReceiptRef").get("digest")
                            .textValue().equals(child.get("terminalReceiptRef")
                                    .get("digest").textValue()),
                    "Child acceptance must bind the result and receipt its"
                            + " child run committed.");
        }
        if (domain.equals("child_run")
                && ManagedExtensionRecords.isChildSessionRun(record)) {
            // H4b decision 7 (the reverse of the acceptance's check): the
            // acceptance record is authoritative — the run's delivery may
            // reach accepted/consumed only after its acceptance chain
            // exists, and may never retract to unknown/rejected once it
            // does.
            // H4b の決定事項7（受理側の検査の逆方向）。受理記録を正とする。その系列が存在して初めて実行の
            // 配送状態を accepted／consumed へ進められ、一度存在したら unknown／rejected に戻せない。
            String delivery = record.get("run").get("delivery").get("state")
                    .textValue();
            boolean acceptanceExists = !jdbc
                    .query(
                                    "SELECT record_resource_id FROM ma_session_record WHERE"
                                        + " record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND"
                                        + " domain = 'child_acceptance' AND record_id = ?",
                            (result, row) -> result.getString(
                                    "record_resource_id"),
                            tenantId, sessionId, record.get("childRunId").textValue())
                    .isEmpty();
            require(
                    !(delivery.equals("accepted") || delivery.equals("consumed"))
                            || acceptanceExists,
                    "Child run delivery reaches accepted or consumed only with"
                            + " its acceptance record.");
            require(
                    !(delivery.equals("unknown") || delivery.equals("rejected"))
                            || !acceptanceExists,
                    "Child run delivery cannot go unknown or rejected after its"
                            + " acceptance record.");
        }
        StoredRow previous = jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns() + " FROM"
                        + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                        + " tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                JdbcManagedExtensionRecordStore::storedRow, tenantId, sessionId, domain, recordId)
                .stream().findFirst().orElse(null);
        if (domain.equals("session_message")) {
            requireSessionMessage(tenantId, sessionId, record,
                    previous == null, resources);
        }
        if (domain.equals("session_command")) {
            requireSessionCommand(tenantId, sessionId, record,
                    previous == null, resources);
        }
        if (domain.startsWith("team_")) {
            requireTeamRecord(tenantId, sessionId, domain, record,
                    previous == null ? null
                            : readBody(resources.apply(previous.resourceId())),
                    resources);
        }
        if (previous == null) {
            if (domain.equals("child_run")) {
                requireContinuation(tenantId, sessionId, record, resources);
            }
            if (domain.equals("hook_execution")) {
                String registrationResource = jdbc.query(
                                        "SELECT record_resource_id FROM ma_session_record WHERE"
                                            + " record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                                            + " AND domain = 'hook_registration' AND record_id = ?",
                        (result, row) -> result.getString("record_resource_id"),
                        tenantId, sessionId, record.get("registrationId").textValue()).stream().findFirst().orElse(null);
                require(registrationResource != null,
                        "Hook execution must bind to its settled committed registration.");
                JsonNode registration = readBody(resources.apply(registrationResource));
                require("settled".equals(registration.get("run").get("state").textValue())
                        && ManagedMcpRecords.same(registration.get("run").get("definition"), record.get("run").get("definition")),
                        "Hook execution must bind to its settled committed registration.");
                // Indexed lookups, not a read of every earlier execution: the
                // unique indexes also refuse a concurrent duplicate.
                // 以前の実行をすべて読まず索引で照会する。並行して生じた重複も一意索引が拒否する。
                require(onceKey == null || hookRecordResource(
                                "tenant_id = ? AND session_id = ? AND hook_once_key = ?",
                                tenantId, sessionId, onceKey).isEmpty(),
                        "Hook onceKey is already consumed in this Session.");
                String occurrence = "Hook occurrence must keep its registration,"
                        + " event and plan, with unique ordinals.";
                require(hookRecordResource(
                                        "tenant_id = ? AND session_id = ? AND hook_occurrence_id = ? AND"
                                                + " hook_ordinal = ?",
                                tenantId, sessionId, occurrenceId, ordinal).isEmpty(),
                        occurrence);
                hookRecordResource("tenant_id = ? AND session_id = ? AND hook_occurrence_id = ?",
                        tenantId, sessionId, occurrenceId).ifPresent(sibling -> {
                            JsonNode other = readBody(resources.apply(sibling));
                            require(List.of("registrationId", "eventName", "planRef").stream()
                                    .allMatch(key -> ManagedMcpRecords.same(record.get(key), other.get(key))),
                                    occurrence);
                        });
            }
            if (domain.equals("mcp_operation")) {
                String configResource = jdbc.query(
                                        "SELECT record_resource_id FROM ma_session_record WHERE"
                                            + " record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                                            + " AND domain = 'mcp_configuration' AND record_id = ?",
                        (result, row) -> result.getString("record_resource_id"),
                        tenantId, sessionId, record.get("configurationId").textValue()).stream().findFirst().orElse(null);
                require(configResource != null,
                        "MCP operation must bind to its active committed configuration.");
                JsonNode config = readBody(resources.apply(configResource));
                require("active".equals(config.get("releaseState").textValue())
                        && "settled".equals(config.get("run").get("state").textValue())
                        && List.of("serverId", "serverRevision", "configRevision",
                                "catalogRevision", "connectionGeneration").stream()
                                .allMatch(key -> ManagedMcpRecords.same(config.get(key), record.get(key)))
                        && ManagedMcpRecords.same(config.get("run").get("definition"), record.get("run").get("definition")),
                        "MCP operation must bind to its active committed configuration.");
            }
            if (domain.equals("automation_run")) {
                // H6b: a run binds to its live definition at the current
                // revision, and its id is the derivation of its occurrence
                // (design decisions 2 and 3).
                // H6b。実行を現在のリビジョンの有効な定義に結び付け、実行 ID をそのオカレンスから導出する
                // （設計の決定事項2、3）。
                String scheduleResource = jdbc.query(
                                        "SELECT record_resource_id FROM ma_session_record WHERE"
                                            + " record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                                            + " AND domain = 'schedule' AND record_id = ?",
                        (result, row) -> result.getString("record_resource_id"),
                        tenantId, sessionId, record.get("scheduleId").textValue()).stream().findFirst().orElse(null);
                String binding = "Automation run must bind to its live definition"
                        + " at the current revision.";
                require(scheduleResource != null, binding);
                JsonNode schedule = readBody(resources.apply(scheduleResource));
                require(!ManagedExtensionRecords
                                .isTerminalRunState(
                                schedule.get("run").get("state").textValue())
                        && schedule.get("definitionRevision").decimalValue().compareTo(
                                record.get("definitionRevision").decimalValue()) == 0
                        && ManagedMcpRecords.same(schedule.get("sessionMode"),
                                record.get("sessionMode"))
                        && ManagedMcpRecords.same(schedule.get("targetSessionId"),
                                record.get("targetSessionId")),
                        binding);
                require(record.get("automationRunId").textValue().equals(
                                AutomationLedgerStore.automationRunId(
                                        record.get("scheduleId").textValue(),
                                        record.get("occurrenceKey").textValue())),
                        "Automation run id must be derived from its definition"
                                + " and occurrence.");
            }
            if (domain.equals("channel_delivery")) {
                // H5c: a delivery goes out through a committed, live route
                // at the revision it was planned against.
                // H5c。配送には計画時に指定したリビジョンの、コミット済みで有効な経路を使う。
                String routeResource = jdbc.query(
                                        "SELECT record_resource_id FROM ma_session_record WHERE"
                                            + " record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                                            + " AND domain = 'channel_route' AND record_id = ?",
                        (result, row) -> result.getString("record_resource_id"),
                        tenantId, sessionId, record.get("routeId").textValue()).stream().findFirst().orElse(null);
                require(routeResource != null,
                        "Channel delivery must bind to its committed route at the"
                                + " pinned revision.");
                JsonNode route = readBody(resources.apply(routeResource));
                String routeState = route.get("run").get("state").textValue();
                require(ManagedMcpRecords.same(route.get("routeRevision"),
                        record.get("routeRevision"))
                        && !List.of("settled", "failed", "cancelled")
                                .contains(routeState),
                        "Channel delivery must bind to its committed route at the"
                                + " pinned revision.");
            }
            require(body.isStart().test(record), "The first revision of "
                    + domain + " record " + recordId + " must open its run.");
            // The command that opens a record becomes the operation of its
            // grants, so it opens no other record.
            // 記録を開くコマンドは、その記録が持つ権限付与の操作元となるため、他の記録は開かない。
            Integer opened = jdbc.queryForObject("SELECT COUNT(*) FROM"
                            + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                            + " tenant_id = ? AND session_id = ? AND operation_id = ?",
                    Integer.class, tenantId, sessionId, operationId);
            require(opened != null && opened == 0, "Command " + operationId
                    + " already opened another Stage H record.");
        } else {
            require(previous.domain().equals(domain)
                    && previous.recordId().equals(recordId)
                    && body.isSuccessor().test(readBody(resources.apply(
                            previous.resourceId())), record),
                    domain + " record " + recordId
                            + " cannot follow its revision "
                            + previous.revision() + ".");
        }
        if (domain.equals("session_message")) {
            // After the chain rules, so a different message under a taken
            // id answers as the conflict it is, as the authority does. A
            // transaction carries at most one Stage H record (apply), so
            // every input it accepts is this record's: an opening receipt
            // carries exactly one, under its own id, and no other revision
            // carries any.
            // 系列の規則を確認してから検査する。使用済み ID で別のメッセージが来れば管理元と同じく競合と
            // する。1トランザクションに Stage H 記録は最大1件（apply）なので、そのトランザクションが受理
            // する入力はすべてこの記録に属する。受領記録の最初のリビジョンだけが自身の ID の下に正確に1
            // 入力を持ち、他のリビジョンには入力がない。
            boolean opening = previous == null && "inbound".equals(
                    record.get("direction").textValue());
            List<String> inputs = inputIds.get();
            require(opening
                    ? inputs.equals(List.of(record.get("inputId").textValue()))
                    : inputs.isEmpty(),
                    "An inbound session message opens together with its"
                            + " input, and no other revision carries one.");
        }
        if (domain.equals("session_command")) {
            require(inputIds.get().isEmpty(),
                    "A session command never carries an input.");
        }
        JsonNode run = record.get("run");
        TaskProjection projection = ManagedExtensionProjection.project(
                previous == null ? null : previous.projection(), run,
                occurredAt,
                record.path("stopRequested").asBoolean(false));
        JsonNode delivery = run.get("delivery");
        String deliveryTarget = delivery.isNull() ? null
                : delivery.get("target").textValue();
        String deliveryState = delivery.isNull() ? null
                : delivery.get("state").textValue();
        long revision = previous == null ? 1 : previous.revision() + 1;
        // A row's task kind is fixed at its insert: a row written before
        // its domain projected tasks (a channel delivery planned before
        // #13746 F3) stays a non-task on every later revision.
        // 行のタスク種別は挿入時に固定する。ドメインがタスクの投影に対応する前の行（#13746 F3
        // より前に計画されたチャネル配送など）は、以後のどのリビジョンでもタスクとして扱わない。
        String taskKind = previous == null ? body.taskKindOf().apply(record)
                : previous.taskKind();
        if (previous == null) {
            try {
                jdbc.update("INSERT INTO ma_session_record"
                                + " (record_kind, tenant_id,"
                                + " workspace_id, session_id, domain, record_id,"
                                + " operation_id, revision, record_resource_id,"
                                + " task_kind, task_state, runtime_state,"
                                + " definition_revision, delivery_target,"
                                + " delivery_state, gmt_create, started_at,"
                                + " settled_at, first_sequence, hook_once_key,"
                                + " hook_occurrence_id, hook_ordinal,"
                                + " hook_definition_id, hook_definition_revision)"
                                + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?,"
                                + " ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        tenantId, workspaceId, sessionId,
                        domain, recordId, operationId, revision, resourceId,
                        taskKind, taskKind == null ? null : projection.state(),
                        projection.runtimeState(),
                        projection.definitionRevision(), deliveryTarget,
                        deliveryState, projection.createdAt(),
                        projection.startedAt(), projection.settledAt(), sequence,
                        onceKey, occurrenceId, ordinal,
                        definitionId, definitionRevision);
            } catch (DuplicateKeyException error) {
                // The checks above run under the Session's head lock, so
                // only a writer that bypassed them reaches here; the unique
                // indexes refuse it, and the log names which one.
                // 上の検査は Session のヘッドロック下で行う。ここに到達するのはその検査を経なかった書き込み
                // だけで、一意索引で拒否し、どの索引かをログに記録する。
                LOG.warn("Managed Stage H record was refused by a unique index"
                                + " tenant={} session={} domain={} record={}",
                        tenantId, sessionId, domain, recordId, error);
                throw rejected(domain + " record " + recordId + " repeats a"
                        + " record or a Hook once key or occurrence ordinal"
                        + " already committed in this Session.");
            }
        } else {
            jdbc.update(
                    "UPDATE ma_session_record SET revision = ?, record_resource_id = ?, task_state"
                        + " = ?, runtime_state = ?, definition_revision = ?, delivery_target = ?,"
                        + " delivery_state = ?, started_at = ?, settled_at = ? WHERE record_kind ="
                        + " 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                    revision, resourceId, taskKind == null ? null : projection.state(),
                    projection.runtimeState(),
                    projection.definitionRevision(), deliveryTarget,
                    deliveryState, projection.startedAt(),
                    projection.settledAt(), tenantId, sessionId, domain, recordId);
        }
        if (domain.equals("automation_run")) {
            boolean terminal = taskKind != null
                    && Set.of("completed", "failed", "cancelled").contains(projection.state());
            jdbc.update("UPDATE ma_schedule_occurrence SET is_run_terminal = ?"
                            + " WHERE tenant_id = ? AND schedule_id = ? AND occurrence_key = ?"
                            + " AND session_id = ? AND run_id = ?",
                    terminal ? 1 : 0, tenantId, record.get("scheduleId").textValue(),
                    record.get("occurrenceKey").textValue(), sessionId, recordId);
        }
        if (domain.equals("schedule")) {
            new JdbcAutomationLedgerStore(jdbc).projectSchedule(tenantId, workspaceId,
                    sessionId, revision, record, committedAt);
        }
        if (domain.equals("child_run") && "consumed".equals(deliveryState)) {
            // The relay may have classified its ledger row between the
            // acceptance and this consuming revision; the parent's commit
            // carries the later fact and corrects the mirror with it.
            // 受理から今回の消費リビジョンまでの間に、中継側が台帳行を分類済みかもしれない。
            // 親のコミットの方が新しい事実を持つため、それでミラーを訂正する。
            new JdbcChildResultRelayStore(jdbc).markConsumed(tenantId, sessionId,
                    recordId, committedAt);
        }
        jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'SESSION_RECORD' AND owner_ref = ?", tenantId, sessionId,
                ManagedSchemaKeys.identity(ownerRef));
        jdbc.update(
                "INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id, workspace_id, session_id, resource_id, gmt_create) VALUES ('SESSION_RECORD', ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSchemaKeys.identity(ownerRef), revision, tenantId, workspaceId, sessionId, resourceId);
        if ("history_maintenance".equals(domain)) {
            Set<String> retained = new HashSet<>(Set.of(resourceId));
            for (String field : List.of("requestRef", "candidateRef")) {
                JsonNode ref = record.get(field);
                if (!ref.isNull()) {
                    for (StoredResource referenced : historyResources(ref, resources)) {
                        if (retained.add(referenced.resourceId())) {
                            referenceProjectionResource(jdbc, ownerRef, revision, tenantId,
                                    workspaceId, sessionId, referenced.resourceId());
                        }
                    }
                }
            }
        }
        if (taskKind != null && (previous == null
                || !Objects.equals(previous.projection(), projection))) {
            String taskId = ManagedExtensionProjection.taskId(recordKey);
            if (isBeingDeleted(tenantId, sessionId)) {
                return;
            }
            try {
                taskEvents.appendStateChange(tenantId, sessionId, taskId,
                        projection.state(), projection.runtimeState(),
                        occurredAt);
            } catch (ManagedAgentException refused) {
                // The record row above is the authoritative state and it is
                // already written; the event journal is a derived, bounded
                // feed. A journal that refuses past its backlog bound — or
                // whose retention floor is pinned behind unarchived output —
                // degrades the feed, never the record commit, or one task's
                // output backlog would wedge every later revision of it.
                // 上の記録行は正となる状態で、すでに書き込み済みである。イベントジャーナルはそこから派生する
                // 上限付きフィードである。滞留上限を超えて追記が拒否されたり、未アーカイブの出力により保持
                // 下限を進められなかったりしても、影響を受けるのはフィードだけとし記録のコミットは続ける。
                // そうしないと1タスクの出力の滞留でその後の改訂がすべて止まる。
                LOG.warn("Managed Stage H task event was refused by the journal"
                                + " tenant={} session={} task={} revision={}"
                                + " code={}",
                        tenantId, sessionId, taskId, revision,
                        refused.getCode());
            }
        }
    }

    private static TaskRow taskRow(ResultSet result, String tenantId,
            String sessionId) throws SQLException {
        if (!tenantId.equals(result.getString("tenant_id"))
                || !sessionId.equals(result.getString("session_id"))) {
            throw new IllegalStateException(
                    "A Stage H record row is outside its Session scope");
        }
        String domain = result.getString("domain");
        String recordId = result.getString("record_id");
        return new TaskRow(ManagedExtensionProjection.taskId(
                ManagedExtensionProjection.recordKey(sessionId, domain, recordId)),
                result.getString("task_kind"), projection(result),
                result.getString("record_resource_id"), domain, recordId);
    }

    private static StoredRow storedRow(ResultSet result, int row)
            throws SQLException {
        return new StoredRow(result.getString("domain"),
                result.getString("record_id"), result.getLong("revision"),
                result.getString("record_resource_id"),
                result.getString("task_kind"), projection(result));
    }

    private static TaskProjection projection(ResultSet result)
            throws SQLException {
        return new TaskProjection(result.getString("task_state"),
                result.getString("runtime_state"),
                result.getObject("definition_revision", Long.class),
                result.getLong("gmt_create"),
                result.getObject("started_at", Long.class),
                result.getObject("settled_at", Long.class));
    }

    private static String recordKey(String taskId) {
        var matcher = taskId == null ? null : TASK_ID.matcher(taskId);
        return matcher != null && matcher.matches() ? matcher.group(1) : null;
    }

    static JsonNode readBody(StoredResource resource) {
        JsonNode record = ManagedExtensionRecordStore.parse(new String(resource.bytes(),
                StandardCharsets.UTF_8));
        require(record != null, "The Stage H record is not a JSON object the"
                + " Session authority can read.");
        return record;
    }

    /** A JSON object as the authority's reader parses it, or null.
     * 管理元の読み取り側と同じように解析した JSON オブジェクト、または null。
     */

    /** JavaScript reads a number past the double range as an infinity. （JavaScript は倍精度の表現範囲を超える数を無限大として読む。） */

    private static String sha256(byte[] value) {
        return DigestUtils.sha256Hex(value);
    }

    /**
     * H4d: each Session proves what it holds. A record in the parent's journal binds to its child
     * run; a record in a child's journal binds to the lineage creation stamped on its Session row,
     * which only this store holds, so that refusal carries its own code: the authority could not
     * refuse it first, and the writer keeps its log writable.
     *
     * H4d。各 Session は自身が持つものを証明する。親ジャーナルの記録は子の実行に、子ジャーナルの記録
     * は作成時に子自身の Session 行へ刻んだ系譜に結び付ける。後者を保持するのはこのストアだけで、
     * 管理元が先に拒否することはできない。そのため固有の拒否コードを返し、書き込み側はログを引き続き
     * 書き込み可能に保つ。
     */
    private void requireSessionMessage(String tenantId, String sessionId,
            JsonNode message, boolean opening,
            Function<String, StoredResource> resources) {
        boolean outbound = "outbound".equals(message.get("direction")
                .textValue());
        String target = message.get("targetSessionId").isNull() ? null
                : message.get("targetSessionId").textValue();
        String sender = message.get("senderSessionId").textValue();
        String childRunId = message.get("childRunId").textValue();
        require(!outbound || sender.equals(sessionId),
                "Outbound session message must be sent by this Session.");
        require(outbound || sessionId.equals(target),
                "Inbound session message must be addressed to this Session.");
        if (outbound == "to_child".equals(message.get("route").textValue())) {
            JsonNode child = recordBody(tenantId, sessionId, "child_run",
                    childRunId, resources);
            require(child != null
                    && ManagedExtensionRecords.isChildSessionRun(child),
                    "Session message must name a child Session run of this"
                            + " Session.");
            String attached = child.get("childSessionId").isNull() ? null
                    : child.get("childSessionId").textValue();
            if (outbound) {
                require(!opening || !ManagedExtensionRecords.TERMINAL.contains(
                        child.get("run").get("state").textValue()),
                        "Session message to a child must name a run that has"
                                + " not ended.");
                require(target == null || target.equals(attached),
                        "Session message to a child must target the Session"
                                + " its run attached.");
            } else {
                // Before the attach the parent cannot tell its child's
                // Session yet: the delivery waits, it is not a forgery.
                // 接続前の親には子の Session をまだ特定できない。偽造扱いせず配送を待機させる。
                require(attached != null,
                        "Session message from a child arrives only once its"
                                + " run attached.");
                require(sender.equals(attached),
                        "Session message from a child must come from the"
                                + " Session its run attached.");
            }
            ManagedSessionMessageRoutes.requirePrivateRoute(jdbc, tenantId, sender, target);
            return;
        }
        // The lineage is stamped at creation and never changes, so a plain
        // read decides; read directly, since a store built beside no
        // public Session table holds no AgentStateStore.
        // 系譜は作成時に記録して以後変わらないため、通常の読み取りで判定できる。公開 Session テーブルを
        // 伴わない構成のストアには AgentStateStore がないので、直接読み取る。
        String[] lineage = ManagedSessionMessageRoutes.lineage(jdbc, tenantId, sessionId);
        String parent = lineage == null ? null : lineage[0];
        String edge = lineage == null ? null : lineage[1];
        boolean follows = parent != null && childRunId.equals(edge)
                && (outbound ? target == null || target.equals(parent)
                        : sender.equals(parent));
        if (!follows) {
            throw new ManagedAgentException(409, ERROR_MESSAGE_LINEAGE,
                    outbound
                            ? "Session message to a parent must follow this"
                                    + " Session's lineage."
                            : "Session message from a parent must follow this"
                                    + " Session's lineage.");
        }
        ManagedSessionMessageRoutes.requirePrivateRoute(jdbc, tenantId, sender, target);
    }

    /**
     * H4e-b3's session command rules, exactly the message channel's two arms under the command's
     * own evidence: the member journal's outbound entry must follow its stamped lineage to the
     * parent, and the lead journal's inbound receipt must name one of its own child Session runs,
     * attached to the claimed sender.
     *
     * H4e-b3 の Session コマンド規則。メッセージ経路と同じ2つの分岐を、コマンド自身の証拠で確認
     * する。メンバーのジャーナルの送信項目は自身に記録済みの系譜に沿って親へ向かい、リーダーの
     * ジャーナルの受信記録は、申告された送信元を接続した自身の子 Session の実行を指す必要がある。
     */
    private void requireSessionCommand(String tenantId, String sessionId,
            JsonNode command, boolean opening,
            Function<String, StoredResource> resources) {
        boolean outbound = "outbound".equals(command.get("direction")
                .textValue());
        String target = command.get("targetSessionId").isNull() ? null
                : command.get("targetSessionId").textValue();
        String sender = command.get("senderSessionId").textValue();
        String childRunId = command.get("childRunId").textValue();
        require(!outbound || sender.equals(sessionId),
                "Outbound session command must be sent by this Session.");
        require(outbound || sessionId.equals(target),
                "Inbound session command must be addressed to this"
                        + " Session.");
        if (outbound) {
            // to_parent on the member's own journal: the lineage is
            // stamped at creation and never changes, so a plain read
            // decides, exactly like the message channel's.
            // メンバー自身のジャーナル上の to_parent。系譜は作成時に記録して変わらないため、メッセージ経路
            // と同じく通常の読み取りで判定する。
            String[] lineage = ManagedSessionMessageRoutes.lineage(jdbc, tenantId, sessionId);
            String parent = lineage == null ? null : lineage[0];
            String edge = lineage == null ? null : lineage[1];
            boolean follows = parent != null && childRunId.equals(edge)
                    && (target == null || target.equals(parent));
            if (!follows) {
                throw new ManagedAgentException(409,
                        ERROR_COMMAND_LINEAGE,
                        "Session command to a parent must follow this"
                                + " Session's lineage.");
            }
            ManagedSessionMessageRoutes.requirePrivateRoute(jdbc, tenantId, sender, target);
            return;
        }
        // to_parent's receipt on the lead's journal: exactly H4d-b's
        // inbound child branch — the run belongs to this Session, and it
        // attached the claimed sender.
        // リーダーのジャーナル上の to_parent の受領記録。H4d-b の子からの受信分岐と同じく、その実行が
        // この Session のもので、申告された送信元が接続済みであることを確認する。
        JsonNode child = recordBody(tenantId, sessionId, "child_run",
                childRunId, resources);
        require(child != null
                && ManagedExtensionRecords.isChildSessionRun(child),
                "Session command must name a child Session run of this"
                        + " Session.");
        JsonNode attachedNode = child.get("childSessionId");
        require(!attachedNode.isNull(),
                "Session command from a child arrives only once its run"
                        + " attached.");
        require(sender.equals(attachedNode.textValue()),
                "Session command from a child must come from the Session"
                        + " its run attached.");
        ManagedSessionMessageRoutes.requirePrivateRoute(jdbc, tenantId, sender, target);
    }

    /**
     * H4d's continueChildRun: a continuation opens a new run after a completed one of this Session,
     * in its scope, tree, workspace and definition, and a predecessor is continued at most once, so
     * the chain stays linear.
     *
     * H4d の continueChildRun。この Session に属する完了済み実行の後に、同じスコープ、ツリー、
     * Workspace、定義の新しい実行を開く。先行する各実行を継続できるのは一度だけなので、系列は直線の
     * ままとなる。
     */
    private void requireContinuation(String tenantId, String sessionId,
            JsonNode child, Function<String, StoredResource> resources) {
        JsonNode named = child.get("predecessorChildRunId");
        if (!ManagedExtensionRecords.isChildSessionRun(child)
                || named.isNull()) {
            return;
        }
        String predecessorId = named.textValue();
        JsonNode predecessor = recordBody(tenantId, sessionId, "child_run",
                predecessorId, resources);
        require(predecessor != null && predecessor.get("kind").textValue()
                .equals(child.get("kind").textValue()),
                "Child continuation must name a child run of this Session of"
                        + " its own kind.");
        require("completed".equals(predecessor.get("stopReason")
                .textValue()),
                "Child continuation must follow a run that completed with its"
                        + " result.");
        require(!predecessor.get("stopRequested").booleanValue(),
                "Child continuation cannot revive a run whose stop was"
                        + " requested.");
        require(List.of("ownerScopeId", "rootSessionId", "depth",
                "workspaceMode", "workingDirectory").stream()
                .allMatch(key -> ManagedExtensionRecords.same(
                        predecessor.get(key), child.get(key)))
                && ManagedExtensionRecords.same(predecessor.get("run")
                        .get("definition"), child.get("run").get("definition")),
                "Child continuation must keep its predecessor's scope, tree,"
                        + " workspace and definition.");
        // Continuations are rare and checked only when one opens, so the runs
        // are read rather than indexed: a sibling proven never to have
        // started releases the predecessor, which no unique index could
        // express. Only a run of the predecessor's kind can continue it, so
        // only those are read. Each opened once every earlier one proved it
        // never started, so at most one still holds the predecessor; the
        // authority keeps just that latest one, relying on the same
        // invariant, so a second release condition must change both.
        // 継続はまれで新たに開始するときだけ検査するため、索引を設けず実行を読み取る。兄弟の未開始が証明
        // された場合は先行実行を解放するという条件は、一意索引で表せない。継続できるのは同じ種別に限る
        // ため、その種別だけを読む。先に作られた候補すべてが未開始と証明されてから次が開くので、
        // 先行実行を保持している候補は最大1つである。管理元もこの不変条件を前提に最新の1件のみ保持する。
        // 解放条件を追加するなら両方を変更する必要がある。
        List<String> siblings = jdbc.query("SELECT record_resource_id FROM"
                        + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                        + " tenant_id = ? AND session_id = ? AND domain = 'child_run'"
                        + " AND task_kind = ?",
                (result, row) -> result.getString("record_resource_id"),
                tenantId, sessionId, ManagedExtensionRecords.childRunTaskKind(child));
        for (String sibling : siblings) {
            JsonNode body = readBody(resources.apply(sibling));
            require(!predecessorId.equals(body.get("predecessorChildRunId")
                    .textValue()) || "not_started_proven".equals(
                            body.at("/run/execution").textValue()),
                    "Child continuation must name a predecessor no other run"
                            + " continues.");
        }
    }

    /**
     * H4e: a team lives in its lead's journal. Each member joins as a live child Session run of the
     * lead that no other team lists; every other team record opens only in an active team of this
     * Session, so a closing team drains, and its parties, owner, dependencies and plan member come
     * from that team. The authority checks the same rules.
     *
     * H4e。チームはリーダーのジャーナルに属する。参加するメンバーはリーダーの稼働中の子 Session
     * の実行で、別のチームの一覧に載っていないものに限る。その他のチーム記録は、この Session
     * のアクティブなチームでだけ開く。これにより終了中のチームは既存作業を消化し、当事者・所有者・
     * 依存関係・プランのメンバーはそのチームから決まる。管理元も同じ規則を検査する。
     */
    private void requireTeamRecord(String tenantId, String sessionId,
            String domain, JsonNode record, JsonNode previous,
            Function<String, StoredResource> resources) {
        if (domain.equals("team_state")) {
            require(sessionId.equals(record.get("leadSessionId").textValue()),
                    "Team must be led by this Session.");
            Set<String> joined = new HashSet<>();
            if (previous != null) {
                previous.get("members").forEach(member -> joined.add(
                        member.get("childRunId").textValue()));
            }
            String teamId = record.get("teamId").textValue();
            for (JsonNode member : record.get("members")) {
                String run = member.get("childRunId").textValue();
                if (joined.contains(run)) {
                    continue;
                }
                JsonNode child = recordBody(tenantId, sessionId, "child_run",
                        run, resources);
                require(child != null
                        && ManagedExtensionRecords.isChildSessionRun(child)
                        && !ManagedExtensionRecords.isTerminalRunState(
                                child.at("/run/state").textValue()),
                        "Team member must join as a child Session run of this"
                                + " Session that has not ended.");
                // Joins are rare, so the teams are read rather than indexed.
                // 参加はまれなので、索引を設けずチームを読み取る。
                for (JsonNode other : domainBodies(tenantId, sessionId, "team_state",
                        resources)) {
                    require(other.get("teamId").textValue().equals(teamId)
                            || memberWith(other, "childRunId", run) == null,
                            "Team member's child run must belong to no other"
                                    + " team.");
                }
            }
            return;
        }
        String teamId = record.get("teamId").textValue();
        JsonNode team = recordBody(tenantId, sessionId, "team_state", teamId,
                resources);
        require(team != null && (previous != null
                || "active".equals(team.get("lifecycle").textValue())),
                "Team record must open in an active team of this Session.");
        if (domain.equals("team_task")) {
            String taskId = record.get("taskId").textValue();
            if (previous == null) {
                // Read only when a task opens; its number never changes.
                // タスクを開くときだけ読む。その番号は以後変わらない。
                for (JsonNode other : domainBodies(tenantId, sessionId, "team_task",
                        resources)) {
                    require(!teamId.equals(other.get("teamId").textValue())
                            || other.get("number").longValue()
                                    != record.get("number").longValue(),
                            "Team task number must be unique in its team.");
                }
            }
            JsonNode owner = record.get("owner");
            require(owner.isNull() || (previous != null
                    && ManagedExtensionRecords.same(owner, previous.get("owner")))
                    || takesPart(team, owner.textValue()),
                    "Team task owner must be the leader or a member of its"
                            + " team.");
            Set<String> earlier = new HashSet<>();
            if (previous != null) {
                previous.get("blockedBy").forEach(each -> earlier.add(
                        each.textValue()));
            }
            Deque<String> pending = new ArrayDeque<>();
            for (JsonNode each : record.get("blockedBy")) {
                String blocker = each.textValue();
                if (earlier.contains(blocker)) {
                    continue;
                }
                JsonNode other = recordBody(tenantId, sessionId, "team_task",
                        blocker, resources);
                require(other != null
                        && teamId.equals(other.get("teamId").textValue()),
                        "Team task must be blocked only by tasks of its team.");
                pending.push(blocker);
            }
            // Only the new edges can close a cycle: one does exactly when
            // this task is reachable from a new blocker.
            // 新しく追加した辺だけが循環を完成させ得る。新しい阻害元からこのタスクへ到達できる場合に限り、
            // その辺は循環を生む。
            Set<String> seen = new HashSet<>();
            while (!pending.isEmpty()) {
                String next = pending.pop();
                require(!next.equals(taskId),
                        "Team task dependencies must not form a cycle.");
                if (seen.add(next)) {
                    recordBody(tenantId, sessionId, "team_task", next,
                            resources).get("blockedBy").forEach(each ->
                                    pending.push(each.textValue()));
                }
            }
        }
        if (domain.equals("team_message")) {
            String to = record.get("to").textValue();
            // Every revision, not only the opening: the roster only grows,
            // so a lawful successor always passes, while one that
            // readdresses the message is refused before its recipient is
            // looked up below.
            // 最初の作成だけでなく全リビジョンで検査する。名簿は増えるだけなので正当な後続リビジョンは常に
            // 通り、メッセージの宛先を変えるものは、下で受信者を調べる前に拒否する。
            require(takesPart(team, record.get("from").textValue())
                    && takesPart(team, to),
                    "Team message must travel between the leader and members"
                            + " of its team.");
            JsonNode target = record.get("targetSessionId");
            if (!target.isNull()) {
                // The leader is this Session; a member is the Session its
                // run attached, so a message to one not attached yet stays
                // planned.
                // リーダーはこの Session で、メンバーは実行で接続した Session である。まだ接続されていない
                // メンバーへのメッセージは planned のままにする。
                String expected = sessionId;
                if (!ManagedTeamRecords.LEADER.equals(to)) {
                    JsonNode child = recordBody(tenantId, sessionId,
                            "child_run", memberWith(team, "name", to)
                                    .get("childRunId").textValue(),
                            resources);
                    expected = ManagedExtensionRecords.isChildSessionRun(child)
                            && !child.get("childSessionId").isNull()
                                    ? child.get("childSessionId").textValue()
                                    : null;
                }
                require(target.textValue().equals(expected),
                        "Team message must target the Session of its"
                                + " recipient.");
            }
        }
        if (domain.equals("team_plan") && previous == null) {
            JsonNode member = memberWith(team, "name",
                    record.get("member").textValue());
            require(member != null
                    && member.get("planModeRequired").booleanValue(),
                    "Team plan must come from a member of its team that"
                            + " requires plan mode.");
        }
    }

    private static boolean takesPart(JsonNode team, String name) {
        return ManagedTeamRecords.LEADER.equals(name)
                || memberWith(team, "name", name) != null;
    }

    private static JsonNode memberWith(JsonNode team, String key,
            String value) {
        for (JsonNode member : team.get("members")) {
            if (value.equals(member.get(key).textValue())) {
                return member;
            }
        }
        return null;
    }

    /** The latest committed body of every record of one domain of this Session. （この Session の1つのドメインに属する全記録の最新コミット済み本文。） */
    private List<JsonNode> domainBodies(String tenantId, String sessionId, String domain,
            Function<String, StoredResource> resources) {
        return jdbc.query("SELECT record_resource_id FROM"
                        + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                        + " tenant_id = ? AND session_id = ? AND domain = ?",
                (result, row) -> result.getString("record_resource_id"),
                tenantId, sessionId, domain)
                .stream().map(resource -> readBody(resources.apply(resource)))
                .toList();
    }

    /** The latest committed body of one record of this Session, or null. （この Session の1件の記録の最新コミット済み本文。なければ null。） */
    private JsonNode recordBody(String tenantId, String sessionId,
            String domain, String recordId,
            Function<String, StoredResource> resources) {
        return jdbc.query("SELECT record_resource_id FROM"
                        + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                        + " tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                (result, row) -> result.getString("record_resource_id"),
                tenantId, sessionId, domain, recordId)
                .stream().findFirst()
                .map(resource -> readBody(resources.apply(resource)))
                .orElse(null);
    }

    static void requireReference(StoredResource resource, JsonNode ref) {
        require(resource.kind().equals(ref.get("kind").textValue())
                && resource.schemaVersion() == ref.get("schemaVersion").longValue()
                && resource.byteLength() == ref.get("byteLength").longValue()
                && resource.digest().equals(ref.get("digest").textValue()),
                "The MCP reference does not match its committed resource.");
    }

    static void require(boolean condition, String message) {
        if (!condition) {
            throw rejected(message);
        }
    }

    static ManagedAgentException rejected(String message) {
        return new ManagedAgentException(409, ERROR_REJECTED, message);
    }

    private record StoredRow(String domain, String recordId, long revision,
            String resourceId, String taskKind, TaskProjection projection) {
    }

    /** Whether the event id sits in the domain's own reserved {@code <domain>:<n>} namespace.
     * イベント ID が、ドメイン名と番号をコロンでつなぐそのドメイン専用の予約名前空間にあるか
     * どうか。
     */
    private static boolean ownReservedId(String eventId, String domain) {
        return eventId != null && eventId.startsWith(domain + ":")
                && StringUtils.isNumeric(eventId.substring(domain.length() + 1));
    }

    /**
     * Whether the Session is being deleted or deleted. The read runs inside the record commit's own
     * transaction, so a plain SELECT would read that transaction's own snapshot and silently miss a
     * deletion that committed later (REPEATABLE READ) — the journal must stay empty once a deletion
     * began. A journal commit already holds the Session row from its first statement, so this lock
     * is re-entrant there; a caller that has not taken it waits here across connections — the same
     * shape main's announce() already has.
     *
     * Session が削除中または削除済みかを調べる。記録をコミットするトランザクション内で読むため、
     * REPEATABLE READ の通常の SELECT では自身の古いスナップショットを参照し、その後にコミットされた
     * 削除を見落とし得る。削除開始後のジャーナルは空に保たなければならない。ジャーナルのコミットが
     * 最初の文ですでに Session 行を保持していればこのロックは再入可能で、未取得の呼び出し元は接続を
     * またいでここで待機する。main の announce() と同じ構成である。
     */
    private boolean isBeingDeleted(String tenantId, String sessionId) {
        String status = jdbc.query("SELECT status FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (result, row) -> result.getString("status"),
                tenantId, sessionId).stream().findFirst().orElse(null);
        return "DELETING".equals(status) || "DELETED".equals(status);
    }
}
