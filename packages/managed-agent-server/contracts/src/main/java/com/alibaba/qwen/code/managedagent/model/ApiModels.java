package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;
import com.fasterxml.jackson.databind.deser.std.StdDeserializer;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: Managed Agent Server の HTTP API で使うリクエスト／レスポンスの型（DTO）を
// まとめて定義したクラス。中身は record（不変のデータクラス）の集まりで、ロジックはほとんど持たない。
// - 命名規則: Public* は公開 API（/v1/agents/...、JSON キーは snake_case。@JsonProperty で個別に指定）、
//   WebShell* は Web Shell 用 API（/api/agent/web-shell/...、キーは Java のフィールド名どおり camelCase）。
// - 主な利用元: server の PublicAgentController / WebShellAgentController などのコントローラーと、
//   control-plane の ManagedAgentService（応答の組み立て）。
// - よく出るアノテーション:
//   @JsonProperty("x"): JSON 上のキー名、@JsonInclude(NON_NULL): null の項目は出力しない、
//   @NotBlank / @Size / @Min / @Max / @Pattern / @Valid: Bean Validation（コントローラーの @Valid で検査され、違反は 400）、
//   @JsonAnySetter で例外を投げる rejectUnknown(): 未知のフィールドを黙って無視せず拒否する（タイプミスや古いクライアントの検出）。
// - record に複数のコンストラクタがあるのは、後から項目が増えた際に既存の呼び出し元を壊さないための
//   互換用（足りない項目に null や既定値を入れて本体のコンストラクタへ委譲する）。
// - 9_007_199_254_740_991 は JavaScript の Number.MAX_SAFE_INTEGER（2^53-1）。Web 側の JS で誤差なく扱える上限。
public final class ApiModels {
    private ApiModels() {
    }

    // The per-block cap is enforced in ManagedAgentService, counted in
    // code points to match the published schema's maxLength; @Size counts
    // UTF-16 units and would disagree on astral-plane text.
    //
    // 日本語
    // ブロックごとの長さ上限は ManagedAgentService で検査し、公開スキーマの maxLength に合わせてコードポイント単位で数える。
    // @Size は UTF-16 単位で数えるため、絵文字などの補助面（astral plane）の文字では結果が食い違ってしまう。
    // 【補足】InputBlock はユーザー入力 1 ブロック。type により使う項目が決まる:
    //   "input_text"/"text" → text、"input_file" → text・name・mime_type、"input_image" → data（Base64）・mime_type。
    // 厳密な形の検査は下の InputBlockDeserializer が行う（2 引数コンストラクタはテキストブロック用の簡易版）。
    @JsonDeserialize(using = InputBlockDeserializer.class)
    public record InputBlock(@NotBlank String type, String text,
            @JsonProperty("mime_type") String mimeType, String data, String name) {
        public InputBlock(String type, String text) {
            this(type, text, null, null, null);
        }
    }

    // 【補足】InputBlock 専用の JSON デシリアライザー（Jackson の StdDeserializer を継承）。
    // type ごとに許すフィールドの集合を決め、過不足なくそのフィールドだけを持ち、全て文字列であることを確認する。
    // 未知の type は許すフィールドが空集合になるので必ず拒否される。
    public static final class InputBlockDeserializer extends StdDeserializer<InputBlock> {
        public InputBlockDeserializer() { super(InputBlock.class); }

        @Override
        public InputBlock deserialize(JsonParser parser, DeserializationContext context) throws IOException {
            JsonNode node = parser.getCodec().readTree(parser);
            String type = node.path("type").asText();
            Set<String> fields = switch (type) {
                case "input_text", "text" -> Set.of("type", "text");
                case "input_file" -> Set.of("type", "text", "name", "mime_type");
                case "input_image" -> Set.of("type", "data", "mime_type");
                default -> Set.of();
            };
            if (!node.isObject() || node.size() != fields.size()) {
                throw context.weirdStringException(type, InputBlock.class, "Unknown input field or invalid input shape");
            }
            for (String field : fields) {
                if (!node.path(field).isTextual()) {
                    throw context.weirdStringException(type, InputBlock.class, "Input fields must be strings");
                }
            }
            return new InputBlock(type, node.path("text").textValue(), node.path("mime_type").textValue(),
                    node.path("data").textValue(), node.path("name").textValue());
        }
    }

    // 【補足】公開 API のセッション作成要求。agent_id / agent_revision で使うエージェント定義（とその版）を、
    // input で最初の入力を、workspace で作業場所（WorkspaceSelection.parse で解析）を、skills / extensionPins で
    // 追加のスキル・拡張機能を、worktree でセッション専用 worktree の作成を、model_config でモデル接続設定
    // （SessionModelConfig.parse で解析）を、tool_profile でツールプロファイル（WorkspaceToolProfiles）を指定する。
    public record CreateSessionRequest(
            @JsonProperty("agent_id") @NotBlank @Size(max = 128)
                    String agentId,
            @JsonProperty("agent_revision") @Size(max = 128)
                    String agentRevision,
            @Size(max = 100) List<@Valid InputBlock> input,
            Map<String, Object> metadata,
            Boolean stream,
            JsonNode workspace,
            @Size(max = 256) List<@NotNull Map<String, Object>> skills,
            @Size(max = 32) List<@NotNull @Valid Pin> extensionPins, JsonNode worktree,
            @JsonProperty("model_config") JsonNode modelConfig,
            @JsonProperty("memory_store_id") @Size(min = 1, max = 128) String memoryStoreId,
            @JsonProperty("tool_profile") @Size(max = 128) String toolProfile) {
    }

    // 【補足】セッションへのイベント送信（新しいユーザー入力の投入など）。turn_id は対象のターン（取り消し等で使う）。
    public record SessionEventRequest(@NotBlank String type,
            @Size(max = 100) List<@Valid InputBlock> input,
            @JsonProperty("turn_id") String turnId) {
    }

    public record UpdateSessionRequest(
            // Single policy owner: ManagedAgentService.validRenameTitle
            // (256 + control-characters + non-blank), so the rename route
            // answers the specific invalid_title code instead of bean
            // validation's generic envelope.
            //
            // 日本語
            // 検証の担当は ManagedAgentService.validRenameTitle の 1 か所だけ（256 文字以内・制御文字なし・空白のみでない）。
            // そのため名前変更のルートは、Bean Validation の汎用エラーではなく、具体的な invalid_title コードで応答できる。
            String title) {
    }

    // 【補足】コマンド（ターン送信など）の受け付け結果。replayed=true は同じ冪等キーの既存結果を返したこと。
    // admission_stage / delivery_state は、受け付けが Java 側の永続化まで進んだか、Harness まで届いたかなどの段階。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record CommandAdmission(
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("turn_id") String turnId,
            String status,
            boolean replayed,
            @JsonProperty("operation_id") String operationId,
            @JsonProperty("admission_stage") String admissionStage,
            @JsonProperty("delivery_state") String deliveryState) {
        public CommandAdmission(String sessionId, String turnId,
                String status, boolean replayed) {
            this(sessionId, turnId, status, replayed, null, null, null);
        }
    }

    // 【補足】ターン（ユーザー入力 1 回とそれに対するエージェントの応答処理）1 件の公開表現。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicTurn(@JsonProperty("id") String turnId,
            @JsonProperty("object") String object,
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("input_item_id") String inputItemId,
            String status,
            @JsonProperty("created_at") long createdAt,
            @JsonProperty("completed_at") Long completedAt,
            @JsonProperty("error_code") String errorCode) {
    }

    public record PublicWorkspace(
            @JsonProperty("workspace_id") String workspaceId,
            @JsonProperty("cwd_relative") String cwdRelative,
            @JsonProperty("context_revision") long contextRevision,
            String state) {
    }

    public record WebShellWorkspace(String workspaceId, String cwdRelative,
            long contextRevision, String state) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicSessionWorktree(String id, @JsonProperty("session_id") String sessionId,
            @JsonProperty("workspace_id") String workspaceId, String state, String branch,
            @JsonProperty("base_commit") String baseCommit, @JsonProperty("cwd_relative") String cwdRelative,
            @JsonProperty("operation_id") String operationId, long revision,
            @JsonProperty("error_code") String errorCode) {
    }

    // 【補足】このセッションで使える機能のフラグ一覧（UI がボタンの表示・非表示を決めるのに使う）。
    // 例: tasks（タスク一覧）、actions（承認要求）、session_close など各ライフサイクル操作、btw / recap（サイドクエリ）。
    // Boolean（ラッパー型）の項目は null なら JSON に出さない（古いクライアントへの互換のため）。
    public record SessionCapabilities(
            boolean items,
            boolean snapshots,
            boolean artifacts,
            boolean resync,
            @JsonProperty("session_lifecycle") boolean sessionLifecycle,
            boolean tasks,
            boolean actions,
            @JsonProperty("session_close") boolean sessionClose,
            @JsonProperty("session_archive") boolean sessionArchive,
            @JsonProperty("session_unarchive") boolean sessionUnarchive,
            @JsonProperty("session_delete") boolean sessionDelete,
            @JsonInclude(JsonInclude.Include.NON_NULL) @JsonProperty("foreground_shell") Boolean foregroundShell,
            @JsonProperty("context_compression") boolean contextCompression,
            @JsonInclude(JsonInclude.Include.NON_NULL) @JsonProperty("child_agents") Boolean childAgents,
            boolean btw, boolean recap) {
    }

    public record WebShellSessionCapabilities(boolean tasks, boolean artifacts, boolean actions,
            boolean workspaceTurns, boolean sessionClose, boolean sessionArchive,
            boolean sessionUnarchive, boolean sessionDelete, boolean cwdChange,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean foregroundShell,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean modelChange,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean approvalModeChange,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean inputAttachments,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean rename, boolean contextCompression,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean childAgents, boolean btw, boolean recap,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean terminal,
            boolean clientFiles) {
        @JsonProperty("diagnostics")
        public boolean diagnostics() {
            return tasks;
        }
    }

    // 【補足】セッション 1 件の公開表現。last_event_id は最新イベントの sequence、replay_floor_sequence はこれより前の
    // イベントを個別に再生できない境界、snapshot_through_sequence はメッセージのスナップショットが反映済みの位置。
    // record は不変なので、withRecovery() / withWorktree() は一部の項目だけ差し替えた新しいインスタンスを返す
    // （Java の record には Kotlin の copy() のような仕組みが無いため手書きしている）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicSession(String id, String object,
            @JsonProperty("agent_id") String agentId,
            @JsonProperty("agent_revision") String agentRevision,
            @JsonProperty("agent_digest") String agentDefinitionDigest,
            String status,
            @JsonProperty("created_at") long createdAt,
            @JsonProperty("updated_at") long updatedAt,
            Map<String, Object> metadata,
            @JsonProperty("active_turn") PublicTurn activeTurn,
            @JsonProperty("last_event_id") long lastEventId,
            @JsonProperty("replay_floor_sequence") long replayFloorSequence,
            @JsonProperty("snapshot_through_sequence")
                    long snapshotThroughSequence,
            SessionCapabilities capabilities,
            @JsonProperty("workspace") PublicWorkspace workspace,
            @JsonProperty("compaction_revision") Long compactionRevision,
            @JsonProperty("context_compression_operation_id") String contextCompressionOperationId,
            SessionRecovery recovery,
            PublicSessionWorktree worktree,
            @JsonProperty("memory_store_id") String memoryStoreId,
            @JsonProperty("owner_only") Boolean ownerOnly) {
        public PublicSession withRecovery(SessionRecovery value) {
            return new PublicSession(id, object, agentId, agentRevision,
                    agentDefinitionDigest, status, createdAt, updatedAt,
                    metadata, activeTurn, lastEventId, replayFloorSequence,
                    snapshotThroughSequence, capabilities, workspace,
                    compactionRevision, contextCompressionOperationId, value, worktree, memoryStoreId, ownerOnly);
        }

        public PublicSession withWorktree(SessionWorktreeStore.Descriptor value) {
            return new PublicSession(id, object, agentId, agentRevision,
                    agentDefinitionDigest, status, createdAt, updatedAt,
                    metadata, activeTurn, lastEventId, replayFloorSequence,
                    snapshotThroughSequence, capabilities, workspace,
                    compactionRevision, contextCompressionOperationId, recovery,
                    value == null ? null : new PublicSessionWorktree(value.id(), value.sessionId(), value.workspaceId(),
                            value.state(), value.branch(), value.baseCommit(), value.cwdRelative(), value.operationId(),
                            value.revision(), value.errorCode()), memoryStoreId, ownerOnly);
        }
    }

    // 【補足】セッション復旧ビュー（SessionRecoveryService が判定）。state は ready / recovering / operator_required、
    // reasonCode はその理由、actions は UI に出せる操作（再確認・取り消し・新しいセッションで続ける）、
    // nextRecheckAt は次に再確認すべき時刻。
    public record SessionRecoveryActions(boolean recheck, boolean cancel,
            boolean continueInNewSession) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SessionRecovery(String state, String reasonCode,
            String turnId, boolean nextTurnAllowed,
            SessionRecoveryActions actions, Long nextRecheckAt) {
    }

    public record RecoveryRecheckRequest(@NotBlank @Size(max = 128)
            String turnId) {
    }

    public record WebShellRecoveryRecheckRequest(
            @NotBlank @Size(max = 128) String sessionId,
            @NotBlank @Size(max = 128) String turnId) {
    }

    // 【補足】非同期操作（承認応答・タスク取り消しなど）の状態。receipt_id は確定時の受領 ID、
    // action_resolution は承認要求がどう解決されたか、failure_code は失敗時のコード。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicCommandOperation(
            String id,
            @JsonProperty("session_id") String sessionId,
            String type,
            String status,
            @JsonProperty("admission_stage") String admissionStage,
            @JsonProperty("delivery_state") String deliveryState,
            @JsonProperty("receipt_id") String receiptId,
            boolean replayed,
            @JsonProperty("action_resolution") JsonNode actionResolution,
            @JsonProperty("failure_code") String failureCode,
            @JsonProperty("task_id") String taskId) {
        public PublicCommandOperation(String id, String sessionId,
                String type, String status, String admissionStage,
                String deliveryState, String receiptId, boolean replayed,
                JsonNode actionResolution, String failureCode) {
            this(id, sessionId, type, status, admissionStage, deliveryState,
                    receiptId, replayed, actionResolution, failureCode, null);
        }
    }

    // 【補足】公開 API の汎用一覧レスポンス（ジェネリクス T で要素型を指定する）。カーソル方式のページング。
    public record PublicList<T>(String object, List<T> data,
            @JsonProperty("has_more") boolean hasMore,
            @JsonProperty("next_cursor") String nextCursor) {
    }

    // 【補足】セッションのイベントストリームの 1 イベント（SSE などで配信される）。sequence は通し番号、
    // item_id / content_part_id は会話項目とその部分（ストリーミング中のテキスト断片など）、terminal はターン終端か。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicEvent(
            @JsonProperty("schema_version") int schemaVersion,
            @JsonProperty("projection_version") int projectionVersion,
            @JsonProperty("sequence") long sequence,
            @JsonProperty("event_id") String eventId,
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("turn_id") String turnId,
            @JsonProperty("item_id") String itemId,
            @JsonProperty("content_part_id") String contentPartId,
            String type,
            @JsonProperty("created_at") long createdAt,
            Map<String, Object> data,
            boolean terminal) {
    }

    // 【補足】クライアントが要求した位置のイベントがもう再生できない（再生下限より古い）ときに返す「再同期が必要」通知。
    // クライアントはスナップショット（メッセージ一覧）を読み直してから、その続きのイベントを購読し直す。
    public record SessionResyncRequired(String type,
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("replay_floor_sequence") long replayFloorSequence,
            @JsonProperty("snapshot_through_sequence")
                    long snapshotThroughSequence,
            String action) {
    }

    public record PublicContentPart(@JsonProperty("part_id") String partId,
            String type, String text,
            @JsonProperty("first_sequence") long firstSequence,
            @JsonProperty("last_sequence") long lastSequence) {
    }

    // 【補足】会話項目（メッセージやツール呼び出し）1 件。content は本文の部分の並び、first/last_sequence は
    // この項目を構成するイベントの範囲。PublicContentPart はその部分 1 つ。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicItem(String id, String object,
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("turn_id") String turnId, String type, String role,
            long revision, String status, List<PublicContentPart> content,
            Map<String, Object> attributes,
            @JsonProperty("first_sequence") long firstSequence,
            @JsonProperty("last_sequence") long lastSequence,
            @JsonProperty("created_at") long createdAt,
            @JsonProperty("updated_at") long updatedAt) {
    }

    public record PublicItemList(String object, List<PublicItem> data,
            @JsonProperty("has_more") boolean hasMore,
            @JsonProperty("next_cursor") String nextCursor,
            @JsonProperty("snapshot_through_sequence")
                    long snapshotThroughSequence) {
    }

    public record WebShellListRequest(String cursor, Integer limit, String archiveState,
            String titleQuery) {
        public WebShellListRequest(String cursor, Integer limit, String archiveState) {
            this(cursor, limit, archiveState, null);
        }
    }

    public record WebShellSessionRequest(@NotBlank String sessionId) {
    }

    public record WebShellTerminalTicketRequest(
            @NotBlank @Pattern(regexp = "[A-Za-z0-9._-]{1,256}") String sessionId,
            @NotBlank @Pattern(regexp = "[A-Za-z0-9._-]{1,256}") String terminalId) {
    }

    public record WebShellTerminalTicket(String ticket, long expiresInSeconds) {
    }

    public record WebShellActivityQueryRequest(@NotBlank String sessionId, @NotBlank String kind,
            String cursor, Integer limit) { }

    // 【補足】MCP サーバー管理。ManagedMcpServerPin は MCP サーバー定義の特定の版（serverRevision と定義の
    // SHA-256 ダイジェスト）、ManagedMcpManagementCommand はその追加・削除などの操作。expectedRevision は楽観的排他制御用。
    public record ManagedMcpServerPin(@NotBlank @Pattern(regexp = "[A-Za-z0-9._:-]{1,128}") String serverId,
            @Min(1) @Max(9_007_199_254_740_991L) long serverRevision,
            @NotBlank @Pattern(regexp = "[a-f0-9]{64}") String definitionDigest) { }

    public record ManagedMcpManagementCommand(@NotBlank String action,
            @NotBlank @Pattern(regexp = "[A-Za-z0-9._:-]{1,128}") String serverId,
            @NotNull @Min(0) @Max(9_007_199_254_740_990L) Long expectedRevision,
            @Valid ManagedMcpServerPin server) { }

    public record WebShellMcpManagementQuery(@NotBlank @Size(max = 128) String sessionId,
            @Size(max = 128) String requestId) { }

    public record WebShellMcpManagementSubmit(@NotBlank @Size(max = 128) String sessionId,
            @Size(max = 128) String requestId, @NotNull String idempotencyKey,
            @NotBlank String action, @NotBlank @Pattern(regexp = "[A-Za-z0-9._:-]{1,128}") String serverId,
            @NotNull @Min(0) @Max(9_007_199_254_740_990L) Long expectedRevision,
            @Valid ManagedMcpServerPin server) { }

    public record WebShellMcpManagementOperationQuery(@NotBlank @Size(max = 128) String sessionId,
            @NotBlank String operationId, @Size(max = 128) String requestId) { }

    public record WebShellRenameRequest(@Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String sessionId,
            @NotNull String idempotencyKey, String title) {
    }

    public record WebShellRenameResult(String sessionId, String title, boolean replayed) {
    }

    public record WebShellSkill(String name, String description) { }

    public record WebShellSessionSkills(List<WebShellSkill> skills) { }

    public record WebShellTranscriptRequest(@NotBlank String sessionId,
            @Size(max = 4096) String cursor, @Min(1) @Max(100) Integer limit) {
    }

    public record WebShellStreamRequest(@NotBlank String sessionId,
            Long afterSequence) {
    }

    // 【補足】Web Shell のセッション作成要求。公開 API の CreateSessionRequest とほぼ同じ内容に加え、title、
    // approvalMode（承認モード）、planMode（計画モード）、modelId（選択モデル）などを持つ。requestId は追跡用。
    // 下の補助コンストラクタは後から増えた項目（memoryStoreId, toolProfile など）を省略して呼べる互換用。
    public record WebShellCreateRequest(@Size(max = 128) String requestId,
            @NotBlank String idempotencyKey,
            @NotBlank @Size(max = 128) String agentId,
            String title,
            @Size(max = 100) List<@Valid InputBlock> input,
            Map<String, Object> metadata,
            JsonNode workspace, String approvalMode, Boolean planMode, String modelId,
            @Size(max = 256) List<@NotNull Map<String, Object>> skills,
            @Size(max = 32) List<@NotNull @Valid Pin> extensionPins, JsonNode worktree, JsonNode modelConfig,
            @Size(min = 1, max = 128) String memoryStoreId,
            @Size(max = 128) String toolProfile) {
        public WebShellCreateRequest(String requestId, String idempotencyKey, String agentId, String title,
                List<InputBlock> input, Map<String, Object> metadata, JsonNode workspace, String approvalMode,
                Boolean planMode, String modelId, List<Map<String, Object>> skills, List<Pin> extensionPins,
                JsonNode worktree, JsonNode modelConfig) {
            this(requestId, idempotencyKey, agentId, title, input, metadata, workspace, approvalMode,
                    planMode, modelId, skills, extensionPins, worktree, modelConfig, null, null);
        }
        public WebShellCreateRequest(String requestId, String idempotencyKey, String agentId, String title,
                List<InputBlock> input, Map<String, Object> metadata, JsonNode workspace, String approvalMode,
                Boolean planMode, String modelId, List<Map<String, Object>> skills, List<Pin> extensionPins, JsonNode worktree) {
            this(requestId, idempotencyKey, agentId, title, input, metadata, workspace, approvalMode,
                    planMode, modelId, skills, extensionPins, worktree, null);
        }
        public WebShellCreateRequest(String requestId, String idempotencyKey, String agentId, String title,
                List<InputBlock> input, Map<String, Object> metadata, JsonNode workspace, String approvalMode,
                Boolean planMode, String modelId, List<Map<String, Object>> skills, List<Pin> extensionPins) {
            this(requestId, idempotencyKey, agentId, title, input, metadata, workspace, approvalMode,
                    planMode, modelId, skills, extensionPins, null);
        }
        public WebShellCreateRequest(String requestId, String idempotencyKey, String agentId, String title,
                List<InputBlock> input, Map<String, Object> metadata, JsonNode workspace, String approvalMode,
                Boolean planMode, String modelId, List<Map<String, Object>> skills) {
            this(requestId, idempotencyKey, agentId, title, input, metadata, workspace, approvalMode, planMode, modelId, skills, null);
        }
    }

    public record WebShellSessionOptionsRequest(@NotBlank @Size(max = 128) String agentId) {
    }

    // 【補足】セッション作成画面に出す選択肢（既定の承認モード、選べる承認モード、計画モード・添付・スキル・モデル選択の可否）。
    public record WebShellSessionOptions(String approvalMode, List<String> availableApprovalModes,
            boolean planModeSupported, boolean inputAttachments, boolean skillsSupported,
            boolean modelSelectionSupported) {
        public WebShellSessionOptions(String approvalMode, List<String> availableApprovalModes,
                boolean planModeSupported, boolean inputAttachments, boolean skillsSupported) {
            this(approvalMode, availableApprovalModes, planModeSupported, inputAttachments, skillsSupported, false);
        }
        public WebShellSessionOptions(String approvalMode, List<String> availableApprovalModes,
                boolean planModeSupported, boolean inputAttachments) {
            this(approvalMode, availableApprovalModes, planModeSupported, inputAttachments, false);
        }
        public WebShellSessionOptions(String approvalMode, List<String> availableApprovalModes) {
            this(approvalMode, availableApprovalModes, false, false);
        }
    }

    // 【補足】承認モード関連。mode は承認モード、revision は変更のたびに増える版（楽観的排他制御用）、planMode は計画モード
    // （実行前に計画を立てるモード）、permissionRules はツールごとの許可・拒否ルール（例: {"allow": [...], "ask": [...], "deny": [...]}）。
    public record WebShellApprovalSelection(String mode, long revision, boolean planMode,
            @JsonInclude(JsonInclude.Include.NON_NULL) Map<String, List<String>> permissionRules) {
        public WebShellApprovalSelection(String mode, long revision, boolean planMode) {
            this(mode, revision, planMode, null);
        }
        public WebShellApprovalSelection(String mode, long revision) {
            this(mode, revision, false);
        }
    }

    public record WebShellSessionApproval(String approvalMode, long approvalRevision,
            List<String> availableApprovalModes, boolean supported, boolean planMode, boolean planModeSupported,
            boolean liveSupported, boolean permissionRulesSupported,
            @JsonInclude(JsonInclude.Include.NON_NULL) Map<String, List<String>> permissionRules) {}

    public record WebShellSessionApprovalRequest(@NotBlank @Size(max = 128) String sessionId) {}

    public record WebShellChangeApprovalRequest(@Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String sessionId,
            @NotBlank @Size(max = 128) String idempotencyKey,
            @NotBlank String approvalMode,
            @NotNull @Min(0) @Max(9_007_199_254_740_991L) Long expectedRevision, Boolean planMode,
            Map<String, Object> permissionRules) {}

    public record WebShellApprovalChangeResult(String sessionId, String approvalMode,
            long approvalRevision, boolean replayed, boolean planMode,
            @JsonInclude(JsonInclude.Include.NON_NULL) Map<String, List<String>> permissionRules) {
        public WebShellApprovalChangeResult(String sessionId, String approvalMode, long approvalRevision, boolean replayed, boolean planMode) {
            this(sessionId, approvalMode, approvalRevision, replayed, planMode, null);
        }
        public WebShellApprovalChangeResult(String sessionId, String approvalMode, long approvalRevision, boolean replayed) {
            this(sessionId, approvalMode, approvalRevision, replayed, false);
        }
    }

    // 【補足】モデル選択関連（選べるモデルの一覧、現在の選択とその版、変更要求と結果）。
    public record WebShellModelOption(String modelId, String label) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellModelSelection(String modelId, long revision) {}

    public record WebShellSessionModelsRequest(@NotBlank @Size(max = 128) String sessionId) {}

    public record WebShellSessionModels(List<WebShellModelOption> models,
            WebShellModelSelection modelSelection, boolean supported) {}

    public record WebShellChangeModelRequest(@Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String sessionId,
            @NotBlank @Size(max = 128) String idempotencyKey,
            @NotBlank @Size(max = 128) String modelId,
            @NotNull @Min(0) @Max(9_007_199_254_740_991L) Long expectedRevision) {}

    public record WebShellModelChangeResult(String sessionId,
            WebShellModelSelection modelSelection, boolean replayed) {}

    // 【補足】ターンの送信と取り消し。idempotencyKey により、通信エラーで再送しても二重に送信されない。
    public record WebShellSubmitRequest(@Size(max = 128) String requestId,
            @NotBlank String idempotencyKey, @NotBlank String sessionId,
            @Size(max = 100) List<@Valid InputBlock> input,
            Map<String, Object> metadata) {
    }

    public record WebShellCancelRequest(@Size(max = 128) String requestId,
            @NotBlank String idempotencyKey, @NotBlank String sessionId,
            @NotBlank String turnId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellAdmission(String sessionId, String turnId,
            String status, boolean replayed, String operationId,
            String admissionStage, String deliveryState) {
    }

    public record WebShellLifecycleRequest(@NotBlank String sessionId,
            @NotBlank @Size(max = 128) String idempotencyKey,
            @Size(max = 128) String requestId) {
    }

    // 【補足】コンテキスト圧縮（会話履歴を要約してコンテキストウィンドウの使用量を減らす操作）の要求と結果。
    // expected_compaction_revision は現在の圧縮リビジョンで、他の圧縮と競合したら拒否する（楽観的排他制御）。
    public record CompressSessionRequest(
            @NotNull @JsonProperty("expected_compaction_revision") Long expectedCompactionRevision) {
    }

    public record WebShellContextCompressionRequest(@Size(max = 128) String requestId,
            @NotBlank @Size(max = 128) String sessionId,
            @NotBlank @Size(max = 128) String idempotencyKey,
            @NotNull Long expectedCompactionRevision) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicContextCompressionOperation(String id,
            @JsonProperty("session_id") String sessionId, String type, String status,
            @JsonProperty("expected_compaction_revision") long expectedCompactionRevision,
            @JsonProperty("compaction_revision") Long compactionRevision,
            String outcome, @JsonProperty("failure_code") String failureCode, boolean replayed) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellContextCompressionOperation(String operationId,
            String sessionId, String type, String status, long expectedCompactionRevision,
            Long compactionRevision, String outcome, String failureCode, boolean replayed) {
    }

    // 【補足】作業ディレクトリ（cwd）変更操作の状態。expected_context_revision は変更前のコンテキストの版、
    // result_context_revision は変更後の版。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicCwdOperation(
            String id,
            @JsonProperty("session_id") String sessionId,
            String type,
            String status,
            @JsonProperty("expected_context_revision")
                    long expectedContextRevision,
            @JsonProperty("target_cwd_relative") String targetCwdRelative,
            @JsonProperty("result_context_revision")
                    Long resultContextRevision,
            @JsonProperty("failure_code") String failureCode,
            boolean replayed) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellCwdOperation(
            String operationId,
            String sessionId,
            String type,
            String status,
            long expectedContextRevision,
            String targetCwdRelative,
            Long resultContextRevision,
            String failureCode,
            boolean replayed) {
    }

    public record WebShellOperationRequest(@NotBlank String sessionId,
            @NotBlank @Size(max = 64) String operationId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellCommandOperation(
            String operationId,
            String sessionId,
            String type,
            String status,
            String admissionStage,
            String deliveryState,
            String receiptId,
            boolean replayed,
            JsonNode actionResolution,
            String failureCode,
            String taskId) {
        public WebShellCommandOperation(String operationId, String sessionId,
                String type, String status, String admissionStage,
                String deliveryState, String receiptId, boolean replayed,
                JsonNode actionResolution, String failureCode) {
            this(operationId, sessionId, type, status, admissionStage,
                    deliveryState, receiptId, replayed, actionResolution,
                    failureCode, null);
        }

        public WebShellCommandOperation(
                String operationId,
                String sessionId,
                String type,
                String status,
                String admissionStage,
                String deliveryState,
                String receiptId,
                boolean replayed) {
            this(
                    operationId,
                    sessionId,
                    type,
                    status,
                    admissionStage,
                    deliveryState,
                    receiptId,
                    replayed,
                    null,
                    null);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellTurn(String turnId, String sessionId,
            String status, long submittedAt, Long completedAt,
            String errorCode) {
    }

    // 【補足】モデルのコンテキスト使用状況（直近の入力トークン数とコンテキストウィンドウのサイズ）。UI の使用率表示用。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellModelContext(String modelId, Long inputTokens,
            Long contextWindowSize, long observedAt) {
    }

    // 【補足】Web Shell 向けのセッション 1 件。PublicSession の情報に加え、承認モード・モデル選択・計画モード・
    // 進行中のライフサイクル操作など、画面表示に必要な情報をまとめて持つ。項目が多いため補助コンストラクタが多数ある。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellSession(String sessionId, String title,
            String agentId, String status, long createdAt, long updatedAt,
            WebShellTurn activeTurn, Object environment, long lastSequence,
            WebShellWorkspace workspace,
            WebShellSessionCapabilities capabilities, String approvalMode,
            WebShellModelContext modelContext, WebShellModelSelection modelSelection,
            Long approvalRevision, String initialApprovalMode, boolean planMode, boolean planModeSupported,
            Long compactionRevision, String contextCompressionOperationId,
            WebShellLifecycleOperation lifecycleOperation, SessionRecovery recovery,
            SessionWorktreeStore.Descriptor worktree) {
        public WebShellSession(String sessionId, String title, String agentId, String status,
                long createdAt, long updatedAt, WebShellTurn activeTurn, Object environment,
                long lastSequence, WebShellWorkspace workspace, WebShellSessionCapabilities capabilities,
                String approvalMode, WebShellModelContext modelContext, WebShellModelSelection modelSelection,
                Long approvalRevision, String initialApprovalMode, boolean planMode, boolean planModeSupported,
                Long compactionRevision, String contextCompressionOperationId,
                WebShellLifecycleOperation lifecycleOperation, SessionRecovery recovery) {
            this(sessionId, title, agentId, status, createdAt, updatedAt, activeTurn, environment, lastSequence,
                    workspace, capabilities, approvalMode, modelContext, modelSelection, approvalRevision,
                    initialApprovalMode, planMode, planModeSupported, compactionRevision,
                    contextCompressionOperationId, lifecycleOperation, recovery, null);
        }
        public WebShellSession(String sessionId, String title, String agentId, String status,
                long createdAt, long updatedAt, WebShellTurn activeTurn, Object environment,
                long lastSequence, WebShellWorkspace workspace, WebShellSessionCapabilities capabilities,
                String approvalMode, WebShellModelContext modelContext, WebShellModelSelection modelSelection,
                Long approvalRevision, String initialApprovalMode, boolean planMode, boolean planModeSupported) {
            this(sessionId, title, agentId, status, createdAt, updatedAt, activeTurn, environment, lastSequence,
                    workspace, capabilities, approvalMode, modelContext, modelSelection, approvalRevision,
                    initialApprovalMode, planMode, planModeSupported, 0L, null, null, null);
        }

        public WebShellSession(String sessionId, String title, String agentId,
                String status, long createdAt, long updatedAt,
                WebShellTurn activeTurn, Object environment, long lastSequence,
                WebShellWorkspace workspace, WebShellSessionCapabilities capabilities,
                String approvalMode, WebShellModelContext modelContext,
                WebShellModelSelection modelSelection, Long approvalRevision,
                String initialApprovalMode, boolean planMode, boolean planModeSupported,
                Long compactionRevision, String contextCompressionOperationId) {
            this(sessionId, title, agentId, status, createdAt, updatedAt,
                    activeTurn, environment, lastSequence, workspace, capabilities,
                    approvalMode, modelContext, modelSelection, approvalRevision,
                    initialApprovalMode, planMode, planModeSupported, compactionRevision,
                    contextCompressionOperationId, null, null);
        }

        public WebShellSession(String sessionId, String title, String agentId,
                String status, long createdAt, long updatedAt,
                WebShellTurn activeTurn, Object environment, long lastSequence,
                WebShellWorkspace workspace, WebShellSessionCapabilities capabilities,
                String approvalMode, WebShellModelContext modelContext,
                WebShellModelSelection modelSelection, Long approvalRevision,
                String initialApprovalMode, boolean planMode, boolean planModeSupported,
                Long compactionRevision, String contextCompressionOperationId,
                WebShellLifecycleOperation lifecycleOperation) {
            this(sessionId, title, agentId, status, createdAt, updatedAt,
                    activeTurn, environment, lastSequence, workspace, capabilities,
                    approvalMode, modelContext, modelSelection, approvalRevision,
                    initialApprovalMode, planMode, planModeSupported, compactionRevision,
                    contextCompressionOperationId, lifecycleOperation, null);
        }

        public WebShellSession withRecovery(SessionRecovery value) {
            return new WebShellSession(sessionId, title, agentId, status,
                    createdAt, updatedAt, activeTurn, environment, lastSequence,
                    workspace, capabilities, approvalMode, modelContext,
                    modelSelection, approvalRevision, initialApprovalMode,
                    planMode, planModeSupported, compactionRevision, contextCompressionOperationId,
                    lifecycleOperation, value, worktree);
        }

        public WebShellSession withWorktree(SessionWorktreeStore.Descriptor value) {
            return new WebShellSession(sessionId, title, agentId, status,
                    createdAt, updatedAt, activeTurn, environment, lastSequence,
                    workspace, capabilities, approvalMode, modelContext,
                    modelSelection, approvalRevision, initialApprovalMode,
                    planMode, planModeSupported, compactionRevision, contextCompressionOperationId,
                    lifecycleOperation, recovery, value);
        }
    }

    /**
     * H6b: the definition fields a create or revise request carries. The
     * gate is a JsonNode so an explicit null — which clears a committed
     * gate — stays distinct from an absent field, which keeps it.
     *
     * 日本語
     * H6b。作成または改訂の要求に含める定義フィールド。gate を JsonNode にして、
     * 確定済みゲートを解除する明示的な null と、維持するためのフィールド省略を区別する。
     */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record AutomationDefinitionRequest(
            @JsonProperty("session_id") String sessionId, String goal,
            String cron, String timezone, String prompt,
            @JsonProperty("session_mode") String sessionMode, String overlap,
            @JsonProperty("catch_up") String catchUp,
            @JsonProperty("catch_up_limit") Long catchUpLimit,
            Boolean enabled, JsonNode gate) {
        public AutomationDefinitionRequest(String sessionId, String goal,
                String cron, String timezone, String prompt,
                String sessionMode, String overlap, String catchUp,
                Long catchUpLimit, Boolean enabled) {
            this(sessionId, goal, cron, timezone, prompt, sessionMode,
                    overlap, catchUp, catchUpLimit, enabled, null);
        }
    }

    /** The recent outcomes of a definition's gate probe. （定義に設定したゲートの直近のプローブ結果。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicAutomationGateStatus(
            @JsonProperty("last_outcome") String lastOutcome,
            @JsonProperty("last_at") long lastAt,
            @JsonProperty("quiet_since_delivery") int quietSinceDelivery,
            @JsonProperty("consecutive_failures") int consecutiveFailures,
            @JsonProperty("last_error") String lastError) {
    }

    /** H6b: one automation definition at its current revision. （H6b。現在のリビジョンにおける自動化定義 1 件。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicAutomation(String id, String object,
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("definition_revision") long definitionRevision,
            String digest, String goal, String cron, String timezone,
            @JsonProperty("session_mode") String sessionMode, String overlap,
            @JsonProperty("catch_up") String catchUp,
            @JsonProperty("catch_up_limit") Long catchUpLimit,
            boolean enabled, String state,
            @JsonProperty("created_at") long createdAt,
            @JsonProperty("updated_at") long updatedAt, String gate,
            @JsonProperty("gate_status") PublicAutomationGateStatus gateStatus) {
    }

    /** H5c: one route binding of a channel connection (PublicChannelRoute). （H5c。チャネル接続のルートの紐付け 1 件（PublicChannelRoute）。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicChannelRoute(
            @JsonProperty("platform_event_id") String platformEventId,
            @JsonProperty("account_generation") long accountGeneration,
            @JsonProperty("semantic_revision") long semanticRevision,
            @JsonProperty("sender_id") String senderId,
            @JsonProperty("chat_id") String chatId,
            @JsonProperty("thread_id") String threadId,
            @JsonProperty("session_id") String sessionId,
            String state,
            @JsonProperty("input_id") String inputId,
            @JsonProperty("staged_attachment_refs")
                    List<String> stagedAttachmentRefs,
            @JsonProperty("created_at") long createdAt) {
    }

    /** H5c: one channel connection with its newest route bindings. （H5c。チャネル接続 1 件とその最新のルートの紐付け。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicChannel(String id, String object, String platform,
            @JsonProperty("account_generation") long accountGeneration,
            String state, List<PublicChannelRoute> routes,
            @JsonProperty("created_at") long createdAt) {
    }

    /** H5c: one outbound delivery of a channel. （H5c。チャネルの外向き配送 1 件。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicChannelDelivery(String id, String object,
            @JsonProperty("channel_id") String channelId,
            @JsonProperty("segment_id") String segmentId,
            int ordinal, String state,
            @JsonProperty("provider_receipt") String providerReceipt,
            List<PublicChannelDeliverySegment> segments,
            @JsonProperty("created_at") long createdAt,
            @JsonProperty("updated_at") long updatedAt) {
    }

    /** H5: one segment of a channel delivery with its write-once receipt. （H5。チャネル配送のセグメント 1 件と、一度だけ書き込める受領記録。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicChannelDeliverySegment(
            @JsonProperty("segment_id") String segmentId,
            int ordinal,
            @JsonProperty("provider_receipt") String providerReceipt) {
    }

    /** H6b: one occurrence decision of an automation, with its run's state. （H6b。自動化の実行予定 1 回分についての判断と、その run の状態。） */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicAutomationRun(String id, String object,
            @JsonProperty("automation_id") String automationId,
            @JsonProperty("session_id") String sessionId,
            @JsonProperty("occurrence_key") String occurrenceKey, String slot,
            String trigger, String outcome, String reason,
            @JsonProperty("definition_revision") long definitionRevision,
            String state, @JsonProperty("created_at") long createdAt,
            @JsonProperty("updated_at") long updatedAt) {
    }

    // 【補足】タスク（バックグラウンドのシェルや子エージェントなど）1 件。state はタスクの状態、runtime_state は実行環境側の
    // 状態、output_cursor は出力イベントを読むためのカーソル、action_capabilities は可能な操作（取り消しなど）、
    // child_session_id は子エージェントの場合の子セッション。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicTask(String id, String object,
            @JsonProperty("session_id") String sessionId, String kind,
            String state,
            @JsonProperty("definition_revision") Long definitionRevision,
            @JsonProperty("runtime_state") String runtimeState,
            @JsonProperty("created_at") long createdAt,
            @JsonProperty("started_at") Long startedAt,
            @JsonProperty("settled_at") Long settledAt,
            @JsonProperty("output_cursor") String outputCursor,
            @JsonProperty("artifact_refs") List<String> artifactRefs,
            @JsonProperty("action_capabilities")
                    List<String> actionCapabilities,
            @JsonProperty("child_session_id") String childSessionId,
            @JsonProperty("stop_requested") Boolean stopRequested,
            @JsonProperty("approval_mode") String approvalMode) {
        public PublicTask(String id, String object, String sessionId, String kind,
                String state, Long definitionRevision, String runtimeState, long createdAt,
                Long startedAt, Long settledAt, String outputCursor, List<String> artifactRefs,
                List<String> actionCapabilities, String childSessionId) {
            this(id, object, sessionId, kind, state, definitionRevision, runtimeState, createdAt,
                    startedAt, settledAt, outputCursor, artifactRefs, actionCapabilities, childSessionId, null, null);
        }
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellTask(String taskId, String sessionId, String kind,
            String state, Long definitionRevision, String runtimeState,
            long createdAt, Long startedAt, Long settledAt,
            String outputCursor,
            List<String> artifactRefs, List<String> actionCapabilities,
            String childSessionId, Boolean stopRequested, String approvalMode) {
        public WebShellTask(String taskId, String sessionId, String kind, String state,
                Long definitionRevision, String runtimeState, long createdAt, Long startedAt,
                Long settledAt, String outputCursor, List<String> artifactRefs,
                List<String> actionCapabilities, String childSessionId) {
            this(taskId, sessionId, kind, state, definitionRevision, runtimeState, createdAt,
                    startedAt, settledAt, outputCursor, artifactRefs, actionCapabilities, childSessionId, null, null);
        }
    }

    // 【補足】タスクのイベント 1 件（ManagedTaskEventStore.TaskEvent の公開表現）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PublicTaskEvent(
            @JsonProperty("schema_version") int schemaVersion,
            @JsonProperty("projection_version") int projectionVersion,
            @JsonProperty("task_id") String taskId,
            @JsonProperty("session_id") String sessionId,
            String type, String cursor,
            @JsonProperty("created_at") long createdAt,
            String state,
            @JsonProperty("runtime_state") String runtimeState,
            String text, Boolean truncated,
            @JsonProperty("artifact_id") String artifactId) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellTaskEvent(int schemaVersion, int projectionVersion,
            String taskId, String sessionId, String type, String cursor,
            long createdAt, String state, String runtimeState, String text,
            Boolean truncated, String artifactId) {
    }

    public record WebShellTaskEventQueryRequest(@NotBlank String sessionId,
            @NotBlank String taskId, @Size(max = 512) String after,
            Integer limit) {
    }

    // 【補足】承認要求（アクション）への利用者の応答。kind="permission" なら option_id（選んだ選択肢）、
    // kind="question" なら answers（質問への回答の配列）を持つ。input_revision / policy_revision は、応答時に
    // 利用者が見ていた入力・ポリシーの版で、古い画面からの応答を検出するのに使う。
    @JsonDeserialize(using = PermissionResponseDeserializer.class)
    public record PermissionResponse(
            @NotBlank String kind,
            @JsonProperty("input_revision") JsonNode inputRevision,
            @JsonProperty("policy_revision") @NotBlank @Size(max = 128) String policyRevision,
            @JsonProperty("option_id") @Size(max = 128) String optionId,
            JsonNode answers) {
        public PermissionResponse(String kind, JsonNode inputRevision, String policyRevision, String optionId) {
            this(kind, inputRevision, policyRevision, optionId, null);
        }
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Action request field: " + name);
        }
    }

    @JsonDeserialize(using = WebShellPermissionResponseDeserializer.class)
    public record WebShellPermissionResponse(
            @NotBlank String kind,
            JsonNode inputRevision,
            @NotBlank @Size(max = 128) String policyRevision,
            @Size(max = 128) String optionId,
            JsonNode answers) {
        public WebShellPermissionResponse(String kind, JsonNode inputRevision, String policyRevision, String optionId) {
            this(kind, inputRevision, policyRevision, optionId, null);
        }
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Action request field: " + name);
        }
    }

    public static final class PermissionResponseDeserializer extends StdDeserializer<PermissionResponse> {
        public PermissionResponseDeserializer() { super(PermissionResponse.class); }

        @Override
        public PermissionResponse deserialize(JsonParser parser, DeserializationContext context) throws IOException {
            JsonNode node = actionResponse(parser, context, false);
            return new PermissionResponse(node.get("kind").textValue(), node.get("input_revision"),
                    node.get("policy_revision").textValue(), node.path("option_id").textValue(), node.get("answers"));
        }
    }

    public static final class WebShellPermissionResponseDeserializer extends StdDeserializer<WebShellPermissionResponse> {
        public WebShellPermissionResponseDeserializer() { super(WebShellPermissionResponse.class); }

        @Override
        public WebShellPermissionResponse deserialize(JsonParser parser, DeserializationContext context) throws IOException {
            JsonNode node = actionResponse(parser, context, true);
            return new WebShellPermissionResponse(node.get("kind").textValue(), node.get("inputRevision"),
                    node.get("policyRevision").textValue(), node.path("optionId").textValue(), node.get("answers"));
        }
    }

    // 【補足】承認応答の JSON の形を厳密に検査する共通処理（web=true なら camelCase のキー名）。
    // 必須のキーは kind・入力版・ポリシー版と、permission なら選択肢 ID / question なら answers の 4 つちょうどで、
    // 余分なキーや型の違いがあれば拒否する。
    private static JsonNode actionResponse(JsonParser parser, DeserializationContext context, boolean web) throws IOException {
        JsonNode node = parser.getCodec().readTree(parser);
        String revision = web ? "inputRevision" : "input_revision";
        String policy = web ? "policyRevision" : "policy_revision";
        String option = web ? "optionId" : "option_id";
        String kind = node.path("kind").textValue();
        String value = "question".equals(kind) ? "answers" : option;
        Set<String> fields = Set.of("kind", revision, policy, value);
        if (!node.isObject() || node.size() != fields.size() || !fields.stream().allMatch(node::has)
                || !("permission".equals(kind) || "question".equals(kind))
                || !node.path(policy).isTextual()
                || ("permission".equals(kind) ? !node.path(option).isTextual() : !node.path("answers").isArray())) {
            throw context.weirdStringException(kind, PermissionResponse.class, "Invalid Action response fields");
        }
        return node;
    }

    public record WebShellActionQueryRequest(
            @NotBlank String sessionId, @Size(max = 512) String cursor, Integer limit, Boolean includeChildren) {
        public WebShellActionQueryRequest(String sessionId, String cursor, Integer limit) {
            this(sessionId, cursor, limit, null);
        }
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Action request field: " + name);
        }
    }

    public record WebShellActionGetRequest(
            @NotBlank String sessionId, @NotBlank @Size(max = 128) String actionId) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Action request field: " + name);
        }
    }

    public record WebShellActionRespondRequest(
            @Size(max = 128) String requestId,
            @NotBlank String sessionId,
            @NotBlank @Size(max = 128) String actionId,
            @NotBlank @Size(max = 128) String idempotencyKey,
            @NotNull @Valid WebShellPermissionResponse response) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Action request field: " + name);
        }
    }

    public record PublicActionList(
            List<JsonNode> data,
            @JsonProperty("has_more") boolean hasMore,
            @JsonProperty("next_cursor") String nextCursor) {}

    // 【補足】ツール結果・成果物の読み取り応答。ArtifactAccess.canReadContent は本文を読めるか（権限や保存先の有無による）。
    // WebShellShellResult はシェル実行の結果（終了コード・シグナル・PID・出力など）。
    public record ArtifactAccess(@JsonProperty("can_read_content") boolean canReadContent) { }

    public record ToolResultResponse(JsonNode result, ArtifactAccess access) { }

    public record WebShellToolDetails(JsonNode input, String output, boolean truncated,
            @JsonInclude(JsonInclude.Include.NON_NULL) WebShellShellResult shellResult) { }

    public record WebShellShellResult(String type, int version, String text, String output,
            String directory, Long exitCode, Long signal, Long pid, String error,
            String outcome, List<String> notices, boolean truncated, List<String> outputFiles) { }

    public record ArtifactResponse(JsonNode artifact, ArtifactAccess access) { }

    public record WebShellToolResultRequest(@NotBlank String sessionId,
            @NotBlank String itemId) { }

    public record WebShellArtifactRequest(@NotBlank String sessionId,
            @NotBlank String artifactId) { }

    public record WebShellArtifactQueryRequest(@NotBlank String sessionId,
            String cursor, Integer limit) { }

    public record WebShellWorkspaceArtifactQueryRequest(@NotBlank String workspaceId,
            String cursor, Integer limit) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown workspace artifact query request field: " + name);
        }
    }

    public record WebShellTaskQueryRequest(@NotBlank String sessionId,
            String cursor, Integer limit) {
    }

    public record WebShellDiagnosticTraceRequest(@NotBlank String sessionId,
            @Size(max = 256) String cursor, @Min(1) @Max(100) Integer limit) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown diagnostic trace request field: " + name);
        }
    }

    public record WebShellTaskGetRequest(@NotBlank String sessionId,
            @NotBlank String taskId) {
    }

    /**
     * H4f: {@code requestId} is trace-only and stays out of the digest. A
     * missing key is {@code 400 invalid_request}; a blank or overlong one
     * reaches the service, whose check answers the contract's {@code 400
     * invalid_idempotency_key}.
     *
     * 日本語
     * H4f。{@code requestId} は追跡専用で、ダイジェストには含めない。キーが未指定なら
     * {@code 400 invalid_request}。空白だけのキーや長すぎるキーはサービスで検査し、
     * 契約どおり {@code 400 invalid_idempotency_key} を返す。
     */
    public record WebShellTaskCancelRequest(@Size(max = 128) String requestId,
            @NotBlank String sessionId, @NotBlank @Size(max = 128) String taskId,
            @NotNull String idempotencyKey) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException(
                    "Unknown task cancel request field: " + name);
        }
    }

    public record WebShellPage<T>(List<T> data, String nextCursor, boolean hasMore) {
    }

    public record WebShellTaskPage(List<WebShellTask> data, String nextCursor,
            boolean hasMore, @JsonInclude(JsonInclude.Include.NON_NULL) Long activeChildCount) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellEvent(int schemaVersion, int projectionVersion,
            long sequence, String eventId, String sessionId, String turnId,
            String itemId, String contentPartId, String type, long createdAt,
            Map<String, Object> data, boolean terminal) {
    }

    public record WebShellResyncRequired(String type, String sessionId,
            long replayFloorSequence, long snapshotThroughSequence,
            String action) {
    }

    public record WebShellContentPart(String partId, String type, String text,
            long firstSequence, long lastSequence) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellItem(String itemId, String sessionId,
            String turnId, String type, String role, String status,
            List<WebShellContentPart> content,
            Map<String, Object> attributes, long firstSequence,
            long lastSequence, long createdAt, long updatedAt) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record WebShellLifecycleOperation(String operationId, String type,
            String status, String failureCode) {
    }

    public record WebShellExportRequest(@NotBlank String sessionId,
            @Size(max = 4096) String cursor, @Min(1) @Max(100) Integer limit) {
    }

    public record WebShellExportPage(List<WebShellItem> items, String nextCursor,
            boolean hasMore, long snapshotThroughSequence) {
    }

    // 【補足】Web Shell の会話履歴。items は実体化済みのメッセージ、events はまだメッセージに反映されていない
    // 新しいイベント、coveredSequence はメッセージが反映済みの位置、olderCursor はさらに古い履歴を読むためのカーソル。
    public record WebShellTranscript(List<WebShellItem> items,
            List<WebShellEvent> events, long coveredSequence,
            String olderCursor, boolean hasMore, long lastSequence) {
    }

    /**
     * An AgentDefinition revision's content (D8a). The server stores and
     * digests it; a Session pinned to a revision executes its
     * permission_policy, tools, model and instructions (D8b/D8c).
     *
     * 日本語
     * AgentDefinition の各リビジョンの内容（D8a）。サーバーが保存してダイジェストを計算し、リビジョンを
     * 固定した Session がその permission_policy、ツール、モデル、指示に従って実行する（D8b/D8c）。
     */
    public record AgentDefinitionRequest(
            @NotNull Map<String, Object> model,
            @NotNull @Size(max = 1_000_000) String instructions,
            @NotNull @Size(max = 1000)
                    List<@NotNull Map<String, Object>> tools,
            @Size(max = 1000) List<@NotNull Map<String, Object>> skills,
            @JsonProperty("mcp_servers") @Size(max = 100)
                    List<@NotNull Map<String, Object>> mcpServers,
            @JsonProperty("hook_catalog") Map<String, Object> hookCatalog,
            @JsonProperty("permission_policy") @NotNull
                    Map<String, Object> permissionPolicy,
            @JsonProperty("environment_template_id") @Size(max = 128)
                    String environmentTemplateId,
            Map<String, Object> metadata) {
    }

    // 【補足】エージェント定義の作成・更新結果（本文は返さず、ID・リビジョン・ダイジェスト・メタデータだけ）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record AgentDefinition(String id, String object, String revision,
            String digest, @JsonProperty("created_at") long createdAt,
            Map<String, Object> metadata) {
    }
}
