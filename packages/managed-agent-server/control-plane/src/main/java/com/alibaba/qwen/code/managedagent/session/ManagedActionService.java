package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedUserQuestions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicActionList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: 「アクション（Action）」＝ エージェントが実行中に利用者へ求める確認
// （ツール実行の許可 permission / 選択式・記述式の質問 question）の一覧・取得・応答受付を行うサービス。
// - 呼び出し元: server の api/ManagedActionController（公開 API /v1/agents/sessions/{id}/actions... と
//   Web Shell 用 API /api/agent/web-shell/v1/actions/...）、SessionLifecycleService。
// - 応答は respond() で「操作（operation）」として冪等に DB へ受け付け、実際の Harness への配送は
//   ActionResponseCoordinator.dispatch() が非同期に行う（受付と配送を分離）。
// - 同じデータを 2 種類の API 形式で返す: 公開 API は snake_case（input_preview）、Web Shell は camelCase（inputPreview）。
//   多くのメソッドの引数 web=true が Web Shell 形式を意味する。
@Service
public class ManagedActionService {
    private static final Logger LOG =
            LoggerFactory.getLogger(ManagedActionService.class);
    // 【補足】許可確認画面で利用者に見せる「ツール入力のプレビュー」の最大バイト数（exit_plan_mode のみ 64 KiB）。
    private static final int INPUT_PREVIEW_BYTES = 8192;
    private static final int MAX_CURSOR_LENGTH = 512;
    private static final Pattern CURSOR_TIMESTAMP = Pattern.compile("0|[1-9][0-9]{0,18}");
    private static final Pattern CURSOR_SESSION = Pattern.compile("[0-9a-f-]{36}");
    private static final Pattern UPPERCASE_LETTER = Pattern.compile("([A-Z])");
    // 【補足】camelCase → snake_case 変換用（例: inputRevision → input_revision）。PREVIEW_TOOLS は入力プレビューを
    // 表示してよいツール名の許可リスト（ここに無いツールの入力は表示しない）。
    private static final Set<String> PREVIEW_TOOLS =
            Set.of("web_fetch", "read_file", "write_file", "edit", "run_shell_command",
                    "todo_write", "loop_wakeup", "cron_create", "cron_list", "cron_delete", "context_search", "context_remember", "context_get", "context_forget",
                    "agent", "send_message", "team_create", "task_create",
                    "task_update", "workflow", "request_shutdown", "exit_plan_mode",
                    "team_plan_approval");
    private final ManagedAgentService sessions;
    private final ManagedActionStore actions;
    private final ManagedExtensionRecordStore resources;
    private final ActionResponseCoordinator coordinator;
    private final RequestDigests digests;
    private final Clock clock;
    private final ObjectMapper json;

    public ManagedActionService(
            ManagedAgentService sessions,
            ManagedActionStore actions,
            ManagedExtensionRecordStore resources,
            ActionResponseCoordinator coordinator,
            RequestDigests digests,
            @Qualifier("managedAgentClock") Clock clock,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.actions = actions;
        this.resources = resources;
        this.coordinator = coordinator;
        this.digests = digests;
        this.clock = clock;
        this.json = json;
    }

    // 【補足】一覧のページングは「limit + 1 件読み、limit を超えたら続きあり（more）」という定番の方法。
    // 次ページのカーソルはページ最後の行の (作成時刻, アクション ID) を Base64URL にしたもの。
    public PublicActionList listPublic(
            String tenant, String actor, String session, String cursor, int limit) {
        List<Action> rows = page(tenant, actor, session, cursor, limit);
        boolean more = rows.size() > limit;
        List<Action> page = rows.subList(0, Math.min(limit, rows.size()));
        return new PublicActionList(
                page.stream().map(a -> view(tenant, session, a, false)).toList(),
                more,
                more ? cursor(page.get(page.size() - 1)) : null);
    }

    // 【補足】includeChildren=true なら、子セッション（サブエージェント）のアクションもまとめて一覧する。
    // 子を含む場合はカーソルにセッション ID も含める（複数セッションの行を一意に並べるため）。
    public PublicActionList listPublic(String tenant, String actor, String session,
            String cursor, int limit, boolean includeChildren) {
        if (!includeChildren) {
            return listPublic(tenant, actor, session, cursor, limit);
        }
        var rows = childPage(tenant, actor, session, cursor, limit);
        boolean more = rows.size() > limit;
        var page = rows.subList(0, Math.min(limit, rows.size()));
        return new PublicActionList(page.stream().map(row -> view(tenant, row.sessionId(), row.action(), false)).toList(),
                more, more ? childCursor(tenant, session, page.getLast()) : null);
    }

    public WebShellPage<JsonNode> listWebShell(String tenant, String actor, String session,
            String cursor, int limit, boolean includeChildren) {
        if (!includeChildren) {
            return listWebShell(tenant, actor, session, cursor, limit);
        }
        var rows = childPage(tenant, actor, session, cursor, limit);
        boolean more = rows.size() > limit;
        var page = rows.subList(0, Math.min(limit, rows.size()));
        return new WebShellPage<>(page.stream().map(row -> view(tenant, row.sessionId(), row.action(), true)).toList(),
                more ? childCursor(tenant, session, page.getLast()) : null, more);
    }

    // 【補足】子込みカーソルの接頭辞。(テナント, セッション) のハッシュを含めることで、別セッションのカーソルを
    // 流用できないようにする（"\u0000" は区切り文字で、値の連結が曖昧にならないようにするため）。
    private String childCursorScope(String tenant, String session) {
        return "children:" + DigestUtils.sha256Hex(tenant + "\u0000" + session) + ":";
    }

    // 【補足】子込み一覧の 1 ページを読む。ルートが子エージェント公開機能（version 1）に対応していなければ 400。
    // カーソル "children:<hash>:作成時刻:セッションID:アクションID" を検証して続きの位置を得る。
    // 読んだ行に含まれる各子セッションについて、利用者の閲覧権限を 1 回ずつ確認する（権限の無い子が混ざれば例外）。
    private List<ManagedActionStore.ScopedAction> childPage(String tenant, String actor, String session,
            String cursor, int limit) {
        var root = sessions.requireReadableSession(tenant, actor, session);
        if (root.publicChildAgentsVersion() != 1 || limit < 1 || limit > 100) {
            throw new ManagedAgentException(400, "unsupported_feature", "Child Action aggregation is unavailable");
        }
        Long before = null;
        String beforeSession = null;
        String beforeId = null;
        if (cursor != null && !cursor.isEmpty()) {
            try {
                if (cursor.length() > MAX_CURSOR_LENGTH) {
                    throw new IllegalArgumentException();
                }
                String decoded = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
                String scope = childCursorScope(tenant, session);
                if (!decoded.startsWith(scope)) {
                    throw new IllegalArgumentException();
                }
                String[] parts = decoded.substring(scope.length()).split(":", -1);
                if (parts.length != 3 || !CURSOR_TIMESTAMP.matcher(parts[0]).matches()
                        || !CURSOR_SESSION.matcher(parts[1]).matches()
                        || !ManagedActionStore.ACTION_ID.matcher(parts[2]).matches()) {
                    throw new IllegalArgumentException();
                }
                before = Long.parseLong(parts[0]);
                beforeSession = parts[1];
                beforeId = parts[2];
            } catch (IllegalArgumentException invalid) {
                throw new ManagedAgentException(400, "invalid_cursor", "Child Action cursor is invalid");
            }
        }
        var rows = actions.listWithChildren(tenant, session, before, beforeSession, beforeId, limit + 1);
        Set<String> checkedSessions = new HashSet<>();
        checkedSessions.add(session);
        for (var row : rows) {
            if (checkedSessions.add(row.sessionId())) {
                sessions.requireReadableSession(tenant, actor, row.sessionId());
            }
        }
        return rows;
    }

    private String childCursor(String tenant, String session, ManagedActionStore.ScopedAction row) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString((childCursorScope(tenant, session)
                + row.action().options().path("createdAt").asLong() + ":" + row.sessionId() + ":"
                + row.action().id()).getBytes(StandardCharsets.UTF_8));
    }

    public WebShellPage<JsonNode> listWebShell(
            String tenant, String actor, String session, String cursor, int limit) {
        List<Action> rows = page(tenant, actor, session, cursor, limit);
        boolean more = rows.size() > limit;
        List<Action> page = rows.subList(0, Math.min(limit, rows.size()));
        return new WebShellPage<>(
                page.stream().map(a -> view(tenant, session, a, true)).toList(),
                more ? cursor(page.get(page.size() - 1)) : null,
                more);
    }

    // 【補足】アクション 1 件を取得する。存在しなければ HTTP 404 action_not_found。
    public JsonNode get(String tenant, String actor, String session, String id, boolean web) {
        sessions.requireReadableSession(tenant, actor, session);
        return view(
                tenant,
                session,
                actions.find(tenant, session, id)
                        .orElseThrow(
                                () ->
                                        new ManagedAgentException(
                                                404,
                                                "action_not_found",
                                                "The Action was not found.")),
                web);
    }

    public OperationAdmission respond(
            String tenant,
            String actor,
            String session,
            String id,
            String key,
            String kind,
            JsonNode revision,
            String policy,
            String option) {
        return respond(tenant, actor, session, id, key, kind, revision, policy, option, null, false);
    }

    public OperationAdmission respond(
            String tenant, String actor, String session, String id, String key,
            String kind, JsonNode revision, String policy, String option, JsonNode answers, boolean publicNames) {
        // 【補足】利用者の応答を受け付ける。引数:
        //   key=冪等キー（同じキーの再送は同じ結果を返す）、kind="permission" か "question"、
        //   revision=応答対象のアクション入力の版（古い画面からの応答を検出するため）、policy=ポリシーの版、
        //   option=許可確認で選んだ選択肢 ID、answers=質問への回答、publicNames=回答 JSON が公開 API の命名か。
        // 手順:
        //   1. 閲覧権限・冪等キー・kind・revision（整数）を検証
        //   2. question なら元の質問と照合して回答を正規化（canonicalAnswers）、permission なら optionId を設定
        //   3. actions.admit() で操作を冪等に保存（同じキーで内容が違えばストア側でエラー）
        //   4. まだ完了/失敗していなければ ActionResponseCoordinator.dispatch() で Harness への非同期配送を開始
        sessions.requireReadableSession(tenant, actor, session);
        ManagedAgentService.validateIdempotencyKey(key);
        if (!("permission".equals(kind) || "question".equals(kind))
                || revision == null
                || !revision.isIntegralNumber()
                || !revision.canConvertToLong()) {
            throw new ManagedAgentException(
                    400,
                    "invalid_action_response",
                    "The Action response kind or revision is invalid.");
        }
        ObjectNode body = json.createObjectNode();
        if ("question".equals(kind)) {
            Action action = actions.find(tenant, session, id).orElseThrow(() ->
                    new ManagedAgentException(404, "action_not_found", "The Action was not found."));
            try {
                if (option != null || !ManagedUserQuestions.isQuestion(action.options())) {
                    throw new IllegalArgumentException();
                }
                body.set("answers", ManagedUserQuestions.canonicalAnswers(action.options().get("questions"), answers, publicNames));
            } catch (IllegalArgumentException error) {
                throw new ManagedAgentException(400, "invalid_action_response", "The answer does not match the original question.");
            }
        } else {
            if (answers != null) {
                throw new ManagedAgentException(400, "invalid_action_response", "Permission responses cannot contain answers.");
            }
            body.put("optionId", option);
        }
        body.put("inputRevision", revision.longValue()).put("policyRevision", policy);
        OperationAdmission admitted =
                actions.admit(
                        tenant,
                        session,
                        actor,
                        digests.digest(Map.of("actorId", actor == null ? "" : actor)),
                        key,
                        digests.digest(Map.of("actionId", id, "response", body)),
                        id,
                        body,
                        clock.millis());
        if (!List.of("COMPLETED", "FAILED").contains(admitted.operation().state())) {
            coordinator.dispatch(tenant, session, admitted.operation().operationId());
        }
        return admitted;
    }

    // 【補足】受け付けた操作（operation）を API 応答形式に変換する。replay=true は「冪等キーの再送で既存の結果を返した」こと。
    // resolution は Harness で決定が確定（decisionReceiptId あり）した場合だけ設定される。
    public PublicCommandOperation publicOperation(OperationRecord op, boolean replay) {
        var response = actions.response(op.tenantId(), op.sessionId(), op.operationId());
        return new PublicCommandOperation(
                op.operationId(),
                op.sessionId(),
                "action_response",
                lower(op.state()),
                lower(op.admissionStage()),
                lower(op.deliveryState()),
                op.receiptId(),
                replay,
                resolution(op, response, false),
                "FAILED".equals(op.state()) ? response.errorCode() : null);
    }

    public WebShellCommandOperation webOperation(OperationRecord op, boolean replay) {
        var response = actions.response(op.tenantId(), op.sessionId(), op.operationId());
        return new WebShellCommandOperation(
                op.operationId(),
                op.sessionId(),
                "action_response",
                lower(op.state()),
                lower(op.admissionStage()),
                lower(op.deliveryState()),
                op.receiptId(),
                replay,
                resolution(op, response, true),
                "FAILED".equals(op.state()) ? response.errorCode() : null);
    }

    private JsonNode resolution(
            OperationRecord op, ManagedActionStore.Response response, boolean web) {
        if (!"COMPLETED".equals(op.state()) || response.decisionReceiptId() == null) {
            return null;
        }
        return json.createObjectNode()
                .put(web ? "actionId" : "action_id", response.actionId())
                .put("outcome", "decided")
                .put(web ? "receiptId" : "receipt_id", op.receiptId())
                .put(
                        web ? "decisionReceiptId" : "decision_receipt_id",
                        response.decisionReceiptId());
    }

    // 【補足】単一セッションの一覧ページを読む。カーソル "作成時刻:アクションID" を検証し、limit+1 件を取得する。
    private List<Action> page(
            String tenant, String actor, String session, String cursor, int limit) {
        sessions.requireReadableSession(tenant, actor, session);
        if (limit < 1 || limit > 100) {
            throw new ManagedAgentException(
                    400, "invalid_limit", "Limit must be between 1 and 100.");
        }
        Long before = null;
        String beforeId = null;
        if (cursor != null && !cursor.isEmpty()) {
            try {
                if (cursor.length() > MAX_CURSOR_LENGTH) {
                    throw new IllegalArgumentException();
                }
                String decoded =
                        new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
                String[] parts = decoded.split(":", 2);
                if (parts.length != 2 || !CURSOR_TIMESTAMP.matcher(parts[0]).matches()
                        || !ManagedActionStore.ACTION_ID.matcher(parts[1]).matches()) {
                    throw new IllegalArgumentException();
                }
                before = Long.parseLong(parts[0]);
                beforeId = parts[1];
            } catch (IllegalArgumentException error) {
                throw new ManagedAgentException(
                        400, "invalid_cursor", "Action cursor is invalid.");
            }
        }
        return actions.list(tenant, session, before, beforeId, limit + 1);
    }

    private String cursor(Action action) {
        return Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(
                        (action.options().path("createdAt").asLong() + ":" + action.id())
                                .getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】保存されたアクション（options に元データの JSON）を API 応答の JSON に組み立てる。
    // kind（question/permission）、発生元のツール呼び出し、版・期限などの項目、質問または選択肢、入力プレビュー、
    // 決定済みなら decisionReceiptId を含める。公開 API 形式では項目名を snake_case に変換する。
    private JsonNode view(String tenant, String session, Action action, boolean web) {
        JsonNode options = action.options();
        ObjectNode result =
                json.createObjectNode()
                        .put(web ? "actionId" : "id", action.id())
                        .put(web ? "sessionId" : "session_id", session)
                        .put("kind", ManagedUserQuestions.isQuestion(options) ? "question" : "permission")
                        .put("state", action.state());
        result.set(
                "source",
                json.createObjectNode()
                        .put("kind", "tool_call")
                        .put("id", options.path("functionCallId").asText()));
        for (String field :
                List.of(
                        "inputRevision",
                        "policyRevision",
                        "createdAt",
                        "expiresAt",
                        "functionCallId",
                        "toolName")) {
            String name = web ? field : UPPERCASE_LETTER.matcher(field).replaceAll("_$1").toLowerCase(Locale.ROOT);
            result.set(name, options.get(field));
        }
        actions.publicTurnId(tenant, session, options.path("turnId").asText())
                .ifPresent(turn -> result.put(web ? "turnId" : "turn_id", turn));
        if (ManagedUserQuestions.isQuestion(options)) {
            JsonNode questions = options.path("questions").deepCopy();
            if (!web) {
                for (JsonNode question : questions) {
                    ObjectNode item = (ObjectNode) question;
                    item.set("allow_text", item.remove("allowText"));
                }
            }
            result.set("questions", questions);
        } else {
            result.set("options", options.path("options"));
        }
        JsonNode preview = inputPreview(tenant, session, action, web);
        if (preview != null) {
            result.set(web ? "inputPreview" : "input_preview", preview);
        }
        if (action.decisionReceiptId() != null) {
            result.put(
                    web ? "decisionReceiptId" : "decision_receipt_id", action.decisionReceiptId());
        }
        return result;
    }

    // 【補足】許可確認の判断材料として、ツールに渡される入力（引数 JSON）の先頭部分を返す。
    // 条件: 状態が requested（未回答）、options の形式 v=3、ツールが PREVIEW_TOOLS に含まれること。
    // 保存済み入力リソース（inputRef が指す）を読み、形式（ツール入力 or 拡張コマンド入力）とセッション ID 等が
    // 期待どおりか厳格に検証する。1 つでも合わなければプレビューなし（null）。
    // 切り詰めは UTF-8 のバイト単位で行い、マルチバイト文字の途中（継続バイト 10xxxxxx）で切らないよう end を戻す。
    // 例: 「あ」(E3 81 82) の 2 バイト目で切れそうなら、その文字の先頭まで戻して文字化けを防ぐ。
    private JsonNode inputPreview(String tenant, String session, Action action, boolean web) {
        JsonNode options = action.options();
        String tool = options.path("toolName").asText();
        if (!"requested".equals(action.state())
                || options.path("v").asLong() != 3
                || !PREVIEW_TOOLS.contains(tool)) {
            return null;
        }
        try {
            JsonNode ref = options.path("inputRef");
            boolean command = options.path("v").asLong() == 3
                    && "managed-extension-command-input".equals(ref.path("kind").asText());
            if ((!command && !"managed-tool-input".equals(ref.path("kind").asText()))
                    || ref.path("schemaVersion").asLong() != 1
                    || ref.path("byteLength").asLong() < 1
                    || ref.path("byteLength").asLong()
                            > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES) {
                return null;
            }
            var resource = resources.readCommittedResource(tenant, session, ref);
            JsonNode wrapper = ToolPublicationContract.readJson(resource.bytes());
            if (wrapper == null || !wrapper.isObject()) {
                return null;
            }
            String text;
            if (command) {
                text = wrapper.toString();
            } else {
                if (wrapper.size() != 3
                        || !session.equals(wrapper.path("harnessSessionId").asText())
                        || !wrapper.path("runtimeSessionId").isTextual()
                        || wrapper.path("runtimeSessionId").asText().isBlank()
                        || !wrapper.path("payloadJson").isTextual()) {
                    return null;
                }
                text = wrapper.path("payloadJson").asText();
                JsonNode payload = ManagedExtensionRecordStore.parse(text);
                if (payload == null
                        || payload.size() != 2
                        || !tool.equals(payload.path("toolName").asText())
                        || !payload.path("input").isObject()) {
                    return null;
                }
            }
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            if (!text.equals(new String(bytes, StandardCharsets.UTF_8))) {
                return null;
            }
            int end = Math.min("exit_plan_mode".equals(tool) ? 64 * 1024 : INPUT_PREVIEW_BYTES, bytes.length);
            while (end < bytes.length && (bytes[end] & 0xc0) == 0x80) {
                end--;
            }
            return json.createObjectNode()
                    .put("text", new String(bytes, 0, end, StandardCharsets.UTF_8))
                    .put("truncated", end < bytes.length)
                    .put(web ? "byteLength" : "byte_length", bytes.length);
        } catch (ManagedAgentException | IllegalArgumentException error) {
            // Stored-input integrity failure, not the normal version 1 path.
            // The preview is still omitted; the reason must remain greppable
            // and must never carry payload or preview text.
            // 通常のバージョン1の経路でなく、保存済み入力の整合性が損なわれた場合である。
            // プレビューは引き続き省略し、理由は検索できる形式に保ち、ペイロードやプレビューのテキストを
            // 一切含めない。
            LOG.warn(
                    "Omitting Managed Action {} input preview, stored input rejected: {}: {}",
                    action.id(),
                    error.getClass().getSimpleName(),
                    error.getMessage());
            return null;
        }
    }

    private static String lower(String value) {
        return value.toLowerCase(Locale.ROOT);
    }
}
