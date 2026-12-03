package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CompressSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CreateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicContextCompressionOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItemList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTaskEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.RecoveryRecheckRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionEventRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecovery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UpdateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ContextCompressionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService.SessionMutationResult;
import com.alibaba.qwen.code.managedagent.session.ManagedEventStreamService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskCancelService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleService;
import com.alibaba.qwen.code.managedagent.session.SessionRecoveryService;
import com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService;
import jakarta.validation.Valid;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: 外部クライアント向けの公開 REST API のうち、セッション本体を扱う窓口。
// URL は /v1/agents/sessions 配下で、REST 形式（ID はパス、操作は HTTP メソッド）。
// Web Shell 向けの同等機能は WebShellAgentController.java（POST + JSON 本文の RPC 形式）。
// 主な機能:
//   - セッションの作成（POST）・一覧・取得・名前変更（PATCH）・クローズ・アーカイブ・削除
//   - 会話の操作: POST /{id}/events でメッセージ送信（新しいターン開始）とターンの取り消し
//   - 会話の参照: events（イベント。SSE ストリーミングにも対応）、items、turns、tasks
//   - 復旧（recovery）の状態確認・再確認、コンテキスト圧縮（compress）
// 実処理は session パッケージの各サービスに委譲し、このクラスは入力検証と HTTP ステータスの決定だけを行う。
// 時間のかかる操作は 202 Accepted で受付だけを返し、operations/{operationId} で結果を確認する方式。
// Idempotency-Key（冪等キー）で再送時の二重実行を防ぎ、再送だった場合は X-Qwen-Idempotent-Replay: true を返す。
@RestController
@RequestMapping("/v1/agents/sessions")
public class PublicAgentController {
    private final ManagedAgentService service;
    private final ManagedEventStreamService streams;
    private final SessionLifecycleService lifecycle;
    private final ManagedTaskService tasks;
    private final ManagedTaskCancelService taskCancels;
    private final SessionRecoveryService recovery;
    private ContextCompressionService compressions;

    // 【補足】ContextCompressionService だけはセッター注入。【推測】後から追加された依存で、
    // 既存テストのコンストラクター呼び出しを変えずに済むようにしている（WebShellAgentController と同じ形）。
    @Autowired
    void setCompressions(ContextCompressionService compressions) {
        this.compressions = compressions;
    }

    public PublicAgentController(ManagedAgentService service,
            ManagedEventStreamService streams,
            SessionLifecycleService lifecycle, ManagedTaskService tasks,
            ManagedTaskCancelService taskCancels, SessionRecoveryService recovery) {
        this.service = service;
        this.streams = streams;
        this.lifecycle = lifecycle;
        this.tasks = tasks;
        this.taskCancels = taskCancels;
        this.recovery = recovery;
    }

    // 【補足】セッション作成。手順:
    //   1. workspace 指定があれば解析し、ワークスペース付きセッション（利用者の特定が必須）として扱う
    //   2. stream=true は未対応（イベントは /events で取得する設計）なので 400
    //   3. スキル・拡張機能・worktree・ツールプロファイルはワークスペース前提の機能なので、ワークスペース無しなら 400
    //   4. ワークスペースの有無で createSession / createWorkspaceSession を呼び分ける
    //   5. 作成されたセッションを取得し、202 Accepted で返す（ワーカーの起動などは非同期で進む）
    @PostMapping
    public ResponseEntity<PublicSession> create(TenantContext tenant,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody CreateSessionRequest request) {
        WorkspaceSelection selection = null;
        if (request.workspace() != null) {
            if (request.workspace().isNull()) {
                throw new ManagedAgentException(400,
                        "invalid_request", "Workspace cannot be null.");
            }
            selection = WorkspaceSelection.parse(request.workspace(), false);
            tenant.requireActorId();
        }
        if (Boolean.TRUE.equals(request.stream())) {
            throw new ManagedAgentException(400,
                    "unsupported_feature",
                    "Phase 1 streams through the Session events route.");
        }
        if (selection == null && request.skills() != null && !request.skills().isEmpty()) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Session Skills require a bound Workspace.");
        }
        if (selection == null && request.extensionPins() != null) {
            throw new ManagedAgentException(400, "unsupported_feature", "Extension packages require a bound Workspace.");
        }
        var worktree = SessionWorktreeService.parse(request.worktree(), false);
        if (selection == null && worktree != null) {
            throw new ManagedAgentException(400, "unsupported_feature", "Session worktrees require a bound Workspace.");
        }
        if (selection == null && request.toolProfile() != null) {
            throw new ManagedAgentException(400, "invalid_tool_profile",
                    "A requested tool profile requires a bound Workspace.");
        }
        CommandAdmission admission = selection == null
                ? service.createSession(tenant.tenantId(), tenant.requireActorId(),
                        idempotencyKey, request.agentId(),
                        request.agentRevision(), null, request.metadata(),
                        request.input(), SessionModelConfig.parse(request.modelConfig()),
                        request.memoryStoreId())
                : service.createWorkspaceSession(tenant.tenantId(), tenant.requireActorId(), idempotencyKey,
                        request.agentId(), request.agentRevision(), null, request.metadata(), request.input(),
                        selection, null, null, request.skills(), null, request.extensionPins(), worktree,
                        SessionModelConfig.parse(request.modelConfig()),
                        request.memoryStoreId(), request.toolProfile());
        PublicSession session = service.getPublicSession(tenant.tenantId(),
                tenant.actorId(), admission.sessionId());
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .header("X-Qwen-Idempotent-Replay",
                        Boolean.toString(admission.replayed()))
                .body(session);
    }

    @GetMapping
    public PublicList<PublicSession> list(TenantContext tenant,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit,
            @RequestParam(name = "archive_state", required = false) String archiveState,
            @RequestParam(name = "title_query", required = false) String titleQuery) {
        return service.listPublicSessions(tenant.tenantId(), tenant.actorId(),
                cursor, limit, archiveState, titleQuery);
    }

    @GetMapping("/{sessionId}")
    public PublicSession get(TenantContext tenant,
            @PathVariable String sessionId) {
        return service.getPublicSession(tenant.tenantId(),
                tenant.actorId(), sessionId);
    }

    @GetMapping("/{sessionId}/recovery")
    public ResponseEntity<SessionRecovery> recovery(TenantContext tenant,
            @PathVariable String sessionId) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(recovery.query(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    @PostMapping("/{sessionId}/recovery/recheck")
    public ResponseEntity<SessionRecovery> recheckRecovery(TenantContext tenant,
            @PathVariable String sessionId,
            @Valid @RequestBody RecoveryRecheckRequest request) {
        return ResponseEntity.accepted().body(recovery.recheck(tenant.tenantId(),
                tenant.actorId(), sessionId, request.turnId()));
    }

    @PatchMapping("/{sessionId}")
    public ResponseEntity<PublicSession> rename(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody UpdateSessionRequest request) {
        return mutation(service.renameSession(tenant.tenantId(), tenant.actorId(),
                idempotencyKey, sessionId, request.title()));
    }

    @PostMapping("/{sessionId}/close")
    public ResponseEntity<PublicCommandOperation> close(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return operation(tenant, idempotencyKey, sessionId,
                OperationKind.CLOSE);
    }

    @PostMapping("/{sessionId}/archive")
    public ResponseEntity<PublicCommandOperation> archive(
            TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return operation(tenant, idempotencyKey, sessionId,
                OperationKind.ARCHIVE);
    }

    @PostMapping("/{sessionId}/unarchive")
    public ResponseEntity<PublicSession> unarchive(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return mutation(service.unarchiveSession(tenant.tenantId(), tenant.actorId(),
                idempotencyKey, sessionId));
    }

    @DeleteMapping("/{sessionId}")
    public ResponseEntity<PublicCommandOperation> delete(
            TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return operation(tenant, idempotencyKey, sessionId,
                OperationKind.DELETE);
    }

    @GetMapping("/{sessionId}/operations/{operationId}")
    public Object getOperation(TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String operationId) {
        return lifecycle.getPublicOperation(tenant.tenantId(),
                tenant.actorId(), sessionId, operationId);
    }

    @PostMapping("/{sessionId}/compress")
    public ResponseEntity<PublicContextCompressionOperation> compress(
            TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody CompressSessionRequest request) {
        return ResponseEntity.accepted().body(compressions.admitPublic(tenant.tenantId(),
                tenant.actorId(), sessionId, idempotencyKey, request.expectedCompactionRevision()));
    }

    // 【補足】セッションへのイベント送信。type で処理を分ける:
    //   - agent.session.input.message: 利用者の入力で新しいターンを開始する（submitTurn）
    //   - agent.session.cancel: 実行中のターン（turn_id 必須）を取り消す（cancelTurn）
    // それ以外の種類は現時点では未対応で 400。
    @PostMapping("/{sessionId}/events")
    public ResponseEntity<CommandAdmission> postEvent(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody SessionEventRequest request) {
        CommandAdmission admission;
        if ("agent.session.input.message".equals(request.type())) {
            admission = service.submitTurn(tenant.tenantId(), tenant.actorId(),
                    idempotencyKey, sessionId, request.input());
        } else if ("agent.session.cancel".equals(request.type())) {
            if (request.turnId() == null || request.turnId().isBlank()) {
                throw new ManagedAgentException(400,
                        "turn_id_required",
                        "Cancellation requires turn_id.");
            }
            admission = service.cancelTurn(tenant.tenantId(), tenant.actorId(),
                    idempotencyKey, sessionId, request.turnId());
        } else {
            throw new ManagedAgentException(400,
                    "unsupported_event",
                    "Phase 1 accepts input message and cancellation events.");
        }
        return ResponseEntity.accepted().body(admission);
    }

    // 【補足】セッションのイベント取得。stream=true か Accept: text/event-stream なら SSE で逐次配信し、
    // それ以外は JSON でページ取得する。再接続時はブラウザが自動で送る Last-Event-ID ヘッダー
    // （最後に受け取ったイベント番号）を優先し、そこから続きを返す。戻り値が Object なのは両方の型を返すため。
    @GetMapping(value = "/{sessionId}/events",
            produces = {MediaType.APPLICATION_JSON_VALUE,
                    MediaType.TEXT_EVENT_STREAM_VALUE})
    public Object events(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(defaultValue = "false") boolean stream,
            @RequestParam(defaultValue = "0") long after,
            @RequestParam(defaultValue = "100") int limit,
            @RequestHeader(value = "Last-Event-ID", required = false)
                    String lastEventId,
            @RequestHeader(value = HttpHeaders.ACCEPT, required = false)
                    String accept) {
        long cursor = parseSequence(lastEventId, after);
        boolean wantsStream = stream || (accept != null
                && accept.contains(MediaType.TEXT_EVENT_STREAM_VALUE));
        if (wantsStream) {
            return streams.publicStream(tenant.tenantId(), tenant.actorId(),
                    sessionId, cursor);
        }
        return service.publicEvents(tenant.tenantId(), tenant.actorId(),
                sessionId, cursor, limit);
    }

    // 【補足】会話の項目（メッセージやツール呼び出し）一覧。after が数値なら連番（sequence）として、
    // そうでなければ不透明なカーソル文字列として扱う（古いクライアントとの互換のため【推測】）。
    @GetMapping("/{sessionId}/items")
    public PublicItemList items(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(defaultValue = "0") String after,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        long sequence = 0;
        if (cursor == null && after.matches("-?[0-9]+")) {
            try {
                sequence = Long.parseLong(after);
            } catch (NumberFormatException error) {
                throw new ManagedAgentException(
                        400,
                        "invalid_event_cursor",
                        "Item sequence is invalid.");
            }
        } else if (cursor == null) {
            cursor = after;
        }
        return service.listPublicItems(tenant.tenantId(), tenant.actorId(), sessionId, cursor, sequence, limit);
    }

    @GetMapping("/{sessionId}/turns")
    public PublicList<PublicTurn> turns(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        return service.listPublicTurns(tenant.tenantId(), tenant.actorId(),
                sessionId, cursor, limit);
    }

    @GetMapping("/{sessionId}/turns/{turnId}")
    public PublicTurn turn(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String turnId) {
        return service.getPublicTurn(tenant.tenantId(), tenant.actorId(),
                sessionId, turnId);
    }

    @GetMapping("/{sessionId}/tasks")
    public PublicList<PublicTask> tasks(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        return tasks.listPublicTasks(tenant.tenantId(), tenant.actorId(),
                sessionId, cursor, limit);
    }

    @GetMapping("/{sessionId}/tasks/{taskId}")
    public PublicTask task(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String taskId) {
        return tasks.getPublicTask(tenant.tenantId(), tenant.actorId(),
                sessionId, taskId);
    }

    @GetMapping("/{sessionId}/tasks/{taskId}/events")
    public PublicList<PublicTaskEvent> taskEvents(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String taskId,
            @RequestParam(required = false) String after,
            @RequestParam(defaultValue = "20") int limit) {
        return tasks.listPublicTaskEvents(tenant.tenantId(), tenant.actorId(),
                sessionId, taskId, after, limit);
    }

    @PostMapping("/{sessionId}/tasks/{taskId}/cancel")
    public ResponseEntity<PublicCommandOperation> cancelTask(
            TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String taskId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return ResponseEntity.accepted().body(taskCancels.cancelPublic(
                tenant.tenantId(), tenant.actorId(), idempotencyKey,
                sessionId, taskId));
    }

    // 【補足】Last-Event-ID ヘッダーを 0 以上の整数として解釈する。無ければ after パラメーターの値を使う。
    private static long parseSequence(String header, long fallback) {
        if (StringUtils.isBlank(header)) {
            return fallback;
        }
        try {
            long value = Long.parseLong(header);
            if (value < 0) {
                throw new NumberFormatException();
            }
            return value;
        } catch (NumberFormatException error) {
            throw new ManagedAgentException(400,
                    "invalid_event_cursor", "Last-Event-ID is invalid.");
        }
    }

    // 【補足】クローズ・アーカイブ・削除のライフサイクル操作を受け付け、202 で操作情報を返す共通処理。
    private ResponseEntity<PublicCommandOperation> operation(
            TenantContext tenant, String idempotencyKey, String sessionId,
            OperationKind kind) {
        return ResponseEntity.accepted().body(lifecycle.admitPublic(
                tenant.tenantId(), tenant.actorId(), idempotencyKey,
                sessionId, kind));
    }

    private static ResponseEntity<PublicSession> mutation(
            SessionMutationResult<PublicSession> result) {
        return ResponseEntity.ok()
                .header("X-Qwen-Idempotent-Replay",
                        Boolean.toString(result.replayed()))
                .body(result.body());
    }
}
