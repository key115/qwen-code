package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.BlockRecoveryRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestEventsRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RecoveryStateReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSessionModelConfigs;
import com.alibaba.qwen.code.managedagent.session.HarnessEventIngest;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.NullNode;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.Base64;
import java.util.Map;

// 【補足】このファイルの役割: 「マネージドセッションストア」の内部 API。セッションを実行する Harness（ワーカー上の
// Qwen Code）が、会話履歴・イベント・ツール結果・リソースなどをコントロールプレーン（このサーバーの DB）へ
// 保存・復元するために呼ぶ。利用者向けではない（経路 /internal/managed-session-store/v1/sessions/{sessionId}）。
// 中心となる考え方は「単一の書き手（writer）」:
//   1. writers:acquire で書き込み権（WriterGrant: writerId + 世代 writerGeneration）を取得し、writers:renew で延長する
//   2. 以後の要求はヘッダーの writer token と writerId/writerGeneration で、現在の正当な書き手であることを
//      JdbcManagedSessionStore が検証する（古い世代の書き手からの書き込みを弾くフェンシング）
//   3. transactions:commit で会話の変更をまとめて保存、events:ingest でイベントを取り込む
//   4. restore / transactions / journal-snapshots でセッションを別のワーカー上で復元する
//   5. writers:seal で書き込みを締め切る（セッション終了時など）
// ライフサイクル操作（停止・移動など）中の要求は X-Qwen-Lifecycle-* ヘッダー（RuntimeLifecycleAuthority）を伴い、
// 通常の要求（authorizeOrdinary）とは別の権限検査（authorizeLifecycle）を受ける。
// qwen.managed-agent.session-store.enabled=true のときだけ Bean として登録される（@ConditionalOnProperty）。
@Qualifier("managedAgentTransactionManager")
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store",
        name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-session-store/v1/sessions/{sessionId}")
public class ManagedSessionStoreController {
    private final JdbcManagedSessionStore store;
    private final JdbcManagedUserMessageStore userMessages;
    private final ManagedNativeJournalSnapshots snapshots;
    private final JdbcSessionResourceObjects resourceObjects;
    // 【補足】以下はフィールド注入（@Autowired / @Value）。@Value の "${キー:false}" は設定値が無ければ false を使う意味。
    // wakeDispatch / actionParking / runtimeObservation は、書き手に通知する追加機能の有効化フラグ（advertise() 参照）。
    @Autowired
    private ManagedSessionModelConfigs modelConfigs;
    @Autowired
    private HarnessEventIngest eventIngest;
    @Value("${qwen.managed-agent.wake-dispatch.enabled:false}")
    private boolean wakeDispatch;
    @Value("${qwen.managed-agent.action-parking.enabled:false}")
    private boolean actionParking;

    @Value(
            "${qwen.managed-agent.runtime-observation.enabled:false}")
    private boolean runtimeObservation;

    public ManagedSessionStoreController(JdbcManagedSessionStore store, JdbcManagedUserMessageStore userMessages,
            ManagedNativeJournalSnapshots snapshots,
            JdbcSessionResourceObjects resourceObjects) {
        this.store = store;
        this.userMessages = userMessages;
        this.snapshots = snapshots;
        this.resourceObjects = resourceObjects;
    }

    // 【補足】ユーザーメッセージキューからの取り込み要求。promptId は取り込み先のターン、
    // initialOnly はそのターンで取り込み済みのものだけを読み直すかどうか（ManagedUserMessageStore.claim 参照）。
    public record QueueClaim(String workspaceId, String writerId, long writerGeneration, String promptId, boolean initialOnly) { }

    public record ModelConfigQuery(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(ManagedSessionStoreModels.MAX_SAFE_COUNTER) long writerGeneration,
            String expectedDigest, String kind) { }

    // 【補足】セッションに設定されたモデル構成（どの LLM をどの設定で使うか）を Harness が取得する。
    // 先に書き手の権限を検査してから読み取る。expectedDigest で、Harness が想定している構成と一致するかを確認できる。
    // kind は "legacy-close"（旧方式のセッション終了処理）だけを許す。
    @PostMapping("/model-config:query")
    @Transactional
    public ResponseEntity<Object> modelConfig(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ModelConfigQuery request, @RequestHeader HttpHeaders headers) {
        var authority = lifecycleAuthority(headers);
        if (request.kind() != null && !"legacy-close".equals(request.kind())) {
            throw new ManagedAgentException(400, "invalid_model_config_query", "Invalid model configuration query.");
        }
        var owner = new ManagedSessionStoreModels.AuthorizeLifecycleRequest(
                request.workspaceId(), request.writerId(), request.writerGeneration(), authority == null ? request.kind() : null);
        if (authority == null) {
            store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken, owner);
        } else {
            store.authorizeLifecycle(tenant.tenantId(), sessionId, writerToken, owner, authority);
        }
        var config = modelConfigs.read(tenant.tenantId(), sessionId, request.expectedDigest());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(Map.of("digest", config.digest(), "config", config.wireValue()));
    }

    // 【補足】実行中のターンに、ユーザーメッセージキューで待機中のメッセージを取り込む（Harness から呼ばれる）。
    @PostMapping("/user-messages:claim")
    @Transactional
    public Object claimUserMessages(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestBody QueueClaim request) {
        store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(request.workspaceId(), request.writerId(), request.writerGeneration(), null));
        return userMessages.claim(tenant.tenantId(), sessionId, request.promptId(), request.initialOnly());
    }

    // 【補足】セッションで選択されている承認モード（ツール実行時に利用者の許可を求めるかどうか）を返す【推測】。
    // 未選択なら JSON の null を返す。
    @PostMapping("/approval:query")
    public Object approvalSelection(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        var selected = store.approvalSelection(tenant.tenantId(), sessionId, writerToken, request);
        return selected == null ? NullNode.getInstance() : selected;
    }

    // 【補足】ライフサイクル権限ヘッダーを解釈する。どちらのヘッダーも無ければ通常の要求として null を返す。
    // 片方だけ・数値でない・形式不正などは 400。
    static RuntimeLifecycleAuthority lifecycleAuthority(HttpHeaders headers) {
        String operation = headers.getFirst(RuntimeLifecycleAuthority.OPERATION_HEADER);
        String generation = headers.getFirst(RuntimeLifecycleAuthority.GENERATION_HEADER);
        if (operation == null && generation == null) {
            return null;
        }
        try {
            return new RuntimeLifecycleAuthority(operation, Long.parseLong(generation));
        } catch (RuntimeException error) {
            throw new ManagedAgentException(400, "invalid_lifecycle_authority", "Invalid lifecycle authority.");
        }
    }

    @PostMapping("/execution:authorize")
    public Map<String, Object> authorizeOrdinary(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken, request);
        return Map.of("authorized", true);
    }

    @PostMapping("/lifecycle:authorize")
    public Map<String, Object> authorizeLifecycle(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            @RequestHeader HttpHeaders headers) {
        store.authorizeLifecycle(tenant.tenantId(), sessionId, writerToken, request, lifecycleAuthority(headers));
        return Map.of("authorized", true);
    }

    @PostMapping("/writers:acquire")
    public WriterGrant acquire(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody AcquireWriterRequest request,
            @RequestHeader HttpHeaders headers) {
        return advertise(store.acquireWriter(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers)));
    }

    @PostMapping("/writers:renew")
    public WriterGrant renew(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody RenewWriterRequest request,
            @RequestHeader HttpHeaders headers) {
        return advertise(store.renewWriter(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers)));
    }

    // 【補足】発行した書き込み権に、このサーバーで有効な追加機能（wake dispatch、ランタイム観測、
    // アクションの一時退避 action parking）を付けて返す。Harness はこれを見て対応する動作を有効にする。
    private WriterGrant advertise(WriterGrant grant) {
        if (grant == null) {
            return null;
        }
        WriterGrant advertised = wakeDispatch
                ? grant.withWakeDispatch().withSuspensionPlacementRelease()
                : grant;
        advertised = runtimeObservation ? advertised.withRuntimeObservation() : advertised;
        return actionParking ? advertised.withActionParking() : advertised;
    }

    @PostMapping("/writers:seal")
    public SealReceipt seal(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody SealWriterRequest request,
            @RequestHeader HttpHeaders headers) {
        return store.sealWriter(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers));
    }

    @PostMapping("/writers:release-ownership")
    public JsonNode releaseOwnership(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.ReleaseOwnershipRequest request) {
        return store.releaseOwnership(tenant.tenantId(), sessionId, writerToken, request);
    }

    @PostMapping("/writers:quiesce-ownership")
    public Map<String, String> quiesceOwnership(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedSessionStoreModels.QuiesceOwnershipRequest request) {
        store.quiesceOwnership(tenant.tenantId(), sessionId, writerToken, request);
        return Map.of("state", "QUIESCING");
    }

    @PostMapping("/recovery:block")
    public RecoveryStateReceipt blockRecovery(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody BlockRecoveryRequest request) {
        return store.blockRecovery(tenant.tenantId(), sessionId,
                writerToken, request);
    }

    // Not transactional: authentication commits before the events are
    // recorded, each in the stream consumer's own transactions.
    //
    // 日本語
    // ここではトランザクションを張らない。認証を先にコミットし、
    // イベントの記録はストリームの利用側がそれぞれのトランザクションで行う。
    @PostMapping("/events:ingest")
    public IngestReceipt ingestEvents(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody IngestEventsRequest request) {
        return eventIngest.ingest(tenant.tenantId(), sessionId, writerToken,
                request);
    }

    @PostMapping({"/transactions:commit", "/transactions:commit-v2"})
    public CommitReceipt commit(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @Valid @RequestBody CommitTransactionRequest request,
            @RequestHeader HttpHeaders headers) {
        return store.commit(tenant.tenantId(), sessionId,
                writerToken, request, lifecycleAuthority(headers));
    }

    // 【補足】復元応答。@JsonUnwrapped で RestoreHead のフィールドを入れ子にせず同じ階層に展開し、
    // nativeSnapshot は null なら出力しない（NON_NULL）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RestoreResponse(@JsonUnwrapped RestoreHead head,
            ManagedNativeJournalSnapshots.Descriptor nativeSnapshot) { }

    // 【補足】セッションを再開するための先頭情報（最新の版など）を返す。includeNativeSnapshot=true なら、
    // Qwen Code ネイティブの会話ジャーナルのスナップショット（再構築を速くするための要約）も選んで添える。
    @GetMapping("/restore")
    public RestoreResponse restore(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId,
            @RequestParam(defaultValue = "false") boolean includeNativeSnapshot) {
        RestoreHead head = store.restore(tenant.tenantId(), workspaceId, sessionId, writerToken);
        return new RestoreResponse(head, includeNativeSnapshot
                ? snapshots.select(tenant.tenantId(), workspaceId, sessionId, writerToken, head) : null);
    }

    @PostMapping("/tool-results:publish")
    public ToolResultResourceRef publishToolResult(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody PublishToolResultRequest request, @RequestHeader HttpHeaders headers) {
        return store.publishToolResult(tenant.tenantId(), sessionId, writerToken, request, lifecycleAuthority(headers));
    }

    @GetMapping("/transactions")
    public TransactionPage transactions(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId,
            @RequestParam(defaultValue = "0") long afterRevision,
            @RequestParam(defaultValue = "100") int limit) {
        return store.transactions(tenant.tenantId(), workspaceId,
                sessionId, writerToken, afterRevision, limit);
    }

    @GetMapping("/transactions:recent")
    public ManagedSessionStoreModels.RecentTransactionPage recentTransactions(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId,
            @RequestParam(required = false) Long throughRevision,
            @RequestParam(required = false) Long beforeRevision,
            @RequestParam(defaultValue = "100") int limit) {
        return store.recentTransactions(tenant.tenantId(), workspaceId, sessionId, writerToken,
                throughRevision, beforeRevision, limit);
    }

    @GetMapping("/transactions:lookup")
    public ManagedSessionStoreModels.CommandTransaction commandTransaction(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId,
            @RequestParam String operation, @RequestParam String commandId,
            @RequestParam(required = false) Long throughRevision) {
        return store.commandTransaction(tenant.tenantId(), workspaceId, sessionId, writerToken,
                throughRevision, operation, commandId);
    }

    @PostMapping("/journal-snapshots:publish")
    public ManagedNativeJournalSnapshots.Descriptor publishSnapshot(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody ManagedNativeJournalSnapshots.PublishRequest request) {
        return snapshots.publish(tenant.tenantId(), sessionId, writerToken, request);
    }

    @GetMapping("/journal-snapshots/{snapshotId}")
    public ManagedNativeJournalSnapshots.Descriptor snapshot(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String snapshotId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId) {
        return snapshots.read(tenant.tenantId(), workspaceId, sessionId, writerToken, snapshotId);
    }

    @GetMapping("/journal-snapshots/{snapshotId}/pages")
    public ManagedNativeJournalSnapshots.PageResult snapshotPages(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String snapshotId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam(defaultValue = "0") long afterRevision,
            @RequestParam(defaultValue = "100") int limit) {
        return snapshots.pages(tenant.tenantId(), workspaceId, sessionId, writerToken, snapshotId, afterRevision, limit);
    }

    // 【補足】保存済みリソースのバイト列を返す。種類・スキーマ版・ダイジェスト（改ざん検知用ハッシュ）は X-Qwen-Resource-* ヘッダーで渡す。
    @GetMapping(value = "/resources/{resourceId}",
            produces = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    public ResponseEntity<byte[]> resource(TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER)
                    String writerToken,
            @RequestParam String workspaceId) {
        StoredResource resource = store.readOwnerResource(tenant.tenantId(),
                workspaceId, sessionId, resourceId, writerToken);
        return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_LENGTH,
                        Long.toString(resource.byteLength()))
                .header("X-Qwen-Resource-Kind", resource.kind())
                .header("X-Qwen-Resource-Schema-Version",
                        Integer.toString(resource.schemaVersion()))
                .header("X-Qwen-Resource-Digest", resource.digest())
                .body(resource.bytes());
    }

    // 【補足】大きなリソースの保存は 3 段階: allocate（領域の確保）→ upload（バイト列の送信。バイナリ版と
    // Base64 の JSON 版がある）→ finalize（PUBLISHED にして参照可能にする）。各段階で書き手の権限を検査する。
    @PostMapping("/resources:allocate")
    @Transactional
    public ResponseEntity<Object> allocateResource(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @Valid @RequestBody JdbcSessionResourceObjects.AllocateRequest request) {
        store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(request.workspaceId(),
                        request.writerId(), request.writerGeneration()));
        return ResponseEntity.ok(resourceObjects.allocate(tenant.tenantId(), sessionId, request));
    }

    @PostMapping(value = "/resources/{resourceId}:upload",
            consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    @Transactional
    public ResponseEntity<Object> uploadResource(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam String writerId,
            @RequestParam long writerGeneration, @RequestBody byte[] bytes) {
        store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration));
        resourceObjects.upload(tenant.tenantId(), sessionId, resourceId, bytes);
        return ResponseEntity.ok(Map.of("resourceId", resourceId));
    }

    @PostMapping(value = "/resources/{resourceId}:upload",
            consumes = MediaType.APPLICATION_JSON_VALUE)
    @Transactional
    public ResponseEntity<Object> uploadResourceJson(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam String writerId,
            @RequestParam long writerGeneration,
            @RequestBody Map<String, String> body) {
        store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration));
        String encoded = body == null ? null : body.get("bytesBase64");
        if (encoded == null || encoded.isBlank()) {
            throw new ManagedAgentException(400,
                    "invalid_request", "bytesBase64 is required.");
        }
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(encoded);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400,
                    "invalid_request", "bytesBase64 is not valid base64.");
        }
        resourceObjects.upload(tenant.tenantId(), sessionId, resourceId, bytes);
        return ResponseEntity.ok(Map.of("resourceId", resourceId));
    }

    @PostMapping("/resources/{resourceId}:finalize")
    @Transactional
    public ResponseEntity<Object> finalizeResource(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String resourceId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestParam String workspaceId, @RequestParam String writerId,
            @RequestParam long writerGeneration) {
        store.authorizeOrdinary(tenant.tenantId(), sessionId, writerToken,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest(workspaceId, writerId,
                        writerGeneration));
        resourceObjects.finalize(tenant.tenantId(), sessionId, resourceId);
        return ResponseEntity.ok(Map.of("resourceId", resourceId, "state", "PUBLISHED"));
    }
}
