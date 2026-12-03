package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: JdbcManagedActionStore（「アクション」＝ツール実行の承認要求
// （tool approval。例: write_file を実行してよいか Allow/Deny をユーザーに尋ねる）の保存と、
// その回答（ACTION_RESPONSE 操作）の受付・配送を担うストア）を、統合スキーマ上で検証する。
// 流れ: Harness が "action.changed" イベントを出す → apply() で投影（projection）テーブルに反映 →
// ユーザーが回答 → admit() が操作（ma_operation）と冪等受付票（ma_request_receipt）を作る →
// ワーカーがリース（claim）を取って配送 → complete() で確定。
// 検証観点: 1 つのアクションに相反する回答が二重に入らないこと、古いワーカーが確定できないこと、
// 作成者の所有権が欠けたセッションでは受け付けないこと、保存済みダイジェストの互換性。
class ConsolidatedActionStoreTest {
    // 【補足】アクション ID。"tool_approval_" + 32 桁の形式を模したテスト用固定値。
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String ACTION = "tool_approval_01234567890123456789012345678901";
    private ConsolidatedStoreFixture fixture;
    private JdbcTemplate jdbc;
    private JdbcManagedActionStore actions;
    private TransactionTemplate transactions;

    // 【補足】準備: 使い捨て DB にスキーマを作り、承認モード manual のセッションを 1 件作る。
    // AgentStateStore は Mockito のモックにし、findOperation だけ ma_operation を直接読む実装に差し替える
    // （ストアが依存する他の大量のメソッドを用意せずに済ませるため）。最後に「requested（回答待ち）」状態の
    // アクションを 1 件投影しておく。
    @BeforeEach
    void initialize() throws Exception {
        fixture = ConsolidatedStoreFixture.open("action");
        var source = fixture.source();
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,approval_mode,gmt_create,gmt_modified)"
                + " VALUES (?,?,?,'ACTIVE','manual',0,0)", "tenant", "session", "agent");
        AgentStateStore state = mock(AgentStateStore.class);
        when(state.findOperation(anyString(), anyString(), anyString())).thenAnswer(call -> jdbc.query(
                "SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE tenant_id=? AND session_id=? AND operation_id=? AND operation_kind='ACTION_RESPONSE'",
                (row, n) -> new OperationRecord(row.getString("tenant_id"), row.getString("session_id"), row.getString("operation_id"),
                        OperationKind.ACTION_RESPONSE, row.getString("request_digest"), row.getString("state"), row.getString("admission_stage"),
                        row.getString("delivery_state"), row.getString("session_status_before"), row.getString("receipt_id"),
                        row.getString("claim_owner"), row.getLong("claim_generation"), row.getInt("attempt_count")),
                call.getArgument(0), call.getArgument(1), call.getArgument(2)).stream().findFirst());
        actions = new JdbcManagedActionStore(jdbc, state);
        project("requested", null, 1);
    }

    @AfterEach
    void closeFixture() {
        if (fixture != null) {
            fixture.close();
        }
    }

    // 【補足】投影したアクションは actions.find/list で見えるが、拡張レコード（タスク一覧）には混ざらない。
    // 本体 JSON（選択肢・回答）は ma_resource に置き、ma_resource_ref でセッション記録が参照を所有する
    // （requested で 1 件、decided で回答本体が増えて 2 件）。回答済みになると未決一覧 list からは消える。
    @Test
    void actionProjectionOwnsReferencesAndDoesNotEnterDomainQueries() throws Exception {
        assertThat(actions.find("tenant", "session", ACTION).orElseThrow().state()).isEqualTo("requested");
        assertThat(actions.list("tenant", "session", null, null, 10)).hasSize(1);
        assertThat(new JdbcManagedExtensionRecordStore(jdbc).listTasks("tenant", "session", null, null, 10).tasks()).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind='SESSION_RECORD'", Long.class)).isEqualTo(1);
        project("decided", response("allow"), 2);
        assertThat(actions.find("tenant", "session", ACTION).orElseThrow().decisionDigest())
                .isEqualTo(ManagedActionStore.decisionDigest(response("allow")));
        assertThat(actions.list("tenant", "session", null, null, 10)).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind='SESSION_RECORD'", Long.class)).isEqualTo(2);
    }

    // 【補足】1 アクションにつき回答の「枠（decision slot）」は 1 つ。手順:
    // 1. key1 で allow を受付 → 同じキー・同じ内容の再送は同じ操作を返す（冪等）。
    // 2. 別キーでも同じ allow なら「再生（replayed）」扱いで受理、deny（逆の回答）は拒否。
    // 3. 同じキーで内容（digest）が違えば拒否。
    // 4. ワーカーのリースが期限切れ（claim_until=0）になっても、別の回答の実行は受け付けない。
    // 結果として操作行・受付票はそれぞれ 1 件のまま。
    @Test
    void decisionSlotBlocksOppositeAnswersAndLeaseExpiryCannotAdmitAnotherExecution() {
        var first = admit("key1", "request1", response("allow"));
        assertThat(admit("key1", "request1", response("allow")).operation().operationId()).isEqualTo(first.operation().operationId());
        assertThat(admit("key2", "request2", response("allow")).replayed()).isTrue();
        assertThatThrownBy(() -> admit("key3", "request3", response("deny"))).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> admit("key1", "changed", response("allow"))).isInstanceOf(ManagedAgentException.class);
        jdbc.update("UPDATE ma_operation SET claim_owner='worker',claim_generation=2,claim_until=?,state='RUNNING',delivery_state='LEASED'",
                0L);
        assertThatThrownBy(() -> admit("key4", "request4", response("deny"))).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind='ACTION_RESPONSE'", Long.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace='ACTION_DECISION'", Long.class)).isEqualTo(1);
    }

    // 【補足】リースの世代（claim_generation）によるフェンシング: 受付時点の古い OperationRecord で complete()
    // しても確定されず、現在の世代 2 の記録で呼んだときだけ確定する。また結果不明（UNKNOWN）の操作は
    // 二重実行の危険があるため、配送対象（deliverable）に含めない。
    @Test
    void staleWorkerCannotSettleReclaimedActionAndUnknownIsNotDeliverable() {
        OperationRecord original = admit("key1", "request1", response("allow")).operation();
        jdbc.update("UPDATE ma_operation SET claim_owner=?,claim_generation=2,claim_until=(" + ManagedSchemaTime.SQL_NOW + " + 100000),state='RUNNING',delivery_state='LEASED'",
                "worker");
        actions.complete(original, "worker", null, "decision", true, 100);
        assertThat(actions.response("tenant", "session", original.operationId()).decisionReceiptId()).isNull();
        OperationRecord current = new OperationRecord("tenant", "session", original.operationId(), OperationKind.ACTION_RESPONSE,
                "request1", "RUNNING", "JAVA_DURABLE", "LEASED", "ACTIVE", null, "worker", 2, 0);
        actions.complete(current, "worker", null, "decision", true, 100);
        assertThat(actions.response("tenant", "session", original.operationId()).decisionReceiptId()).isEqualTo("decision");
        jdbc.update("UPDATE ma_operation SET state='UNKNOWN',delivery_state='LEASED',claim_until=?", 0L);
        assertThat(actions.deliverable(100)).isEmpty();
    }

    // 【補足】セッション作成の受付票（SESSION_CREATE_ACTOR）に actor が記録されていても、セッション行自体に
    // 永続化された所有者情報が無ければ、その actor による回答は action_forbidden で拒否される。
    // 受付票から所有権を「復元」してしまうと、権限確認の抜け道になるため。
    @Test
    void creationReceiptDoesNotRestoreMissingPersistedOwnership() {
        jdbc.update("UPDATE ma_session SET workspace_id='workspace',workspace_generation=1,"
                + "workspace_storage_id='storage',cwd_relative='.',context_config_ref='config',"
                + "context_revision=1,workspace_config_ref='config',workspace_policy_ref='policy'");
        byte[] actor = ManagedWorkspaceRegistry.actorKey("tenant", "actor");
        ManagedReceipts.insert(jdbc,
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace.SESSION_CREATE_ACTOR,
                "tenant", com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope.ACTOR,
                ManagedReceipts.actorScope(actor), "create", "create-digest", "CREATE_SESSION", actor,
                "session", null, "COMPLETED", null, true, 0);
        assertThatThrownBy(() -> transactions.execute(status -> actions.admit(
                "tenant", "session", "actor", "actor-digest", "response", "request", ACTION, response("allow"), 10)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("action_forbidden"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Long.class)).isZero();
    }

    // 【補足】回答のダイジェストは DB に保存されて後で比較されるため、計算方法（フィールド順を含む）が変わって
    // いないことを固定値で確認する互換性テスト。
    @Test
    void preservesThePersistedDecisionDigestAndItsFieldOrder() {
        JsonNode response = JSON.createObjectNode()
                .put("policyRevision", "p1").put("inputRevision", 7).put("optionId", "allow");

        assertThat(ManagedActionStore.decisionDigest(response)).isEqualTo(
                "d61ff840d95b8aaa9b24999e2910fc687098d73b225c0837b6ec6718fb038ae5");
    }

    private StoreModels.OperationAdmission admit(String key, String digest, JsonNode response) {
        return transactions.execute(status -> actions.admit("tenant", "session", null, "anonymous", key, digest, ACTION, response, 10));
    }

    // 【補足】Harness が出す "action.changed" イベント（managed_session_event_v1 形式の JSON）を組み立て、
    // actions.apply() で投影させるヘルパー。選択肢（options）と回答（decision）の本体は storeBody で
    // ma_resource に置き、イベントには {resourceId, digest...} という参照（Ref）だけを入れる。
    // 最後の引数のラムダは、参照から ma_resource の行を読み出すリゾルバー。
    private void project(String state, JsonNode answer, long sequence) throws Exception {
        ObjectNode options = JSON.createObjectNode().put("v", 3).put("requestId", ACTION).put("turnId", "turn")
                .put("functionCallId", "call").put("toolName", "write_file").put("policyRevision", "hosted-tool-approval/1")
                .put("inputRevision", 1).put("createdAt", 1).put("expiresAt", 1000);
        options.putArray("options").addObject().put("id", "allow").put("label", "Allow");
        options.withArray("options").addObject().put("id", "deny").put("label", "Deny");
        ObjectNode optionsRef = storeBody("options", "managed-action-options", options);
        ObjectNode decision = null;
        if (answer != null) {
            ObjectNode body = JSON.createObjectNode().put("v", 1).put("optionId", answer.path("optionId").asText())
                    .put("inputRevision", 1).put("policyRevision", "hosted-tool-approval/1");
            decision = storeBody("decision", "managed-action-decision", body);
        }
        ObjectNode envelope = JSON.createObjectNode().put("v", 1).put("sequence", sequence).put("eventId", "action:" + sequence)
                .put("kind", "action.changed").put("occurredAt", sequence);
        envelope.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", "session");
        ObjectNode payload = envelope.putObject("payload").put("requestId", ACTION).put("kind", "permission").put("source", "tool_call")
                .put("inputRevision", 1).put("state", state);
        payload.set("optionsRef", optionsRef);
        if (decision == null) {
            payload.putNull("decisionRef");
        }
        else {
            payload.set("decisionRef", decision);
        }
        ObjectNode record = JSON.createObjectNode().put("subtype", "managed_session_event_v1");
        record.set("managedSession", envelope);
        transactions.executeWithoutResult(status -> actions.apply("tenant", "workspace", "session", sequence, 1,
                record.toString().getBytes(StandardCharsets.UTF_8), id -> jdbc.queryForObject("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id=?",
                        (row, n) -> new StoredResource(id, row.getString("kind"), row.getInt("schema_version"), row.getLong("byte_length"),
                                row.getString("sha256"), row.getBytes("inline_bytes")), "tenant", "session", id)));
    }

    // 【補足】JSON 本体を SHA-256 付きで ma_resource にインライン保存し、イベントに埋め込む参照オブジェクトを返す。
    private ObjectNode storeBody(String id, String kind, JsonNode body) throws Exception {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        jdbc.update("INSERT INTO ma_resource (tenant_id,workspace_id,session_id,resource_id,kind,"
                        + "schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                        + " VALUES (?,?,?,?,?,1,?,?,'MYSQL_INLINE',?,'REFERENCED'," + ManagedSchemaTime.SQL_NOW + ") ON DUPLICATE KEY UPDATE resource_id=resource_id",
                "tenant", "workspace", "session", id, kind, bytes.length, digest, bytes);
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
    }

    private ObjectNode response(String option) {
        return JSON.createObjectNode().put("optionId", option).put("inputRevision", 1).put("policyRevision", "hosted-tool-approval/1");
    }
}
