package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHostedRecoveryRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedUserQuestions;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationTarget;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.support.DataAccessUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.closed;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.read;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.require;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.resource;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.safeNumber;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.text;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.validAnswers;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.validateQuestionResources;

// 【補足】このファイルの役割: ManagedActionStore（contracts）の JDBC 実装。「アクション」＝エージェントがツール実行前に
// 利用者へ求める承認（permission）や質問（question）と、それへの利用者の応答（ACTION_RESPONSE 操作）を DB に保存する。
// 2 つの入口がある:
// 1) apply(): Harness（エージェント実行環境）が書いたジャーナル（JSONL）の action.changed イベントを検証して
//    ma_session_record（record_kind='ACTION'）に投影する。JournalCommit から呼ばれる。
// 2) admit() ほか: 利用者の応答を受け付け、Harness へ配送するための ma_operation 行を作る。
//    control-plane の ManagedActionService（API）と ActionResponseCoordinator（配送・確定）から呼ばれる。
// ジャーナルは外部（Harness）から来るデータなので、closed()/require() で項目の過不足・値の形式を厳格に検証し、
// 少しでもおかしければ例外にする（不正なデータを DB に取り込まないため）。
// 【推測】クラスに付いた @Qualifier("managedAgentTransactionManager") は Bean 名の修飾子であり、@Transactional の
// トランザクションマネージャー指定ではない（指定するなら @Transactional(transactionManager = ...) と書く）。
@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcManagedActionStore
        implements ManagedActionStore {
    private final JdbcTemplate jdbc;
    private final AgentStateStore sessions;

    public JdbcManagedActionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, AgentStateStore sessions) {
        this.jdbc = jdbc;
        this.sessions = sessions;
    }

    // 【補足】セッションの承認モード（ツール実行時にどこまで利用者の承認を求めるか）を読む。
    public String approvalMode(String tenantId, String sessionId) {
        return jdbc.queryForObject(
                "SELECT approval_mode FROM ma_session WHERE tenant_id = ? AND session_id"
                        + " = ? AND session_kind = 'PUBLIC'",
                String.class,
                tenantId,
                sessionId);
    }

    // 【補足】応答の権限判定に使う、セッションの所有者・作成者・ワークスペース・ツールプロファイルを読む（無ければ null）。
    private OwnerRow ownerRow(String tenantId, String sessionId) {
        return DataAccessUtils.nullableSingleResult(jdbc.query(
                "SELECT owner_actor_key, creator_actor_key, workspace_id, tool_profile"
                        + " FROM ma_session WHERE"
                        + " tenant_id = ? AND session_id = ? AND session_kind = 'PUBLIC'",
                (result, row) -> new OwnerRow(result.getString(1),
                        result.getString(2), result.getString(3), result.getString(4)),
                tenantId, sessionId));
    }

    // Persisted ownership and the anonymous tenant-owned shape precede replay.
    // 永続化された所有関係と、匿名でテナントが所有する形状の確認を再生より先に行う。
    // 【補足】所有者（無ければ作成者）が記録されていれば actorId と一致するか。どちらも無い場合は、
    // ワークスペースに属さない（テナント所有の匿名）セッションに限り許可する。
    private boolean ownerIdentityAdmits(OwnerRow session, String actorId) {
        String recorded = session == null ? null
                : session.owner() != null ? session.owner() : session.creator();
        if (recorded != null) {
            return actorId != null && recorded.equals(actorId);
        }
        return session != null && session.workspaceId() == null;
    }

    // The mutable half: any actor holding OPERATOR on the Session's
    // Workspace. Revocable out from under an admitted caller, so admit
    // evaluates it after the actor-scoped replay.
    // 変化し得る条件は、Session の Workspace に対する OPERATOR を持つ操作主体であること。
    // 受理後にも取り消せるため、操作主体単位の再生を先に行い、その後に受け入れ時の判定を行う。
    private boolean workspaceOperatorAdmits(String tenantId,
            OwnerRow session, String actorId) {
        return session != null && session.workspaceId() != null
                && new JdbcManagedWorkspaceRegistry(jdbc)
                        .accessOf(tenantId, actorId, session.workspaceId()).canCreate();
    }

    private record OwnerRow(String owner, String creator, String workspaceId, String toolProfile) {
    }

    private static ManagedAgentException forbidden() {
        return new ManagedAgentException(
                403,
                "action_forbidden",
                "Only the Session's owner or a Workspace operator may answer its Actions.");
    }

    private static ManagedAgentException shellForbidden() {
        return new ManagedAgentException(
                403,
                "action_forbidden",
                "Only the Session's recorded owner may answer its Shell Actions.");
    }

    // 【補足】ジャーナル投影の入口（参照追跡用のマップを新規に作って下のオーバーロードへ委譲）。
    void apply(
            String tenantId,
            String workspaceId,
            String sessionId,
            long firstSequence,
            int eventCount,
            byte[] bytes,
            Function<String, StoredResource> resources) {
        apply(tenantId, workspaceId, sessionId, firstSequence, eventCount, bytes, resources, new HashMap<>());
    }

    void apply(String tenantId, String workspaceId, String sessionId, long firstSequence,
            int eventCount, byte[] bytes, Function<String, StoredResource> resources, Map<String, JsonNode> hostedReferences) {
        // 【補足】処理の流れ（ジャーナル 1 行 = 1 イベント）:
        // 1) managed_session_event_v1 の action.changed イベント以外は読み飛ばす。
        // 2) セッション行をロックし、イベントの外枠（バージョン・連番・セッションキー）と payload を厳格に検証する。
        //    sequence は firstSequence + 行番号と一致しなければならない（欠落・重複の検出）。
        // 3) optionsRef が指すリソース（選択肢の本文）を読み、question か permission かを判定して項目を検証する。
        // 4) 状態遷移を検証する: 新規は requested のみ、既存は requested → (decided / expired / cancelled) のみ。
        // 5) decided なら決定本文（decisionRef）を検証し、受領 ID とダイジェストを作る。公開プランの
        //    exit_plan_mode が許可された場合は、セッションのプランモードを解除する。
        // 6) ma_session_record を INSERT / UPDATE し、参照しているリソースの参照行（ma_resource_ref）を置き換え、
        //    公開セッションなら action.updated の公開イベントを追加する。
        int index = -1;
        for (String line : new String(bytes, StandardCharsets.UTF_8).split("\n")) {
            index++;
            JsonNode record = read(line);
            if (!"managed_session_event_v1".equals(record.path("subtype").asText())) {
                continue;
            }
            JsonNode event = record.path("managedSession");
            if (!"action.changed".equals(event.path("kind").asText())) {
                continue;
            }
            jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id=? AND session_id=? FOR UPDATE",
                    String.class, tenantId, sessionId);
            JsonNode envelope = event.deepCopy();
            ((ObjectNode) envelope).remove("subject");
            if (event.has("subject")) {
                JsonNode subject = event.path("subject");
                closed(subject, "type", "scopeId", "activationId", "epoch");
                require(
                        "activation".equals(subject.path("type").asText())
                                && text(subject.path("scopeId"))
                                && text(subject.path("activationId"))
                                && safeNumber(subject.path("epoch"))
                                && subject.path("epoch").asLong() >= 1);
            }
            closed(
                    envelope,
                    "v",
                    "sequence",
                    "eventId",
                    "sessionKey",
                    "kind",
                    "occurredAt",
                    "payload");
            require(text(event.path("eventId")));
            require(
                    index < eventCount
                            && safeNumber(event.path("v"))
                            && event.path("v").asLong() == 1
                            && safeNumber(event.path("sequence"))
                            && event.path("sequence").asLong() == firstSequence + index
                            && safeNumber(event.path("occurredAt")));
            JsonNode key = event.path("sessionKey");
            closed(key, "tenantId", "workspaceId", "sessionId");
            require(
                    tenantId.equals(key.path("tenantId").asText())
                            && workspaceId.equals(key.path("workspaceId").asText())
                            && sessionId.equals(key.path("sessionId").asText()));
            JsonNode payload = event.path("payload");
            closed(
                    payload,
                    "requestId",
                    "kind",
                    "source",
                    "inputRevision",
                    "optionsRef",
                    "state",
                    "decisionRef");
            require(
                    safeNumber(payload.path("inputRevision"))
                            && payload.path("inputRevision").asLong() >= 1);
            String id = payload.path("requestId").asText();
            String state = payload.path("state").asText();
            require(
                    JdbcManagedActionStore.ACTION_ID.matcher(id).matches()
                            && List.of("permission", "question").contains(payload.path("kind").asText())
                            && "tool_call".equals(payload.path("source").asText())
                            && List.of("requested", "decided", "expired", "cancelled")
                                    .contains(state));
            JsonNode ref = payload.path("optionsRef");
            StoredResource resource = resource(ref, "managed-action-options", resources);
            JsonNode options = read(new String(resource.bytes(), StandardCharsets.UTF_8));
            boolean question = ManagedUserQuestions.isQuestion(options);
            require((question ? "question" : "permission").equals(payload.path("kind").asText()));
            List<String> optionFields = new ArrayList<>(List.of(
                    "v",
                    "requestId",
                    "turnId",
                    "functionCallId",
                    "toolName",
                    "policyRevision",
                    "inputRevision",
                    "createdAt",
                    "expiresAt",
                    question ? "questions" : "options"));
            if (options.has("inputRef")) {
                optionFields.add("inputRef");
            }
            if (options.has("continuationRef")) {
                optionFields.add("continuationRef");
            }
            if (options.has("requiresHumanDecision")) {
                optionFields.add("requiresHumanDecision");
                require(options.path("requiresHumanDecision").isBoolean() && options.path("requiresHumanDecision").booleanValue());
            }
            closed(options, optionFields.toArray(String[]::new));
            require(
                    safeNumber(options.path("v"))
                            && (options.path("v").asLong() == 3 || question)
                            && (!question || options.has("inputRef") && options.has("continuationRef"))
                            && id.equals(options.path("requestId").asText())
                            && safeNumber(options.path("inputRevision"))
                            && options.path("inputRevision").asLong()
                                    == payload.path("inputRevision").asLong()
                            && options.path("inputRevision").asLong() >= 1
                            && options.path("policyRevision")
                                    .asText()
                                    .equals(question ? ManagedUserQuestions.POLICY : "hosted-tool-approval/1")
                            && text(options.path("turnId"))
                            && text(options.path("functionCallId"))
                            && text(options.path("toolName"))
                            && safeNumber(options.path("createdAt"))
                            && safeNumber(options.path("expiresAt"))
                            && options.path("expiresAt").asLong()
                                    > options.path("createdAt").asLong());
            if (question) {
                validateQuestionResources(sessionId, options, resources);
            } else {
                require(options.path("options").isArray() && options.path("options").size() == 2
                        && "allow".equals(options.path("options").get(0).path("id").asText())
                        && "deny".equals(options.path("options").get(1).path("id").asText()));
                for (JsonNode option : options.path("options")) {
                    closed(option, "id", "label");
                    require(text(option.path("label")));
                }
            }
            // 【補足】v3 の拡張機能コマンド入力の場合は、継続情報（continuation）が同じ呼び出しを指しているかを相互に照合する。
            if (options.has("inputRef")) {
                String inputKind = options.path("inputRef").path("kind").asText();
                boolean command = options.path("v").asLong() == 3 && "managed-extension-command-input".equals(inputKind);
                resource(options.path("inputRef"), command ? inputKind : "managed-tool-input", resources);
                if (command) {
                    JsonNode continuation = read(new String(resource(options.path("continuationRef"),
                            "hosted-approval-continuation", resources).bytes(), StandardCharsets.UTF_8));
                    JsonNode step = continuation.path("commandStep");
                    String toolName = "shell".equals(step.path("toolName").asText()) ? "run_shell_command" : "read_file";
                    int ordinal = continuation.path("approvalOrdinal").asInt(-1);
                    require(ordinal >= 0 && ordinal < continuation.path("calls").size()
                            && options.path("inputRef").equals(step.path("inputRef"))
                            && toolName.equals(options.path("toolName").asText())
                            && id.equals(continuation.path("actionId").asText())
                            && options.path("functionCallId").equals(continuation.path("calls").get(ordinal).path("call").path("callId")));
                }
            }
            if (options.has("continuationRef")) {
                ManagedHostedRecoveryRecords.reference(options.path("continuationRef"), "hosted-approval-continuation", tenantId, workspaceId, sessionId, resources, hostedReferences);
            }
            Action previous = find(tenantId, sessionId, id).orElse(null);
            require(
                    previous == null
                            ? "requested".equals(state)
                            : previous.options().equals(options)
                                    && "requested".equals(previous.state())
                                    && !"requested".equals(state));
            JsonNode decision = payload.path("decisionRef");
            String receipt = null;
            String digest = null;
            if ("decided".equals(state)) {
                StoredResource decided = resource(decision, "managed-action-decision", resources);
                JsonNode body = read(new String(decided.bytes(), StandardCharsets.UTF_8));
                closed(body, "v", question ? "answers" : "optionId", "inputRevision", "policyRevision");
                require(
                        safeNumber(body.path("v"))
                                && body.path("v").asLong() == (question ? 2 : 1)
                                && (question ? validAnswers(options, body.path("answers"))
                                        : List.of("allow", "deny").contains(body.path("optionId").asText()))
                                && body.path("inputRevision").equals(options.path("inputRevision"))
                                && body.path("policyRevision")
                                        .equals(options.path("policyRevision"))
                                && decided.digest().equals(ManagedActionStore.decisionDigest(body)));
                receipt =
                        "decision_"
                                + ManagedExtensionProjection.recordKey(
                                        sessionId, "action_decision", id + ":" + decided.digest());
                digest = decided.digest();
                if ("allow".equals(body.path("optionId").asText()) && options.has("continuationRef")
                        && publicPlanExit(tenantId, sessionId, options)) {
                    JsonNode input = read(new String(resource(options.path("inputRef"), "managed-tool-input", resources).bytes(),
                            StandardCharsets.UTF_8));
                    JsonNode request = read(input.path("payloadJson").asText());
                    JsonNode continuation = read(new String(resource(options.path("continuationRef"),
                            "hosted-approval-continuation", resources).bytes(), StandardCharsets.UTF_8));
                    require(sessionId.equals(input.path("harnessSessionId").asText())
                            && "exit_plan_mode".equals(request.path("toolName").asText())
                            && request.path("input").size() == 1 && request.path("input").path("plan").isTextual()
                            && !request.path("input").path("plan").asText().isBlank()
                            && continuation.path("promptId").equals(options.path("turnId"))
                            && continuation.path("calls").size() == 1
                            && continuation.path("calls").get(0).path("call").path("name").asText().equals("exit_plan_mode")
                            && continuation.path("calls").get(0).path("call").path("callId").equals(options.path("functionCallId"))
                            && continuation.path("calls").get(0).path("inputRef").equals(options.path("inputRef"))
                            && continuation.path("calls").get(0).path("actionId").asText().equals(id));
                    jdbc.update("UPDATE ma_session SET is_plan_enabled=FALSE, approval_revision=approval_revision+1,"
                                    + " version=version+1, gmt_modified=? WHERE tenant_id=? AND session_id=? AND is_plan_enabled=TRUE"
                                    + " AND EXISTS (SELECT 1 FROM ma_turn WHERE tenant_id=? AND session_id=?"
                                    + " AND prompt_id=? AND is_plan_enabled=TRUE AND status IN ('ACCEPTED','RUNNING'))",
                            event.path("occurredAt").asLong(), tenantId, sessionId, tenantId, sessionId,
                            options.path("turnId").asText());
                }
            } else {
                require(decision.isNull());
            }
            if (previous == null) {
                jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, record_kind, domain, record_id, action_id, revision, action_version, state, options_json, prompt_id, gmt_create, first_sequence) VALUES (?, ?, ?, 'ACTION', 'action', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        tenantId, workspaceId, sessionId, id, id,
                        event.path("sequence").asLong(), options.path("inputRevision").asLong(),
                        state, options.toString(), options.path("turnId").asText(), options.path("createdAt").asLong(), event.path("sequence").asLong());
            } else {
                jdbc.update("UPDATE ma_session_record SET state = ?, decision_receipt_id = ?,"
                                + " decision_digest = ?, revision = ? WHERE tenant_id = ? AND session_id = ?"
                                + " AND record_kind = 'ACTION' AND action_id = ?",
                        state, receipt, digest, event.path("sequence").asLong(), tenantId, sessionId, id);
            }
            replaceActionReferences(tenantId, workspaceId, sessionId, id,
                    event.path("sequence").asLong(), ref, options, decision);
            if (jdbc.queryForObject(
                            "SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND"
                                    + " session_id = ? AND session_kind = 'PUBLIC'",
                            Integer.class,
                            tenantId,
                            sessionId)
                    == 1) {
                sessions.appendPublicEventIfAbsent(
                        tenantId,
                        sessionId,
                        null,
                        "action.updated",
                        Map.of("actionId", id, "state", state),
                        false,
                        "action:" + id + ":" + event.path("sequence").asLong());
            }
        }
    }

    // 【補足】アクション記録が参照するリソース（選択肢・入力・継続・決定）の参照行を、いったん全削除して入れ直す。
    // 参照行があるリソースは GC（ガベージコレクション）で消されないため、ここでの管理がリソースの寿命を決める。
    private void replaceActionReferences(String tenantId, String workspaceId, String sessionId,
            String actionId, long revision, JsonNode optionsRef, JsonNode options, JsonNode decisionRef) {
        String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(
                sessionId, "action", actionId);
        List<JsonNode> refs = new ArrayList<>(List.of(optionsRef));
        if (options.has("inputRef")) {
            refs.add(options.get("inputRef"));
        }
        if (options.has("continuationRef")) {
            refs.add(options.get("continuationRef"));
        }
        if (decisionRef != null && !decisionRef.isNull()) {
            refs.add(decisionRef);
        }
        jdbc.update(
                "DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ? AND owner_kind ="
                        + " 'SESSION_RECORD' AND owner_ref = ?",
                tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
        for (JsonNode ref : refs) {
            String resourceId = ref.path("resourceId").asText();
            jdbc.update(
                    "INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id, workspace_id, session_id, resource_id, gmt_create) VALUES ('SESSION_RECORD', ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    ManagedSchemaKeys.identity(ownerRef), revision, tenantId, workspaceId, sessionId, resourceId);
        }
    }

    // 【補足】このアクションが「公開（トップレベル）セッションのプランモード中ターンでの exit_plan_mode 承認」かを判定する。
    // プランの承認は通常の承認より強い権限（所有者かつ OPERATOR）を要求するため、admit() でも使う。
    private boolean publicPlanExit(String tenantId, String sessionId, JsonNode options) {
        return options.path("v").asInt() == 3 && options.path("toolName").asText().equals("exit_plan_mode")
                && jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn t JOIN ma_session s ON s.tenant_id=t.tenant_id"
                        + " AND s.session_id=t.session_id WHERE t.tenant_id=? AND t.session_id=? AND t.prompt_id=?"
                        + " AND t.is_plan_enabled=TRUE AND s.session_kind='PUBLIC' AND s.parent_session_id IS NULL",
                        Integer.class, tenantId, sessionId, options.path("turnId").asText()) == 1;
    }

    public Optional<Action> find(String tenantId, String sessionId, String id) {
        if (!JdbcManagedActionStore.ACTION_ID.matcher(id).matches()) {
            return Optional.empty();
        }
        return jdbc
                .query(
                        "SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns() + " FROM ma_session_record WHERE record_kind = 'ACTION' AND tenant_id = ? AND session_id = ? AND action_id = ?",
                        (r, row) ->
                                new Action(
                                        r.getString("action_id"),
                                        r.getString("state"),
                                        read(r.getString("options_json")),
                                        r.getString("decision_receipt_id"),
                                        r.getString("decision_digest")),
                        tenantId, sessionId, id)
                .stream()
                .findFirst();
    }

    // 【補足】親セッションと、その公開子エージェントのセッションにある応答待ちアクションを新しい順に一覧する。
    // before / beforeSession / beforeId は「前ページの最後の行」を表すカーソル（キーセットページング）。
    public List<ScopedAction> listWithChildren(String tenant, String parent, Long before,
            String beforeSession, String beforeId, int limit) {
        List<Object> args = new ArrayList<>(List.of(tenant, parent, parent));
        String cursor = "";
        if (before != null) {
            cursor = " AND (r.gmt_create < ? OR r.gmt_create = ? AND (r.session_id < ?"
                    + " OR r.session_id = ? AND r.action_id < ?))";
            args.addAll(List.of(before, before, beforeSession, beforeSession, beforeId));
        }
        args.add(limit);
        return jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns("r")
                        + " FROM ma_session_record r JOIN ma_session s ON s.tenant_id=r.tenant_id"
                        + " AND s.session_id=r.session_id AND s.is_publication_retention_registered = 1"
                        + " WHERE r.tenant_id=? AND r.record_kind='ACTION'"
                        + " AND r.state='requested' AND s.deleted_at IS NULL AND (s.session_id=?"
                        + " OR s.parent_session_id=? AND s.public_child_agents_version=1)" + cursor
                        + " ORDER BY r.gmt_create DESC, r.session_id DESC, r.action_id DESC LIMIT ?",
                (row, index) -> new ScopedAction(row.getString("session_id"),
                        new Action(row.getString("action_id"), row.getString("state"),
                                read(row.getString("options_json")), row.getString("decision_receipt_id"),
                                row.getString("decision_digest"))), args.toArray());
    }

    // 【補足】1 セッション内の応答待ちアクション一覧（カーソル付きページング）。
    public List<Action> list(
            String tenantId, String sessionId, Long before, String beforeId, int limit) {
        List<Object> args = new ArrayList<>(List.of(tenantId, sessionId));
        String cursor = "";
        if (before != null) {
            cursor = " AND (gmt_create < ? OR gmt_create = ? AND action_id < ?)";
            args.add(before);
            args.add(before);
            args.add(beforeId);
        }
        args.add(limit);
        return jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns() + " FROM ma_session_record WHERE record_kind = 'ACTION' AND tenant_id = ? AND session_id = ? AND state = 'requested'"
                        + cursor
                        + " ORDER BY gmt_create DESC, action_id DESC LIMIT ?",
                (r, row) ->
                        new Action(
                                r.getString("action_id"),
                                r.getString("state"),
                                read(r.getString("options_json")),
                                r.getString("decision_receipt_id"),
                                r.getString("decision_digest")),
                args.toArray());
    }

    // 【補足】利用者の応答を受け付ける中心処理。戻り値の OperationAdmission の 2 番目の値は「既存の操作の再生（replay）か」。
    // 手順:
    // 1) セッション行を FOR UPDATE でロックし、所有者かどうかを先に判定する。
    // 2) 同じ冪等キーの操作があれば再生する（内容が違えば 409）。ただし「配送失敗（予算切れ・決定期限切れ）」の場合は、
    //    条件付きで PENDING に戻して再配送する（resurrect）か、既に同じ決定が反映済みなら COMPLETED に直す（heal）。
    // 3) 新規なら権限を確認する（Shell の承認は所有者のみ、それ以外は所有者か Workspace の OPERATOR）。
    // 4) 実行環境・移行フェンス・セッション状態・アクションの存在・応答内容・未終了・期限内を順に検査する。
    // 5) ACTION_DECISION の受領記録で「1 アクションにつき決定は 1 つ」を保証する（同じ決定なら既存操作を返す）。
    // 6) ma_operation（PENDING）と受領記録を INSERT し、アクション待ちで止めていたターンを再開可能にする（unpark）。
    @Transactional
    public OperationAdmission admit(
            String tenantId,
            String sessionId,
            String actorId,
            String actorDigest,
            String key,
            String requestDigest,
            String actionId,
            JsonNode body,
            long now) {
        // Serialize admission with journal projection and other Session commands.
        // The guard may have opened an older repeatable-read snapshot.
        // ジャーナルの投影や他の Session コマンドと受け入れを直列化する。ガードが以前の REPEATABLE READ
        // スナップショットをすでに開いている可能性がある。
        String sessionStatus = jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id ="
                        + " ? AND session_kind = 'PUBLIC' FOR UPDATE",
                String.class,
                tenantId,
                sessionId);
        OwnerRow ownerRow = ownerRow(tenantId, sessionId);
        // The immutable owner arms answer before the replay; the mutable
        // Workspace role arm follows it, so a role revoked after admission
        // still resolves a retry to the caller's own operation.
        // 不変の所有者条件を再生前に、変更され得る Workspace ロール条件を再生後に検査する。
        // 受理後にロールを失っていても、その呼び出し元自身の操作への再試行なら解決できる。
        boolean admitted = ownerIdentityAdmits(ownerRow, actorId);
        List<String> replay =
                jdbc.query(
                        "SELECT operation_id FROM ma_operation WHERE scope_kind = 'SESSION' AND scope_id = ? AND target_id ="
                            + " ? AND tenant_id = ? AND session_id = ? AND operation_kind ="
                            + " 'ACTION_RESPONSE' AND actor_digest = ? AND idempotency_digest = ?"
                            + " AND idempotency_key = ?",
                        (r, row) -> r.getString(1),
                        ManagedSchemaKeys.identity(sessionId), ManagedSchemaKeys.identity(sessionId),
                        tenantId, sessionId, actorDigest, ManagedSchemaKeys.key(key), key);
        if (!replay.isEmpty()) {
            OperationRecord existing =
                    sessions.findOperation(tenantId, sessionId, replay.get(0)).orElseThrow();
            if (!existing.requestDigest().equals(requestDigest)) {
                throw new ManagedAgentException(
                        409,
                        "idempotency_conflict",
                        "The idempotency key was reused with different content.");
            }
            if ("FAILED".equals(existing.state())
                    && ("action_response_delivery_failed"
                                    .equals(existing.failureCode())
                            || "action_response_decision_expired"
                                    .equals(existing.failureCode()))) {
                // The delivery failed past its budget while the Action is
                // still waiting: the caller's retry re-admits the same
                // response under the same key, digest and row — a second
                // vote stays impossible — instead of returning the stale
                // failure receipt forever. Only the budget terminal is
                // re-admissible: a FAILED the Harness itself produced (a
                // definitive 400 invalid_action_response, or an ended
                // Action) keeps replaying its recorded terminal row, since
                // re-sending the identical body would only repeat a refusal
                // the Harness already made. The Session gate does apply:
                // on a Session that no longer accepts responses the replay
                // keeps returning the recorded failure instead of
                // re-admitting deliveries that can never land. The Action's
                // expiry applies too: a fresh admission would refuse it
                // 409 action_expired, and a resurrected PENDING row for an
                // expired Action could never complete — it would only wedge
                // lifecycle admission, which counts any open operation. A
                // decision-expired row can never satisfy that expiry guard
                // again — its Action's deadline has already passed — so for
                // it only the digest-match heal below applies.
                // 配送の試行予算を使い切っても Action がまだ待機中なら、呼び出し元の再試行で同じ応答を同じ
                // キー・ダイジェスト・行に再受理する。古い失敗の受領記録を返し続けず、2票目を生じさせない。
                // 再受理できるのは予算到達による終端だけである。確定的な 400 invalid_action_response や
                // Action の終了など、Harness 自身による FAILED は保存した終端結果を再生し続ける。
                // 同じ本文を送っても既出の拒否しか返らないためである。Session がもう応答を受理できなければ、
                // 成立不能な再配送を受理せず記録済み失敗を返す。Action の期限も検査する。新規受理なら 409
                // action_expired となり、期限切れの Action を PENDING に戻しても完了できず、未完了操作を
                // 数えるライフサイクル受け入れを妨げる。決定期限切れの行は期限条件を再び満たせないため、
                // 後続のダイジェスト一致による修復だけを適用する。
                Response failedResponse = response(tenantId, sessionId,
                        existing.operationId());
                Optional<Action> action = failedResponse.actionId() == null
                        ? Optional.empty()
                        : find(tenantId, sessionId, failedResponse.actionId());
                String replayStorage = jdbc.queryForObject(
                        "SELECT workspace_storage_id FROM"
                                + " ma_session WHERE tenant_id = ?"
                                + " AND session_id = ?",
                        String.class, tenantId, sessionId);
                // A workspace migration holding the storage fence blocks a
                // resurrected delivery exactly like a fresh admission
                // (requireSessionOpen below): the fence is the migration's
                // own evidence that a new write must wait. The heal path
                // must not throw, though — a held fence falls through to the
                // recorded terminal failure, which keeps replaying with its
                // re-admissibility intact until the fence lifts (review
                // round 7, R7-4).
                // Workspace 移行がストレージのフェンスを保持していれば、新規の受け入れ（下の
                // requireSessionOpen）と同じく、再開する配送も止める。フェンスは新規書き込みを待たせるための
                // 移行自身の証拠である。ただし修復経路では例外を出さず、フェンスがあれば記録済みの終端失敗を
                // 返す。フェンスが解除されるまでは再受理可能な状態を保ってこの結果を再生する（レビュー第7回
                // R7-4）。
                if (action.isPresent()
                        && "requested".equals(action.get().state())
                        && now < action.get().options().path("expiresAt")
                                .asLong()
                        && "ACTIVE".equals(sessionStatus)
                        && (replayStorage == null
                                || WorkspaceMigrationAdmission.owner(jdbc,
                                        tenantId, replayStorage) == null)) {
                    // The resurrect re-arms a delivery, so the mutable
                    // actor gate is re-evaluated here: a Workspace role
                    // revoked after the first delivery failed must not
                    // re-admit the answer (review round 10, R10-1). The
                    // read-only replay below stays open to it.
                    // 再開は配送を再び有効にするため、変わり得る操作主体の権限を再評価する。初回配送失敗後に
                    // Workspace のロールを失った主体の応答を再受理しない（レビュー第10回 R10-1）。
                    // 以下の読み取り専用の再生は引き続き許可する。
                    if (!admitted && !workspaceOperatorAdmits(tenantId,
                            ownerRow, actorId)) {
                        throw forbidden();
                    }
                    // Re-arming a delivery certifies delivery exactly like
                    // a fresh admission, so the same execution-facts gate
                    // applies: a bound Session whose creator-keyed facts
                    // lapsed gets the fresh path's 409 instead of a
                    // PENDING row the arbiter can never reach (review
                    // round 12, R12-2). The read-only heal below arms no
                    // delivery and needs no gate.
                    // 配送を再び有効にする場合は新規受理と同じ実行条件で配送可能かを確認する。バインド済み
                    // Session の作成者単位の条件が失効した場合は、裁定役が処理できない PENDING 行を作らず新規
                    // 経路と同じ 409 を返す（レビュー第12回 R12-2）。以下の読み取り専用の修復は配送を有効に
                    // しないのでこの検査を必要としない。
                    if (ownerRow.workspaceId() != null
                            && !sessions.hasExecutionRegistryFacts(tenantId,
                                    sessionId)) {
                        throw new ManagedAgentException(409,
                                "workspace_unavailable",
                                "Hosted Workspace execution is not available.");
                    }
                    jdbc.update("UPDATE ma_operation SET state ="
                                    + " 'PENDING', phase = 'PENDING',"
                                    + " delivery_state ="
                                    + " 'PENDING', failure_code = NULL,"
                                    + " attempt_count = 0,"
                                    + " budget_exempt_attempt = 0,"
                                    + " claim_owner ="
                                    + " NULL, claim_until = NULL, receipt_id"
                                    + " = NULL, available_at = ?, gmt_modified"
                                    + " = ?, completed_at = NULL WHERE"
                                    + " tenant_id = ? AND session_id = ? AND"
                                    + " operation_id = ?",
                            now, now, tenantId, sessionId,
                            existing.operationId());
                    AgentActionParking.unparkActionTurns(jdbc, tenantId, sessionId, now);
                    return new OperationAdmission(
                            sessions.findOperation(tenantId, sessionId,
                                    existing.operationId()).orElseThrow(),
                            true);
                }
                // The projection shows the Action decided with THIS
                // response's own decision — the delivery did land and only
                // Java's record is wrong, so the replay settles the row in
                // place with the decision receipt instead of returning the
                // stale failure forever. The row is never resurrected to
                // PENDING, so a second vote stays impossible; a digest
                // mismatch (another actor's decision, an expired or
                // cancelled Action) keeps replaying the recorded failure.
                // 投影が、この応答自身の決定によって Action が判定済みであると示している。配送は成立済みで
                // Java の記録だけが誤っているため、古い失敗結果を返し続けず、再生時に決定の受領記録でその行
                // を確定する。PENDING に戻さないので二重の投票は起きない。別の主体による決定、期限切れ、
                // 取消などによりダイジェストが一致しない場合は記録済みの失敗を再生し続ける。
                if (action.isPresent()
                        && "decided".equals(action.get().state())
                        && action.get().decisionDigest() != null
                        && action.get().decisionDigest().equals(
                                ManagedActionStore.decisionDigest(failedResponse.body()))) {
                    // The heal settles the row: same gate, same reason.
                    // 修復は行を確定するので、同じ理由で同じ検査を適用する。
                    if (!admitted && !workspaceOperatorAdmits(tenantId,
                            ownerRow, actorId)) {
                        throw forbidden();
                    }
                    jdbc.update("UPDATE ma_operation SET state ="
                                    + " 'COMPLETED', phase = 'SETTLED',"
                                    + " admission_stage ="
                                    + " 'HARNESS_CONFIRMED', delivery_state ="
                                    + " 'CONFIRMED', receipt_id = ?,"
                                    + " failure_code = NULL,"
                                    + " decision_receipt_id = ?, claim_owner"
                                    + " = NULL, claim_until = NULL,"
                                    + " gmt_modified = ?, completed_at = ?"
                                    + " WHERE tenant_id = ? AND session_id ="
                                    + " ? AND operation_id = ? AND state ="
                                    + " 'FAILED' AND failure_code IN"
                                    + " ('action_response_delivery_failed',"
                                    + " 'action_response_decision_expired')",
                            "rcpt_" + UUID.randomUUID().toString()
                                    .replace("-", ""),
                            action.get().decisionReceiptId(),
                            now, now, tenantId, sessionId,
                            existing.operationId());
                    AgentActionParking.unparkActionTurns(jdbc, tenantId, sessionId, now);
                    return new OperationAdmission(
                            sessions.findOperation(tenantId, sessionId,
                                    existing.operationId()).orElseThrow(),
                            true);
                }
            }
            return new OperationAdmission(existing, true);
        }
        // A Shell answer runs a command, so the Workspace-operator arm does
        // not apply — including external Shell. Other Actions keep that arm.
        // Shell に対する応答はコマンドを実行するため、外部 Shell も含め Workspace の OPERATOR 向けの分岐
        // を適用しない。他の Action はその分岐を維持する。
        boolean shell = ownerRow != null && (WorkspaceToolProfiles.isPublicShell(ownerRow.toolProfile())
                || WorkspaceToolProfiles.isExternalShell(ownerRow.toolProfile()));
        if (!admitted && (shell || !workspaceOperatorAdmits(tenantId, ownerRow, actorId))) {
            throw shell ? shellForbidden() : forbidden();
        }
        // Every bound admission certifies delivery exactly like the
        // submitter family: the recorded create-command actor must still
        // back execution, so a demoted creator moves an answer to 409
        // rather than letting it be queued where the arbiter can never
        // reach — whichever arm admitted the caller.
        // バインド済みの受け入れはすべて、送信者向けの経路と同じく配送可能かを確認する。
        // どの分岐で呼び出し元を受理した場合も、記録済みの作成コマンドの操作主体に今も実行権限が必要で
        // ある。作成者が降格していれば裁定役が処理できないキューに入れず、409 を返す。
        if (ownerRow.workspaceId() != null
                && !sessions.hasExecutionRegistryFacts(tenantId, sessionId)) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "Hosted Workspace execution is not available.");
        }
        WorkspaceMigrationAdmission.requireSessionOpenForAdmission(jdbc, tenantId, sessionId);
        if (!"ACTIVE".equals(sessionStatus)) {
            throw new ManagedAgentException(409, "session_inactive", "The Session does not accept responses.");
        }
        Action action =
                find(tenantId, sessionId, actionId)
                        .orElseThrow(
                                () ->
                                        new ManagedAgentException(
                                                404,
                                                "action_not_found",
                                                "The Action was not found."));
        JsonNode o = action.options();
        if (publicPlanExit(tenantId, sessionId, o)
                && (!admitted || !workspaceOperatorAdmits(tenantId, ownerRow, actorId))) {
            throw new ManagedAgentException(403, "action_forbidden",
                    "Only the Session owner with current OPERATOR access may approve a public plan.");
        }
        if (body.size() != 3
                || (ManagedUserQuestions.isQuestion(o) ? !validAnswers(o, body.path("answers"))
                        : !body.path("optionId").isTextual()
                                || !List.of("allow", "deny").contains(body.path("optionId").asText()))
                || !body.path("inputRevision").isIntegralNumber()
                || body.path("inputRevision").asLong() != o.path("inputRevision").asLong()
                || !body.path("policyRevision").equals(o.path("policyRevision"))) {
            throw new ManagedAgentException(
                    400,
                    "invalid_action_response",
                    "The response does not match the original Action.");
        }
        if (!"requested".equals(action.state())) {
            throw new ManagedAgentException(
                    409,
                    ManagedActionStore.endedCode(action.state()),
                    "The Action has already ended.");
        }
        if (now >= o.path("expiresAt").asLong()) {
            throw new ManagedAgentException(
                    409, "action_expired", "The Action has expired.");
        }
        // 【補足】受領記録のスコープは「セッション + アクション ID + 入力リビジョン」。同じアクションへの 2 つ目の異なる決定を防ぐ。
        String scope = ManagedSessionStore.sessionScopeKey(tenantId, sessionId);
        String actionScope = ManagedSchemaKeys.key(scope, actionId, Long.toString(o.path("inputRevision").asLong()));
        String decision = ManagedActionStore.decisionDigest(body);
        List<String[]> reserved = jdbc.query(
                        "SELECT request_digest, result_operation_ref FROM ma_request_receipt WHERE"
                                + " namespace = 'ACTION_DECISION' AND tenant_id = ? AND"
                                + " scope_ref = ?",
                (r, row) -> new String[]{r.getString(1), r.getString(2)}, tenantId,
                ManagedSchemaKeys.identity(ManagedIdentityRefs.receiptScopeRef(tenantId, actionScope)));
        if (!reserved.isEmpty()) {
            if (!decision.equals(reserved.getFirst()[0])) {
                throw new ManagedAgentException(409, "action_already_resolved", "A different Action decision is already admitted.");
            }
            String original = jdbc.queryForObject("SELECT operation_id FROM ma_operation WHERE operation_ref = ?",
                    String.class, ManagedSchemaKeys.identity(reserved.getFirst()[1]));
            return new OperationAdmission(sessions.findOperation(tenantId, sessionId, original).orElseThrow(), true);
        }
        String op = "op_" + UUID.randomUUID().toString().replace("-", "");
        String operationRef = ManagedIdentityRefs.operationRef(OperationKind.ACTION_RESPONSE.name(),
                tenantId, "SESSION", sessionId, sessionId, op);
        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, target_kind, target_id, tenant_id, session_id, operation_id, operation_kind, actor_digest, idempotency_key, idempotency_digest, request_digest, request_json, phase, state, admission_stage, delivery_state, session_status_before, available_at, gmt_create, gmt_modified, action_id) VALUES (?, ?, ?, 'SESSION', ?, ?, ?, ?, 'ACTION_RESPONSE', ?, ?, ?, ?, ?, 'PENDING', 'PENDING', 'JAVA_DURABLE', 'PENDING', 'ACTIVE', ?, ?, ?, ?)",
                ManagedSchemaKeys.identity(operationRef), "SESSION", ManagedSchemaKeys.identity(sessionId), ManagedSchemaKeys.identity(sessionId), tenantId, sessionId, op,
                actorDigest, key, ManagedSchemaKeys.key(key), requestDigest, body.toString(), now, now, now, actionId);
        jdbc.update(
                "INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id, idempotency_key, idempotency_digest, request_digest, state, session_id, action_id, action_version, result_operation_ref, gmt_create, gmt_modified) VALUES (?, 'ACTION_DECISION', ?, 'SESSION', ?, ?, ?, ?, ?, 'ADMITTED', ?, ?, ?, ?, ?, ?)",
                ManagedSchemaKeys.receiptKey(ReceiptNamespace.ACTION_DECISION, tenantId, ReceiptScope.SESSION, actionScope, actionId),
                tenantId, ManagedSchemaKeys.identity(ManagedIdentityRefs.receiptScopeRef(tenantId, actionScope)), ManagedSchemaKeys.identity(actionScope), actionId, ManagedSchemaKeys.key(actionId), decision,
                sessionId, actionId, o.path("inputRevision").asLong(), ManagedSchemaKeys.identity(operationRef), now, now);
        AgentActionParking.unparkActionTurns(jdbc, tenantId, sessionId, now);

        return new OperationAdmission(
                sessions.findOperation(tenantId, sessionId, op).orElseThrow(), false);
    }

    // 【補足】Harness 側のプロンプト ID から公開ターン ID を引く。
    public Optional<String> publicTurnId(String tenantId, String sessionId, String promptId) {
        return jdbc
                .query(
                        "SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id"
                                + " = ? AND prompt_id = ?",
                        (r, row) -> r.getString(1),
                        tenantId,
                        sessionId,
                        promptId)
                .stream()
                .findFirst();
    }

    // 【補足】応答操作 1 件の内容（対象アクション、応答本文、失敗コード、決定受領 ID）を読む。
    public Response response(String tenantId, String sessionId, String op) {
        return jdbc.queryForObject(
                "SELECT action_id, request_json, failure_code, decision_receipt_id FROM"
                        + " ma_operation WHERE tenant_id = ? AND session_id = ? AND"
                        + " operation_id = ? AND operation_kind = 'ACTION_RESPONSE'",
                (r, row) ->
                        new Response(
                                r.getString(1),
                                read(r.getString(2)),
                                r.getString(3),
                                r.getString(4)),
                tenantId,
                sessionId,
                op);
    }

    // 【補足】配送対象の応答操作を最大 50 件取得する。PENDING で配送可能時刻を過ぎたものと、配送担当のリース（LEASED）が
    // 期限切れになったもの（担当プロセスが落ちた等）を拾う。ActionResponseCoordinator の定期処理から呼ばれる。
    public List<OperationTarget> deliverable(long now) {
        return jdbc.query(
                "SELECT tenant_id, session_id, operation_id FROM ma_operation WHERE operation_kind = 'ACTION_RESPONSE' AND ((delivery_state = 'PENDING' AND available_at <= ?) OR (delivery_state = 'LEASED' AND claim_until < " + ManagedSchemaTime.SQL_NOW + ")) AND state IN ('PENDING', 'RUNNING') ORDER BY available_at LIMIT 50",
                (r, row) -> new OperationTarget(r.getString(1), r.getString(2), r.getString(3)),
                now);
    }

    // 【補足】応答が配送される前にアクション自体が終わった（決定済み・期限切れ・取り消し）ものを確定する。
    // アクションの決定内容が応答と一致すれば COMPLETED、そうでなければアクションの終了状態に応じた失敗コードで FAILED。
    public void settleEndedResponses(long now) {
        record EndedResponse(OperationTarget target, JsonNode body, String actionState,
                String decisionDigest, String decisionReceiptId) { }
        List<EndedResponse> ended = jdbc.query(
                        "SELECT o.tenant_id, o.session_id, o.operation_id, o.request_json,"
                            + " a.state, a.decision_digest, a.decision_receipt_id FROM ma_operation o JOIN"
                            + " ma_session_record a ON a.record_kind = 'ACTION' AND"
                            + " a.tenant_id = o.tenant_id AND"
                            + " a.session_id = o.session_id AND a.action_id = o.action_id WHERE"
                            + " o.operation_kind = 'ACTION_RESPONSE' AND o.delivery_state IN"
                            + " ('PENDING', 'LEASED') AND a.state <> 'requested' LIMIT 50",
                (r, row) -> new EndedResponse(
                        new OperationTarget(r.getString(1), r.getString(2), r.getString(3)),
                        read(r.getString(4)), r.getString(5), r.getString(6), r.getString(7)));
        for (EndedResponse response : ended) {
            OperationTarget target = response.target();
            boolean matched = "decided".equals(response.actionState())
                    && ManagedActionStore.decisionDigest(response.body()).equals(response.decisionDigest());
            jdbc.update(
                    "UPDATE ma_operation SET state = ?, phase = 'SETTLED', admission_stage = 'HARNESS_CONFIRMED', delivery_state = 'CONFIRMED', receipt_id = ?, failure_code = ?, decision_receipt_id = ?, claim_owner = NULL, claim_until = NULL, gmt_modified = ?, completed_at = ? WHERE tenant_id = ? AND session_id = ? AND operation_id = ? AND operation_kind = 'ACTION_RESPONSE' AND delivery_state IN ('PENDING', 'LEASED')",
                    matched ? "COMPLETED" : "FAILED",
                    "rcpt_" + UUID.randomUUID().toString().replace("-", ""),
                    matched ? null : ManagedActionStore.endedCode(response.actionState()),
                    matched ? response.decisionReceiptId() : null,
                    now, now, target.tenantId(), target.sessionId(), target.operationId());
        }
    }

    // 【補足】配送結果を確定する。リースの所有者（owner）・世代（claim_generation）が一致し、リースが期限内の場合だけ更新する。
    // これにより、リース切れ後に別プロセスが引き継いだ操作を、古いプロセスが誤って確定するのを防ぐ。
    @Transactional
    public void complete(
            OperationRecord op,
            String owner,
            String errorCode,
            String decisionReceiptId,
            boolean harnessConfirmed,
            long now) {
        jdbc.update(
                "UPDATE ma_operation SET state = ?, phase = 'SETTLED', admission_stage = ?, delivery_state = 'CONFIRMED', receipt_id = ?, failure_code = ?, decision_receipt_id = ?, claim_owner = NULL, claim_until = NULL, gmt_modified = ?, completed_at = ? WHERE tenant_id = ? AND session_id = ? AND operation_id = ? AND delivery_state = 'LEASED' AND claim_owner = ? AND operation_kind = 'ACTION_RESPONSE' AND claim_generation = ? AND claim_until > " + ManagedSchemaTime.SQL_NOW,
                errorCode == null ? "COMPLETED" : "FAILED",
                harnessConfirmed ? "HARNESS_CONFIRMED" : "JAVA_DURABLE",
                "rcpt_" + UUID.randomUUID().toString().replace("-", ""),
                errorCode,
                decisionReceiptId,
                now,
                now,
                op.tenantId(),
                op.sessionId(),
                op.operationId(),
                owner,
                op.claimGeneration());
    }
}
